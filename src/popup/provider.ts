/**
 * Cross-origin top-level popup `window.postMessage` {@link DuskProvider} (`dusk.connect.popup` v1).
 *
 * Host dApps must serve `Cross-Origin-Opener-Policy: same-origin-allow-popups` (or omit COOP)
 * and call `prepareFromGesture({ keepOpenForFlow: true })` inside a click/tap handler for
 * multi-step flows or async pre-flight work (or supply `onPopupBlocked`).
 */

import { bytesToHex, toBytes } from "../bytes.js";
import { isDuskProviderTransport } from "../discovery.js";
import { DuskWalletOutcomeUnknownError, ERROR_CODES, rpcError } from "../errors.js";
import { normalizeContractId0x } from "../internal/contractId.js";
import type {
  ChainId,
  DuskNodeChangedPayload,
  DuskProfile,
  DuskProvider,
  DuskProviderCapabilities,
  DuskProviderDetail,
  DuskProviderInfo,
  DuskRpcRequest,
} from "../types.js";
import {
  POPUP_INTERACTIVE_METHODS,
  POPUP_KNOWN_CHAIN_IDS,
  POPUP_LIMITS,
  POPUP_PROTOCOL_ID,
  POPUP_PROTOCOL_VERSION,
  encodePopupEnvelope,
  parsePopupEnvelope,
  randomHex16,
  resolveWalletConnectUrl,
  toPlainJson,
  type PopupEnvelope,
  type PopupExpectedContext,
  type PopupWalletStateHint,
} from "./protocol.js";

export const DEFAULT_WEB_WALLET_RDNS = "network.dusk.web-wallet";
export const DEFAULT_WEB_WALLET_NAME = "Dusk Web Wallet";
export const DEFAULT_POPUP_FEATURES = "popup=yes,width=430,height=680";

const LOCAL_READ_METHODS = ["dusk_getCapabilities", "dusk_chainId", "dusk_profiles"] as const;
const UNSUPPORTED_METHODS = new Set(["dusk_getPublicBalance", "dusk_estimateGas"]);
const TERMINAL_METHODS = new Set(["dusk_sendTransaction", "dusk_signMessage", "dusk_signTypedData", "dusk_signAuth", "dusk_disconnect"]);
const PINNABLE_METHODS = new Set(["dusk_sendTransaction", "dusk_signMessage", "dusk_signTypedData", "dusk_signAuth"]);
const UNCERTAIN_ON_CLOSE_METHODS = new Set(["dusk_sendTransaction"]);

const CLOSE_POLL_MS = 250;
const WEB_POPUP_BRAND = Symbol.for("dusk.connect.webPopupProvider");
const WIRE_HEADER = { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION } as const;

export type PopupBlockedContext = {
  connectUrl: string;
  method: string;
  /** Synchronously retries `window.open` inside a user gesture; returns `null` after `signal` aborts. */
  open: () => Window | null;
  /** Aborted when `popupBlockedTimeoutMs` expires or the provider is destroyed. */
  readonly signal: AbortSignal;
};

export type PrepareFromGestureOptions = {
  /** Keep the popup open across sequential non-terminal requests (e.g. connect -> switchNetwork -> send). */
  keepOpenForFlow?: boolean;
  /** Pin expected chainId/account context on the next signing/sending request. */
  expected?: PopupExpectedContext;
};

export type WebPopupProviderOptions = {
  /** Absolute URL to the standalone web wallet's isolated `/connect.html` document. */
  connectUrl: string;
  /** Permit loopback HTTP (`localhost`, `127.0.0.1`, `[::1]`) for local dev only. Default: false. */
  allowLocalHttp?: boolean;
  popupFeatures?: string;
  handshakeTimeoutMs?: number;
  requestTimeoutMs?: number;
  popupBlockedTimeoutMs?: number;
  providerInfo?: Partial<DuskProviderInfo>;
  /** Recovery hook when `window.open` returns `null`. Return a `Window` from `ctx.open()`, or `null` to cancel (`4001`). */
  onPopupBlocked?: (ctx: PopupBlockedContext) => Promise<Window | null> | Window | null;
  /** Override `window` (primarily for unit tests). */
  windowRef?: Window;
};

export interface DuskWebPopupProvider extends DuskProvider {
  readonly [WEB_POPUP_BRAND]: true;
  readonly walletOrigin: string;
  readonly connectUrl: string;
  readonly info: DuskProviderInfo;
  readonly isBusy: boolean;
  prepareFromGesture(options?: PrepareFromGestureOptions): boolean;
  destroy(): void;
}

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (err: Error) => void };
type ActiveSession = {
  popup: Window;
  sessionId: string;
  boot: string | null;
  ready: boolean;
  readyDeferred: Deferred<string>;
  handshakeTimer: ReturnType<typeof setTimeout> | null;
  closePoller: ReturnType<typeof setInterval> | null;
};
type InFlightRequest = {
  requestId: string;
  method: string;
  dispatched: boolean;
  signingStarted: boolean;
  session: ActiveSession | null;
  deferred: Deferred<unknown>;
  timer: ReturnType<typeof setTimeout> | null;
  cancelBlockedWait?: () => void;
};
type CachedWalletState = {
  authorized: boolean;
  walletVersion: string;
  chainId: ChainId | null;
  nodeUrl: string;
  networkName: string;
  profiles: DuskProfile[];
};

const emptyState = (): CachedWalletState => ({
  authorized: false,
  walletVersion: "",
  chainId: null,
  nodeUrl: "",
  networkName: "",
  profiles: [],
});
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const cloneProfiles = (list: readonly DuskProfile[]): DuskProfile[] => list.map((p) => ({ ...p }));

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

function isPopupAlive(popup: Window | null | undefined): popup is Window {
  if (!popup) return false;
  try {
    return popup.closed === false;
  } catch {
    return false;
  }
}

function safeClose(popup: Window | null | undefined): void {
  if (!isPopupAlive(popup)) return;
  try {
    popup.close();
  } catch {
    // ignore cross-window close errors
  }
}

function encodeCheckedParam(field: string, value: unknown, encoder: (v: unknown) => string, hint: string): string {
  if (typeof value !== "string" && !(value instanceof Uint8Array) && !(value instanceof ArrayBuffer) && !Array.isArray(value)) {
    throw rpcError(ERROR_CODES.INVALID_PARAMS, `${field} must be ${hint}`);
  }
  try {
    return encoder(value);
  } catch (err) {
    throw rpcError(ERROR_CODES.INVALID_PARAMS, err instanceof Error ? `${field}: ${err.message}` : `${field} is invalid`);
  }
}

const encodeHexBytes = (field: string, value: unknown): string =>
  encodeCheckedParam(field, value, (v) => "0x" + bytesToHex(toBytes(v)).toLowerCase(), "a hex string or byte array");

const encodeContractId = (field: string, value: unknown): string =>
  encodeCheckedParam(
    field,
    value,
    (v) => normalizeContractId0x((v instanceof ArrayBuffer ? new Uint8Array(v) : v) as string | Uint8Array | number[]),
    "32 bytes (0x + 64 hex chars)"
  );

function normalizeProfilesFromWire(raw: unknown): DuskProfile[] | null {
  if (!Array.isArray(raw)) return null;
  const out: DuskProfile[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isPlainObject(item)) continue;
    const account = typeof item.account === "string" ? item.account.trim() : "";
    if (!account) continue;
    const next: DuskProfile = {
      profileId: typeof item.profileId === "string" && item.profileId.trim() ? item.profileId.trim() : `profile:${i}`,
      account,
    };
    if (typeof item.shieldedAddress === "string" && item.shieldedAddress.trim()) next.shieldedAddress = item.shieldedAddress.trim();
    if (typeof item.name === "string" && item.name.trim()) next.name = item.name.trim();
    out.push(next);
  }
  return out;
}

function normalizeInteractiveParams(method: string, params: unknown): unknown {
  if (method === "dusk_switchNetwork") {
    const raw = Array.isArray(params) ? params[0] : params;
    if (!isPlainObject(raw)) throw rpcError(ERROR_CODES.INVALID_PARAMS, "dusk_switchNetwork requires { chainId }");
    if (typeof raw.nodeUrl === "string" && raw.nodeUrl.trim()) {
      throw rpcError(ERROR_CODES.INVALID_PARAMS, "Web wallet supports known Dusk chainId presets only; custom nodeUrl is unsupported");
    }
    const chainId = typeof raw.chainId === "string" ? raw.chainId.trim() : "";
    if (!POPUP_KNOWN_CHAIN_IDS.has(chainId)) {
      throw rpcError(ERROR_CODES.INVALID_PARAMS, `Unknown or unsupported chainId "${chainId}"`);
    }
    return [{ chainId }];
  }
  if (method === "dusk_signMessage") {
    return isPlainObject(params) && params.message !== undefined && typeof params.message !== "string"
      ? { ...params, message: encodeHexBytes("message", params.message) }
      : params;
  }
  if (method === "dusk_sendTransaction") {
    if (!isPlainObject(params) || (params.kind !== "transfer" && params.kind !== "contract_call")) {
      throw rpcError(ERROR_CODES.INVALID_PARAMS, 'dusk_sendTransaction requires an object with kind "transfer" or "contract_call"');
    }
    if (params.kind === "contract_call") {
      const out: Record<string, unknown> = { ...params, contractId: encodeContractId("contractId", params.contractId) };
      if (out.fnArgs !== undefined) out.fnArgs = encodeHexBytes("fnArgs", out.fnArgs);
      return out;
    }
    return params;
  }
  if (method === "dusk_watchAsset") {
    if (!isPlainObject(params) || !isPlainObject(params.options)) {
      throw rpcError(ERROR_CODES.INVALID_PARAMS, "dusk_watchAsset requires { type, options }");
    }
    const nextOptions: Record<string, unknown> = {
      ...params.options,
      contractId: encodeContractId("options.contractId", params.options.contractId),
    };
    if (typeof nextOptions.tokenId === "bigint") nextOptions.tokenId = nextOptions.tokenId.toString();
    return { ...params, options: nextOptions };
  }
  return params;
}

function makeOutcomeUnknownError(prefix: string, req?: Pick<InFlightRequest, "requestId" | "method"> | null): DuskWalletOutcomeUnknownError {
  return new DuskWalletOutcomeUnknownError(
    `${prefix} after requesting your transaction. If you approved it, it may have gone through — check your wallet activity before trying again.`,
    req ? { data: { requestId: req.requestId, method: req.method } } : undefined
  );
}

/** Type guard identifying a {@link DuskWebPopupProvider}. */
export function isWebPopupProvider(value: unknown): value is DuskWebPopupProvider {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<PropertyKey, unknown>)[WEB_POPUP_BRAND] === true &&
    typeof (value as Record<PropertyKey, unknown>).prepareFromGesture === "function"
  );
}

/** Create a hardened cross-origin web-wallet popup {@link DuskProvider}. */
export function createWebPopupProvider(options: WebPopupProviderOptions): DuskWebPopupProvider {
  const rawWin = options.windowRef ?? (typeof window !== "undefined" ? window : undefined);
  if (!rawWin) throw new Error("createWebPopupProvider requires a browser Window environment");
  const win: Window = rawWin;

  let selfOrigin: string | undefined;
  try {
    if (typeof win.location?.origin === "string" && win.location.origin !== "null") selfOrigin = win.location.origin;
  } catch {
    selfOrigin = undefined;
  }

  const { connectUrl, walletOrigin } = resolveWalletConnectUrl(options.connectUrl, {
    ...(options.allowLocalHttp !== undefined ? { allowLocalHttp: options.allowLocalHttp } : {}),
    ...(selfOrigin !== undefined ? { selfOrigin } : {}),
  });

  const popupFeatures = options.popupFeatures ?? DEFAULT_POPUP_FEATURES;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? 15_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 150_000;
  const popupBlockedTimeoutMs = options.popupBlockedTimeoutMs ?? 60_000;
  for (const [k, v] of [
    ["handshakeTimeoutMs", handshakeTimeoutMs],
    ["requestTimeoutMs", requestTimeoutMs],
    ["popupBlockedTimeoutMs", popupBlockedTimeoutMs],
  ] as const) {
    if (!Number.isInteger(v) || v < 1) throw new TypeError(`${k} must be a positive integer`);
  }

  const uuid =
    options.providerInfo?.uuid?.trim() ||
    (typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : (() => {
          const h = randomHex16();
          return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
        })());
  const transport = isDuskProviderTransport(options.providerInfo?.transport)
    ? options.providerInfo.transport
    : "web";
  const info: DuskProviderInfo = Object.freeze({
    uuid,
    name: options.providerInfo?.name?.trim() || DEFAULT_WEB_WALLET_NAME,
    icon: options.providerInfo?.icon ?? "",
    rdns: (options.providerInfo?.rdns?.trim() || DEFAULT_WEB_WALLET_RDNS).toLowerCase(),
    transport,
  });

  let destroyed = false;
  let state = emptyState();
  let pendingFlow: { keepOpenForFlow?: boolean; expected?: PopupExpectedContext } = {};
  let session: ActiveSession | null = null;
  let inFlight: InFlightRequest | null = null;
  let requestCounter = 0;

  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  const emit = (eventName: string, payload: unknown): void => {
    for (const fn of [...(listeners.get(eventName) ?? [])]) {
      try {
        fn(payload);
      } catch {
        // ignore listener errors
      }
    }
  };

  function applyWalletState(hint: PopupWalletStateHint | undefined, fallbackProfiles?: DuskProfile[]): void {
    const prev = { ...state, profilesJson: JSON.stringify(state.profiles) };
    if (hint) {
      if (typeof hint.authorized === "boolean") state.authorized = hint.authorized;
      if (typeof hint.walletVersion === "string") state.walletVersion = hint.walletVersion.trim();
      if (hint.chainId === null || (typeof hint.chainId === "string" && hint.chainId.trim())) {
        state.chainId = hint.chainId === null ? null : hint.chainId.trim();
      }
      if (typeof hint.nodeUrl === "string") state.nodeUrl = hint.nodeUrl.trim();
      if (typeof hint.networkName === "string") state.networkName = hint.networkName.trim();
      const normalized = hint.profiles !== undefined ? normalizeProfilesFromWire(hint.profiles) : null;
      if (normalized) state.profiles = normalized;
    }
    if (fallbackProfiles) {
      state.authorized = fallbackProfiles.length > 0;
      state.profiles = cloneProfiles(fallbackProfiles);
    }
    if (!state.authorized) state = emptyState();

    if (!prev.authorized && state.authorized && state.chainId) emit("connect", { chainId: state.chainId });
    if (state.authorized && state.chainId && state.chainId !== prev.chainId) emit("chainChanged", state.chainId);
    if (state.authorized && state.chainId && state.nodeUrl && (state.chainId !== prev.chainId || state.nodeUrl !== prev.nodeUrl)) {
      emit("duskNodeChanged", { chainId: state.chainId, nodeUrl: state.nodeUrl, networkName: state.networkName } satisfies DuskNodeChangedPayload);
    }
    if (JSON.stringify(state.profiles) !== prev.profilesJson) emit("profilesChanged", cloneProfiles(state.profiles));
    if (prev.authorized && !state.authorized) {
      emit("disconnect", { code: ERROR_CODES.DISCONNECTED, message: "Disconnected from Dusk Web Wallet" });
    }
  }

  function postEnvelope(target: ActiveSession, envelope: PopupEnvelope): void {
    if (!isPopupAlive(target.popup)) {
      throw rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet popup is closed", { reason: "popup_closed" });
    }
    target.popup.postMessage(encodePopupEnvelope(envelope), walletOrigin);
  }

  function teardownSession(
    target: ActiveSession | null,
    opts: { closePopup?: boolean; notifyReason?: string; abortError?: Error } = {}
  ): void {
    if (!target) return;
    if (target.handshakeTimer !== null) clearTimeout(target.handshakeTimer);
    if (target.closePoller !== null) clearInterval(target.closePoller);
    target.handshakeTimer = null;
    target.closePoller = null;
    if (opts.notifyReason && target.boot && isPopupAlive(target.popup)) {
      try {
        postEnvelope(target, { ...WIRE_HEADER, type: "CLOSE", boot: target.boot, sessionId: target.sessionId, reason: opts.notifyReason });
      } catch {
        // best-effort teardown signal
      }
    }
    if (opts.closePopup) safeClose(target.popup);
    if (!target.ready) {
      target.readyDeferred.reject(
        opts.abortError ??
          rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet popup closed before ready", { reason: "coop_or_popup_closed" })
      );
    }
    if (session === target) session = null;
  }

  function settleInFlightError(err: Error): void {
    if (!inFlight) return;
    const req = inFlight;
    inFlight = null;
    if (req.timer !== null) clearTimeout(req.timer);
    req.cancelBlockedWait?.();
    req.deferred.reject(err);
  }

  function armRequestTimer(req: InFlightRequest, active: ActiveSession): void {
    if (req.timer !== null) clearTimeout(req.timer);
    req.timer = setTimeout(() => {
      if (inFlight !== req) return;
      const err =
        req.signingStarted && UNCERTAIN_ON_CLOSE_METHODS.has(req.method)
          ? makeOutcomeUnknownError("Timed out waiting for Dusk Web Wallet", req)
          : rpcError(ERROR_CODES.DISCONNECTED, `Dusk Web Wallet ${req.method} timed out`, { reason: "request_timeout" });
      if (TERMINAL_METHODS.has(req.method)) pendingFlow = {};
      teardownSession(active, { closePopup: true, notifyReason: "request_timeout", abortError: err });
      settleInFlightError(err);
    }, requestTimeoutMs);
  }

  function handleUnexpectedPopupLoss(
    target: ActiveSession,
    reason: "popup_closed" | "popup_reloaded" | "wallet_closed"
  ): void {
    const activeReq = inFlight?.session === target ? inFlight : null;
    const err =
      activeReq?.signingStarted && UNCERTAIN_ON_CLOSE_METHODS.has(activeReq.method)
        ? makeOutcomeUnknownError("Lost connection to Dusk Web Wallet", activeReq)
        : !target.ready && reason === "popup_closed"
          ? rpcError(
              ERROR_CODES.DISCONNECTED,
              "Could not reach the Dusk Web Wallet window before handshake (window closed or blocked by Cross-Origin-Opener-Policy; dApp must serve same-origin-allow-popups)",
              { reason: "coop_or_popup_closed" }
            )
          : activeReq?.dispatched && reason !== "popup_reloaded"
            ? rpcError(
                ERROR_CODES.USER_REJECTED,
                reason === "wallet_closed" ? "Dusk Web Wallet ended the popup session" : "User closed the Dusk Web Wallet popup",
                { reason }
              )
            : rpcError(
                ERROR_CODES.DISCONNECTED,
                reason === "popup_reloaded"
                  ? "Dusk Web Wallet popup reloaded unexpectedly"
                  : reason === "wallet_closed"
                    ? "Dusk Web Wallet ended the popup session"
                    : "Dusk Web Wallet popup closed",
                { reason }
              );

    if (activeReq && TERMINAL_METHODS.has(activeReq.method)) pendingFlow = {};
    teardownSession(target, {
      closePopup: reason !== "popup_closed",
      ...(reason === "wallet_closed" ? { notifyReason: "session_closed" } : {}),
      abortError: err,
    });
    if (activeReq && inFlight === activeReq) settleInFlightError(err);
  }

  function createSessionFromPopup(popup: Window): ActiveSession {
    const next: ActiveSession = {
      popup,
      sessionId: randomHex16(),
      boot: null,
      ready: false,
      readyDeferred: deferred<string>(),
      handshakeTimer: null,
      closePoller: null,
    };
    next.handshakeTimer = setTimeout(() => {
      if (next.ready) return;
      const err = rpcError(
        ERROR_CODES.DISCONNECTED,
        "Dusk Web Wallet popup handshake timed out (verify Cross-Origin-Opener-Policy: same-origin-allow-popups)",
        { reason: "coop_or_handshake_timeout" }
      );
      teardownSession(next, { closePopup: true, abortError: err });
      if (inFlight?.session === next) settleInFlightError(err);
    }, handshakeTimeoutMs);
    next.closePoller = setInterval(() => {
      if (!isPopupAlive(next.popup)) handleUnexpectedPopupLoss(next, "popup_closed");
    }, CLOSE_POLL_MS);
    session = next;
    return next;
  }

  function onMessage(event: MessageEvent): void {
    if (destroyed || !session || event.origin !== walletOrigin || event.source !== session.popup) return;
    if (Array.isArray(event.ports) && event.ports.length > 0) return;
    const parsed = parsePopupEnvelope(event.data);
    if (!parsed.ok) return;
    const msg = parsed.msg;

    if (msg.type === "READY") {
      if (!session.ready) {
        session.boot = msg.boot;
        session.ready = true;
        if (session.handshakeTimer !== null) clearTimeout(session.handshakeTimer);
        session.handshakeTimer = null;
        session.readyDeferred.resolve(msg.boot);
      } else if (msg.boot !== session.boot) {
        handleUnexpectedPopupLoss(session, "popup_reloaded");
      }
      return;
    }

    if (!session.ready || !session.boot || msg.boot !== session.boot || msg.sessionId !== session.sessionId) return;
    if (msg.type === "CLOSE") return handleUnexpectedPopupLoss(session, "wallet_closed");
    if (!inFlight || inFlight.session !== session || msg.requestId !== inFlight.requestId) return;

    if (msg.type === "PING") {
      try {
        postEnvelope(session, {
          ...WIRE_HEADER,
          type: "PONG",
          boot: session.boot,
          sessionId: session.sessionId,
          requestId: msg.requestId,
          nonce: msg.nonce,
        });
        if (UNCERTAIN_ON_CLOSE_METHODS.has(inFlight.method)) {
          inFlight.signingStarted = true;
          armRequestTimer(inFlight, session);
        }
      } catch {
        // closePoller settles if popup died mid-pong
      }
      return;
    }

    if (msg.type === "RES") {
      const req = inFlight;
      const currentSession = session;
      if (req.timer !== null) clearTimeout(req.timer);

      const isTerminal = TERMINAL_METHODS.has(req.method);
      const isWalletOutcomeUnknown =
        !msg.ok &&
        msg.error.code === ERROR_CODES.DISCONNECTED &&
        isPlainObject(msg.error.data) &&
        msg.error.data.reason === "outcome_unknown";
      const keepAlive = msg.ok && !isTerminal && pendingFlow.keepOpenForFlow === true;
      if (isTerminal || !msg.ok) pendingFlow = {};

      // Retire session BEFORE clearing inFlight and running listeners so a listener can start another RPC cleanly.
      // On wallet-reported outcome_unknown, leave the popup open so the wallet's own guidance screen stays visible.
      if (!keepAlive) {
        teardownSession(
          currentSession,
          isWalletOutcomeUnknown ? { closePopup: false } : { closePopup: true, notifyReason: "completed" }
        );
      }
      inFlight = null;

      const plainState = msg.state ? (toPlainJson(msg.state) as PopupWalletStateHint) : undefined;
      if (msg.ok) {
        const plainResult = toPlainJson(msg.result);
        if (req.method === "dusk_requestProfiles") {
          applyWalletState(plainState, normalizeProfilesFromWire(plainResult) ?? undefined);
        } else if (req.method === "dusk_disconnect" && plainResult) {
          applyWalletState({ ...plainState, authorized: false, profiles: [] });
        } else if (plainState) {
          applyWalletState(plainState);
        }
        req.deferred.resolve(plainResult);
      } else {
        if (plainState) applyWalletState(plainState);
        const plainData = msg.error.data !== undefined ? toPlainJson(msg.error.data) : undefined;
        req.deferred.reject(
          isWalletOutcomeUnknown
            ? new DuskWalletOutcomeUnknownError(msg.error.message, { data: plainData })
            : rpcError(msg.error.code, msg.error.message, plainData)
        );
      }
    }
  }

  win.addEventListener("message", onMessage);

  function openPopupSync(): Window | null {
    try {
      const popup = win.open(connectUrl, "_blank", popupFeatures);
      return isPopupAlive(popup) ? popup : null;
    } catch {
      return null;
    }
  }

  function prepareFromGesture(prepOpts: PrepareFromGestureOptions = {}): boolean {
    if (destroyed || inFlight) return false;
    if (prepOpts.keepOpenForFlow !== undefined) pendingFlow.keepOpenForFlow = prepOpts.keepOpenForFlow;
    if (prepOpts.expected) pendingFlow.expected = { ...prepOpts.expected };
    if (session && isPopupAlive(session.popup)) {
      try {
        session.popup.focus?.();
      } catch {
        // ignore focus failures
      }
      return true;
    }
    teardownSession(session, { closePopup: false });
    const popup = openPopupSync();
    if (!popup) return false;
    createSessionFromPopup(popup);
    return true;
  }

  function buildCapabilities(): DuskProviderCapabilities {
    return {
      provider: "dusk-web-popup",
      ...(state.authorized
        ? {
            ...(state.walletVersion ? { walletVersion: state.walletVersion } : {}),
            ...(state.chainId ? { chainId: state.chainId } : {}),
            ...(state.nodeUrl ? { nodeUrl: state.nodeUrl } : {}),
            ...(state.networkName ? { networkName: state.networkName } : {}),
          }
        : {}),
      methods: [...LOCAL_READ_METHODS, ...POPUP_INTERACTIVE_METHODS],
      txKinds: ["transfer", "contract_call"],
      limits: { ...POPUP_LIMITS },
      features: {
        shieldedRead: false,
        shieldedRecipients: true,
        shieldedReceiveAddress: true,
        signMessage: true,
        signTypedData: true,
        signTypedDataVersions: [1],
        signAuth: true,
        contractCallPrivacy: true,
        watchAsset: true,
      },
    } as DuskProviderCapabilities;
  }

  function resolveExpectedForMethod(method: string): PopupExpectedContext | undefined {
    if (!PINNABLE_METHODS.has(method)) return undefined;
    if (pendingFlow.expected) {
      const pinned = { ...pendingFlow.expected };
      delete pendingFlow.expected;
      return pinned;
    }
    if (method === "dusk_sendTransaction" && state.authorized) {
      const auto: PopupExpectedContext = {
        ...(state.chainId ? { chainId: state.chainId } : {}),
        ...(state.profiles[0]?.account ? { account: state.profiles[0].account } : {}),
      };
      if (auto.chainId || auto.account) return auto;
    }
    return undefined;
  }

  async function waitForBlockedRecovery(
    pending: InFlightRequest,
    method: string
  ): Promise<{ popup: Window | null; cancelledByUser: boolean }> {
    if (!options.onPopupBlocked) return { popup: null, cancelledByUser: false };
    let settled = false;
    let timedOut = false;
    let attemptedOpen = false;
    const controller = new AbortController();
    const stopDeferred = deferred<Window | null>();

    const stop = (isTimeout: boolean) => {
      if (settled) return;
      settled = true;
      timedOut = isTimeout;
      clearTimeout(timer);
      controller.abort();
      stopDeferred.resolve(null);
    };
    const timer = setTimeout(() => stop(true), popupBlockedTimeoutMs);
    pending.cancelBlockedWait = () => stop(false);

    const hookPromise = Promise.resolve().then(() =>
      options.onPopupBlocked!({
        connectUrl,
        method,
        signal: controller.signal,
        open: () => {
          if (controller.signal.aborted || settled || destroyed || inFlight !== pending) return null;
          attemptedOpen = true;
          return openPopupSync();
        },
      })
    );
    void hookPromise.then(
      (lateWin) => {
        if (settled || destroyed || inFlight !== pending) safeClose(lateWin);
      },
      () => {}
    );

    try {
      const candidate = await Promise.race([hookPromise, stopDeferred.promise]);
      settled = true;
      clearTimeout(timer);
      delete pending.cancelBlockedWait;
      if (destroyed || inFlight !== pending) {
        safeClose(candidate);
        return { popup: null, cancelledByUser: false };
      }
      return isPopupAlive(candidate)
        ? { popup: candidate, cancelledByUser: false }
        : { popup: null, cancelledByUser: !timedOut && !attemptedOpen };
    } catch (err) {
      stop(false);
      delete pending.cancelBlockedWait;
      throw err;
    }
  }

  async function request<T = unknown>(args: DuskRpcRequest): Promise<T> {
    if (destroyed) throw rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet provider has been destroyed");
    if (!args || typeof args.method !== "string" || !args.method.trim()) {
      throw rpcError(ERROR_CODES.INVALID_PARAMS, "RPC request must include a method string");
    }
    const method = args.method.trim();

    if (method === "dusk_getCapabilities") return buildCapabilities() as T;
    if (method === "dusk_chainId") return (state.authorized ? state.chainId : null) as T;
    if (method === "dusk_profiles") return (state.authorized ? cloneProfiles(state.profiles) : []) as T;
    if (UNSUPPORTED_METHODS.has(method)) {
      throw rpcError(ERROR_CODES.UNSUPPORTED, `${method} is not supported over the web-wallet popup transport; query the Dusk node directly`);
    }
    if (!POPUP_INTERACTIVE_METHODS.has(method)) {
      throw rpcError(ERROR_CODES.METHOD_NOT_FOUND, `Method not supported: ${method}`);
    }

    let normalizedParams: unknown;
    try {
      normalizedParams = normalizeInteractiveParams(method, args.params);
    } catch (err) {
      if (TERMINAL_METHODS.has(method)) pendingFlow = {};
      throw err;
    }
    if (inFlight) throw rpcError(ERROR_CODES.REQUEST_PENDING, "Another Dusk Web Wallet request is already pending");

    const requestId = `req-${++requestCounter}-${randomHex16().slice(0, 8)}`;
    const reqDeferred = deferred<unknown>();
    const pending: InFlightRequest = {
      requestId,
      method,
      dispatched: false,
      signingStarted: false,
      session: null,
      deferred: reqDeferred,
      timer: null,
    };
    inFlight = pending;

    try {
      let active = session && isPopupAlive(session.popup) ? session : null;
      if (!active) {
        teardownSession(session, { closePopup: false });
        let popup = openPopupSync();
        let cancelledByUser = false;
        if (!popup && options.onPopupBlocked) ({ popup, cancelledByUser } = await waitForBlockedRecovery(pending, method));
        if (destroyed || inFlight !== pending) return (await reqDeferred.promise) as T;
        if (!popup) {
          throw cancelledByUser
            ? rpcError(ERROR_CODES.USER_REJECTED, "User cancelled opening the Dusk Web Wallet popup", { reason: "popup_blocked_cancelled" })
            : rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet popup was blocked by the browser", { reason: "popup_blocked" });
        }
        active = createSessionFromPopup(popup);
      }

      pending.session = active;
      const boot = await active.readyDeferred.promise;
      if (destroyed || inFlight !== pending) return (await reqDeferred.promise) as T;

      const expected = resolveExpectedForMethod(method);
      const encoded = encodePopupEnvelope({
        ...WIRE_HEADER,
        type: "REQ",
        boot,
        sessionId: active.sessionId,
        requestId,
        method,
        ...(normalizedParams !== undefined ? { params: normalizedParams } : {}),
        ...(expected ? { expected } : {}),
      });

      armRequestTimer(pending, active);
      if (!isPopupAlive(active.popup)) {
        throw rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet popup closed before dispatch", { reason: "popup_closed" });
      }
      pending.dispatched = true;
      active.popup.postMessage(encoded, walletOrigin);
      return (await reqDeferred.promise) as T;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (inFlight === pending) {
        pendingFlow = {};
        teardownSession(pending.session, { closePopup: true, notifyReason: "dapp_closed", abortError: error });
        settleInFlightError(error);
      }
      return (await reqDeferred.promise) as T;
    }
  }

  const on = (eventName: string, handler: (...args: any[]) => void): void => {
    if (destroyed) return;
    let set = listeners.get(eventName);
    if (!set) listeners.set(eventName, (set = new Set()));
    set.add(handler);
  };
  const removeListener = (eventName: string, handler: (...args: any[]) => void): void => {
    listeners.get(eventName)?.delete(handler);
  };
  const once = (eventName: string, handler: (...args: any[]) => void): void => {
    const wrapped = (...args: any[]) => {
      removeListener(eventName, wrapped);
      handler(...args);
    };
    on(eventName, wrapped);
  };
  const removeAllListeners = (eventName?: string): void => {
    if (eventName === undefined) listeners.clear();
    else listeners.delete(eventName);
  };

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    pendingFlow = {};
    win.removeEventListener("message", onMessage);
    const err =
      inFlight?.signingStarted && UNCERTAIN_ON_CLOSE_METHODS.has(inFlight.method)
        ? makeOutcomeUnknownError("Dusk Web Wallet provider was destroyed", inFlight)
        : rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet provider has been destroyed", { reason: "provider_destroyed" });
    teardownSession(session, { closePopup: true, notifyReason: "dapp_closed", abortError: err });
    settleInFlightError(err);
    listeners.clear();
  }

  return {
    [WEB_POPUP_BRAND]: true,
    isDusk: true,
    walletOrigin,
    connectUrl,
    info,
    request,
    on,
    once,
    removeListener,
    off: removeListener,
    removeAllListeners,
    isConnected: () => !destroyed,
    get chainId() {
      return state.authorized ? state.chainId : null;
    },
    get profiles() {
      return state.authorized ? cloneProfiles(state.profiles) : [];
    },
    get isAuthorized() {
      return state.authorized;
    },
    get isBusy() {
      return Boolean(inFlight || (session && isPopupAlive(session.popup)));
    },
    prepareFromGesture,
    destroy,
  };
}

/** Create a {@link DuskProviderDetail} wrapping a {@link DuskWebPopupProvider}. */
export function createWebPopupProviderDetail(options: WebPopupProviderOptions): DuskProviderDetail {
  const provider = createWebPopupProvider(options);
  return { info: { ...provider.info }, provider };
}
