/**
 * Cross-origin top-level popup `window.postMessage` {@link DuskProvider} (`dusk.connect.popup` v1).
 *
 * The `window` `"message"` listener is attached ONLY while a popup session is open,
 * so creating this provider (including inside React StrictMode renders) leaks nothing.
 */

import { isDuskProviderTransport } from "../discovery.js";
import {
  DEFAULT_OUTCOME_UNKNOWN_MESSAGE,
  DuskError,
  ERROR_CODES,
  inspectOutcomeUncertainty,
  rpcError,
  toDuskError,
} from "../errors.js";
import type {
  ByteLike,
  ChainId,
  DuskNodePayload,
  DuskProfile,
  DuskProvider,
  DuskProviderCapabilities,
  DuskProviderInfo,
  DuskRpcRequest,
  ExpectedContext,
  SendTransactionParams,
} from "../types.js";
import {
  bytesToHex,
  normalizeContractId,
  normalizeExpectedContext,
  normalizeProfiles,
  normalizeTransactionParams,
  toBytes,
} from "../values.js";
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
  type PopupWalletStateHint,
} from "./protocol.js";

export const DEFAULT_WEB_WALLET_RDNS = "network.dusk.web-wallet";
export const DEFAULT_WEB_WALLET_NAME = "Dusk Web Wallet";
export const DEFAULT_POPUP_FEATURES = "popup=yes,width=430,height=680";

const LOCAL_READ_METHODS = ["dusk_getCapabilities", "dusk_chainId", "dusk_profiles"] as const;
const UNSUPPORTED_METHODS = new Set(["dusk_getPublicBalance", "dusk_estimateGas"]);
const TERMINAL_METHODS = new Set([
  "dusk_sendTransaction",
  "dusk_signMessage",
  "dusk_signTypedData",
  "dusk_signAuth",
  "dusk_disconnect",
]);
const PINNABLE_METHODS = new Set([
  "dusk_sendTransaction",
  "dusk_signMessage",
  "dusk_signTypedData",
  "dusk_signAuth",
]);
const UNCERTAIN_ON_CLOSE_METHODS = new Set(["dusk_sendTransaction"]);

const CLOSE_POLL_MS = 250;
const WEB_POPUP_BRAND: unique symbol = Symbol.for("dusk.connect.webPopupProvider") as never;
const WIRE_HEADER = { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION } as const;

export type PopupBlockedContext = Readonly<{
  connectUrl: string;
  method: string;
  /** Synchronously retries `window.open` inside a user gesture; returns `true` when opened. */
  retry: () => boolean;
  /** Dismisses recovery and cancels the pending request. */
  cancel: () => void;
  /** Aborted once the popup opens, recovery is cancelled, `popupBlockedTimeoutMs` expires, or the provider is destroyed. */
  readonly signal: AbortSignal;
}>;

export type PrepareFromGestureOptions = {
  /** Keep the popup open across sequential non-terminal requests (e.g. connect -> ensureChain -> send). */
  keepOpenForFlow?: boolean;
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
  /** Recovery hook when `window.open` returns `null`. Call `ctx.retry()` inside a user gesture or `ctx.cancel()`. */
  onPopupBlocked?: (ctx: PopupBlockedContext) => void;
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
  /** Idempotently close an idle prepared/kept-open popup and clear flow state (no-op while a request is active). */
  closePreparedPopup(): void;
  destroy(): void;
}

/** Provider detail preserving the concrete {@link DuskWebPopupProvider} type. */
export type DuskWebPopupProviderDetail = Readonly<{
  info: DuskProviderInfo;
  provider: DuskWebPopupProvider;
}>;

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
type PopupState = {
  authorized: boolean;
  walletVersion: string;
  chainId: ChainId | null;
  nodeUrl: string;
  networkName: string;
  profiles: readonly DuskProfile[];
};

const emptyState = (): PopupState => ({
  authorized: false,
  walletVersion: "",
  chainId: null,
  nodeUrl: "",
  networkName: "",
  profiles: Object.freeze([]),
});

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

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

function normalizeInteractiveParams(method: string, params: unknown): unknown {
  if (method === "dusk_switchNetwork") {
    const raw = Array.isArray(params) ? params[0] : params;
    if (!isPlainObject(raw)) {
      throw rpcError(ERROR_CODES.INVALID_PARAMS, "dusk_switchNetwork requires { chainId }");
    }
    if (typeof raw.nodeUrl === "string" && raw.nodeUrl.trim()) {
      throw rpcError(
        ERROR_CODES.INVALID_PARAMS,
        "Web wallet supports known Dusk chainId presets only; custom nodeUrl is unsupported"
      );
    }
    const chainId = typeof raw.chainId === "string" ? raw.chainId.trim() : "";
    if (!POPUP_KNOWN_CHAIN_IDS.has(chainId)) {
      throw rpcError(ERROR_CODES.INVALID_PARAMS, `Unknown or unsupported chainId "${chainId}"`);
    }
    return [{ chainId }];
  }

  if (method === "dusk_signMessage") {
    if (isPlainObject(params) && params.message !== undefined && typeof params.message !== "string") {
      try {
        return { ...params, message: `0x${bytesToHex(toBytes(params.message))}` };
      } catch (err) {
        throw rpcError(
          ERROR_CODES.INVALID_PARAMS,
          err instanceof Error ? `message: ${err.message}` : "message is invalid"
        );
      }
    }
    return params;
  }

  if (method === "dusk_sendTransaction") {
    return normalizeTransactionParams(params as SendTransactionParams);
  }

  if (method === "dusk_watchAsset") {
    if (!isPlainObject(params) || !isPlainObject(params.options)) {
      throw rpcError(ERROR_CODES.INVALID_PARAMS, "dusk_watchAsset requires { type, options }");
    }
    let contractId: string;
    try {
      contractId = normalizeContractId(params.options.contractId as ByteLike);
    } catch (err) {
      throw rpcError(
        ERROR_CODES.INVALID_PARAMS,
        err instanceof Error ? `options.contractId: ${err.message}` : "options.contractId is invalid"
      );
    }
    const nextOptions: Record<string, unknown> = { ...params.options, contractId };
    if (typeof nextOptions.tokenId === "bigint") nextOptions.tokenId = nextOptions.tokenId.toString();
    return { ...params, options: nextOptions };
  }

  return params;
}

function makeOutcomeUnknownError(
  prefix: string,
  req?: Pick<InFlightRequest, "requestId" | "method"> | null
): DuskError {
  return new DuskError(
    "outcome_unknown",
    `${prefix} after requesting your transaction. If you approved it, it may have gone through — check your wallet activity before trying again.`,
    {
      code: ERROR_CODES.DISCONNECTED,
      submission: "unknown",
      data: {
        reason: "outcome_unknown",
        sent: "unknown",
        ...(req ? { requestId: req.requestId, method: req.method } : {}),
      },
    }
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
    if (typeof win.location?.origin === "string" && win.location.origin !== "null") {
      selfOrigin = win.location.origin;
    }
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
  let messageAttached = false;
  let state: PopupState = emptyState();
  let keepOpenForFlow = false;
  let blockedInCurrentTurn = false;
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

  function attachMessageListener(): void {
    if (messageAttached || destroyed) return;
    win.addEventListener("message", onMessage);
    messageAttached = true;
  }

  function detachMessageListener(): void {
    if (!messageAttached) return;
    win.removeEventListener("message", onMessage);
    messageAttached = false;
  }

  function applyWalletState(
    hint: PopupWalletStateHint | undefined,
    fallbackProfiles?: readonly DuskProfile[]
  ): void {
    const prev = { ...state, profilesJson: JSON.stringify(state.profiles) };
    const next: PopupState = { ...state };
    if (hint) {
      if (typeof hint.authorized === "boolean") next.authorized = hint.authorized;
      if (typeof hint.walletVersion === "string") next.walletVersion = hint.walletVersion.trim();
      if (hint.chainId === null || (typeof hint.chainId === "string" && hint.chainId.trim())) {
        next.chainId = hint.chainId === null ? null : hint.chainId.trim();
      }
      if (typeof hint.nodeUrl === "string") next.nodeUrl = hint.nodeUrl.trim();
      if (typeof hint.networkName === "string") next.networkName = hint.networkName.trim();
      if (hint.profiles !== undefined) next.profiles = normalizeProfiles(hint.profiles);
    }
    if (fallbackProfiles) {
      if (hint?.authorized === undefined) next.authorized = fallbackProfiles.length > 0;
      if (hint?.profiles === undefined) next.profiles = normalizeProfiles(fallbackProfiles);
    }
    state = next.authorized ? next : emptyState();

    // All state fields are updated atomically before emitting any event.
    if (state.authorized && state.chainId && state.chainId !== prev.chainId) {
      emit("chainChanged", state.chainId);
    }
    if (
      state.authorized &&
      state.chainId &&
      state.nodeUrl &&
      (state.chainId !== prev.chainId || state.nodeUrl !== prev.nodeUrl)
    ) {
      emit("duskNodeChanged", {
        chainId: state.chainId,
        nodeUrl: state.nodeUrl,
        networkName: state.networkName,
      } satisfies DuskNodePayload);
    }
    if (JSON.stringify(state.profiles) !== prev.profilesJson) {
      emit("profilesChanged", [...state.profiles]);
    }
    if (!prev.authorized && state.authorized && state.chainId) {
      emit("connect", { chainId: state.chainId });
    }
    if (prev.authorized && !state.authorized) {
      emit("disconnect", { code: ERROR_CODES.DISCONNECTED, message: "Disconnected from Dusk Web Wallet" });
    }
  }

  function postEnvelope(target: ActiveSession, envelope: PopupEnvelope): void {
    if (!isPopupAlive(target.popup)) {
      throw rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet popup is closed", {
        reason: "popup_closed",
        sent: false,
      });
    }
    target.popup.postMessage(encodePopupEnvelope(envelope), walletOrigin);
  }

  function teardownSession(
    target: ActiveSession | null,
    opts: { closePopup?: boolean; notifyReason?: string; abortError?: Error; preserveFlow?: boolean } = {}
  ): void {
    if (!opts.preserveFlow) keepOpenForFlow = false;
    if (!target) return;
    if (target.handshakeTimer !== null) clearTimeout(target.handshakeTimer);
    if (target.closePoller !== null) clearInterval(target.closePoller);
    target.handshakeTimer = null;
    target.closePoller = null;
    if (opts.notifyReason && target.boot && isPopupAlive(target.popup)) {
      try {
        postEnvelope(target, {
          ...WIRE_HEADER,
          type: "CLOSE",
          boot: target.boot,
          sessionId: target.sessionId,
          reason: opts.notifyReason,
        });
      } catch {
        // best-effort teardown signal
      }
    }
    if (opts.closePopup) safeClose(target.popup);
    if (!target.ready) {
      target.readyDeferred.reject(
        opts.abortError ??
          rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet popup closed before ready", {
            reason: "coop_or_popup_closed",
            sent: false,
          })
      );
    }
    if (session === target) {
      session = null;
      detachMessageListener();
    }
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
          : rpcError(ERROR_CODES.DISCONNECTED, `Dusk Web Wallet ${req.method} timed out`, {
              reason: "request_timeout",
              sent: false,
            });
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
              { reason: "coop_or_popup_closed", sent: false }
            )
          : activeReq?.dispatched && reason !== "popup_reloaded"
            ? rpcError(
                ERROR_CODES.USER_REJECTED,
                reason === "wallet_closed"
                  ? "Dusk Web Wallet ended the popup session"
                  : "User closed the Dusk Web Wallet popup",
                { reason, sent: false }
              )
            : rpcError(
                ERROR_CODES.DISCONNECTED,
                reason === "popup_reloaded"
                  ? "Dusk Web Wallet popup reloaded unexpectedly"
                  : reason === "wallet_closed"
                    ? "Dusk Web Wallet ended the popup session"
                    : "Dusk Web Wallet popup closed",
                { reason, sent: false }
              );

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
        { reason: "coop_or_handshake_timeout", sent: false }
      );
      teardownSession(next, { closePopup: true, abortError: err });
      if (inFlight?.session === next) settleInFlightError(err);
    }, handshakeTimeoutMs);
    next.closePoller = setInterval(() => {
      if (!isPopupAlive(next.popup)) handleUnexpectedPopupLoss(next, "popup_closed");
    }, CLOSE_POLL_MS);
    session = next;
    attachMessageListener();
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

    if (!session.ready || !session.boot || msg.boot !== session.boot || msg.sessionId !== session.sessionId) {
      return;
    }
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
        isPlainObject(msg.error.data) &&
        (msg.error.data.reason === "outcome_unknown" || msg.error.data.sent === "unknown");
      const keepAlive = msg.ok && !isTerminal && keepOpenForFlow;

      // Retire session BEFORE clearing inFlight and running listeners.
      // Leave popup open on wallet-reported outcome_unknown so guidance stays visible.
      if (!keepAlive) {
        teardownSession(
          currentSession,
          isWalletOutcomeUnknown
            ? { closePopup: false }
            : { closePopup: true, notifyReason: "completed" }
        );
      }
      inFlight = null;

      const plainState = msg.state ? (toPlainJson(msg.state) as PopupWalletStateHint) : undefined;
      if (msg.ok) {
        const plainResult = toPlainJson(msg.result);
        if (req.method === "dusk_requestProfiles") {
          applyWalletState(plainState, normalizeProfiles(plainResult));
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
            ? new DuskError(
                "outcome_unknown",
                msg.error.code === ERROR_CODES.DISCONNECTED && msg.error.message.trim()
                  ? msg.error.message
                  : DEFAULT_OUTCOME_UNKNOWN_MESSAGE,
                {
                  code: ERROR_CODES.DISCONNECTED,
                  submission: "unknown",
                  data: isPlainObject(plainData)
                    ? { ...plainData, reason: "outcome_unknown", sent: "unknown" }
                    : { reason: "outcome_unknown", sent: "unknown" },
                }
              )
            : rpcError(msg.error.code, msg.error.message, plainData)
        );
      }
    }
  }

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
    if (session && isPopupAlive(session.popup)) {
      if (prepOpts.keepOpenForFlow !== undefined) keepOpenForFlow = prepOpts.keepOpenForFlow;
      try {
        session.popup.focus?.();
      } catch {
        // ignore focus failures
      }
      return true;
    }
    teardownSession(session, { closePopup: false });
    if (prepOpts.keepOpenForFlow !== undefined) keepOpenForFlow = prepOpts.keepOpenForFlow;
    const popup = openPopupSync();
    if (!popup) {
      blockedInCurrentTurn = true;
      queueMicrotask(() => {
        blockedInCurrentTurn = false;
        if (!inFlight && !session) keepOpenForFlow = false;
      });
      return false;
    }
    createSessionFromPopup(popup);
    return true;
  }

  function closePreparedPopup(): void {
    if (destroyed) return;
    keepOpenForFlow = false;
    blockedInCurrentTurn = false;
    if (inFlight) return;
    if (session) {
      teardownSession(session, { closePopup: true, notifyReason: "dapp_closed" });
    }
  }

  function buildCapabilities(): DuskProviderCapabilities {
    return Object.freeze({
      provider: "dusk-web-popup",
      ...(state.authorized
        ? {
            ...(state.walletVersion ? { walletVersion: state.walletVersion } : {}),
            ...(state.chainId ? { chainId: state.chainId } : {}),
            ...(state.nodeUrl ? { nodeUrl: state.nodeUrl } : {}),
            ...(state.networkName ? { networkName: state.networkName } : {}),
          }
        : {}),
      methods: Object.freeze([...LOCAL_READ_METHODS, ...POPUP_INTERACTIVE_METHODS]),
      txKinds: Object.freeze(["transfer", "contract_call"] as const),
      limits: POPUP_LIMITS,
      features: Object.freeze({
        shieldedRead: false,
        shieldedRecipients: true,
        shieldedReceiveAddress: true,
        signMessage: true,
        signTypedData: true,
        signTypedDataVersions: Object.freeze([1]),
        signAuth: true,
        contractCallPrivacy: true,
        watchAsset: true,
      }),
    });
  }

  function resolveExpectedForMethod(
    method: string,
    explicit?: ExpectedContext
  ): ExpectedContext | undefined {
    if (!PINNABLE_METHODS.has(method)) return undefined;
    return normalizeExpectedContext(explicit);
  }

  async function waitForBlockedRecovery(
    pending: InFlightRequest,
    method: string
  ): Promise<{ popup: Window | null; cancelledByUser: boolean }> {
    if (!options.onPopupBlocked) return { popup: null, cancelledByUser: false };
    let settled = false;
    let attemptedRetry = false;
    let openedWindow: Window | null = null;
    const controller = new AbortController();
    const resultDeferred = deferred<{ popup: Window | null; cancelledByUser: boolean }>();

    const finish = (popup: Window | null, cancelledByUser: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      controller.abort();
      resultDeferred.resolve({ popup, cancelledByUser });
    };

    const timer = setTimeout(() => finish(null, false), popupBlockedTimeoutMs);
    pending.cancelBlockedWait = () => {
      if (openedWindow) {
        safeClose(openedWindow);
        openedWindow = null;
      }
      finish(null, false);
    };

    const ctx: PopupBlockedContext = Object.freeze({
      connectUrl,
      method,
      signal: controller.signal,
      retry: () => {
        if (settled || controller.signal.aborted || destroyed || inFlight !== pending) return false;
        attemptedRetry = true;
        const opened = openPopupSync();
        if (!opened) return false;
        openedWindow = opened;
        finish(opened, false);
        return true;
      },
      cancel: () => {
        if (settled || controller.signal.aborted || destroyed || inFlight !== pending) return;
        finish(null, !attemptedRetry);
      },
    });

    try {
      options.onPopupBlocked(ctx);
      return await resultDeferred.promise;
    } catch (err) {
      if (openedWindow) {
        safeClose(openedWindow);
        openedWindow = null;
      }
      finish(null, false);
      throw err;
    } finally {
      openedWindow = null;
      delete pending.cancelBlockedWait;
    }
  }

  async function request<T = unknown>(args: DuskRpcRequest): Promise<T> {
    if (destroyed) {
      throw rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet provider has been destroyed", {
        reason: "provider_destroyed",
        sent: false,
      });
    }
    if (!args || typeof args.method !== "string" || !args.method.trim()) {
      throw rpcError(ERROR_CODES.INVALID_PARAMS, "RPC request must include a method string");
    }
    const method = args.method.trim();

    if (method === "dusk_getCapabilities") return buildCapabilities() as T;
    if (method === "dusk_chainId") return (state.authorized ? state.chainId : null) as T;
    if (method === "dusk_profiles") return (state.authorized ? [...state.profiles] : []) as T;
    if (UNSUPPORTED_METHODS.has(method)) {
      throw rpcError(
        ERROR_CODES.UNSUPPORTED,
        `${method} is not supported over the web-wallet popup transport; query the Dusk node directly`
      );
    }
    if (!POPUP_INTERACTIVE_METHODS.has(method)) {
      throw rpcError(ERROR_CODES.METHOD_NOT_FOUND, `Method not supported: ${method}`);
    }

    let normalizedParams: unknown;
    let expected: ExpectedContext | undefined;
    try {
      normalizedParams = normalizeInteractiveParams(method, args.params);
      expected = resolveExpectedForMethod(method, args.expected);
    } catch (err) {
      if (TERMINAL_METHODS.has(method)) keepOpenForFlow = false;
      throw err;
    }
    if (inFlight) {
      throw rpcError(ERROR_CODES.REQUEST_PENDING, "Another Dusk Web Wallet request is already pending");
    }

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
        const hadDeadSession = session !== null;
        const preserveFlow = !hadDeadSession && blockedInCurrentTurn;
        teardownSession(session, { closePopup: false, preserveFlow });
        const skipSyncOpen = blockedInCurrentTurn;
        blockedInCurrentTurn = false;
        let popup = skipSyncOpen ? null : openPopupSync();
        let cancelledByUser = false;
        if (!popup && options.onPopupBlocked) {
          ({ popup, cancelledByUser } = await waitForBlockedRecovery(pending, method));
        }
        if (destroyed || inFlight !== pending) {
          safeClose(popup);
          return (await reqDeferred.promise) as T;
        }
        if (!popup) {
          throw cancelledByUser
            ? rpcError(ERROR_CODES.USER_REJECTED, "User cancelled opening the Dusk Web Wallet popup", {
                reason: "popup_blocked_cancelled",
                sent: false,
              })
            : rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet popup was blocked by the browser", {
                reason: "popup_blocked",
                sent: false,
              });
        }
        active = createSessionFromPopup(popup);
      }

      pending.session = active;
      const boot = await active.readyDeferred.promise;
      if (destroyed || inFlight !== pending) return (await reqDeferred.promise) as T;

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
        throw rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet popup closed before dispatch", {
          reason: "popup_closed",
          sent: false,
        });
      }
      pending.dispatched = true;
      active.popup.postMessage(encoded, walletOrigin);
      return (await reqDeferred.promise) as T;
    } catch (err) {
      let error: Error = err instanceof Error ? err : new Error(String(err));
      if (!pending.dispatched && !inspectOutcomeUncertainty(error).uncertain) {
        const dErr = toDuskError(error);
        const existingData = isPlainObject(dErr.data) ? dErr.data : undefined;
        error = new DuskError(dErr.reason, dErr.message, {
          ...(dErr.code !== undefined ? { code: dErr.code } : {}),
          data: { ...(existingData ?? {}), sent: false },
          ...(method === "dusk_sendTransaction" ? { submission: "not_sent" } : {}),
          cause: dErr,
        });
      }
      if (inFlight === pending) {
        teardownSession(pending.session, {
          closePopup: true,
          notifyReason: "dapp_closed",
          abortError: error,
        });
        settleInFlightError(error);
      }
      return (await reqDeferred.promise) as T;
    }
  }

  const on = (eventName: string, handler: (...args: any[]) => void): void => {
    if (typeof handler !== "function") return;
    let set = listeners.get(eventName);
    if (!set) {
      set = new Set();
      listeners.set(eventName, set);
    }
    set.add(handler);
  };

  const off = (eventName: string, handler: (...args: any[]) => void): void => {
    listeners.get(eventName)?.delete(handler);
  };

  const once = (eventName: string, handler: (...args: any[]) => void): void => {
    if (typeof handler !== "function") return;
    const wrapper = (...args: any[]) => {
      off(eventName, wrapper);
      handler(...args);
    };
    on(eventName, wrapper);
  };

  const removeAllListeners = (eventName?: string): void => {
    if (eventName) listeners.delete(eventName);
    else listeners.clear();
  };

  const destroy = (): void => {
    if (destroyed) return;
    destroyed = true;
    keepOpenForFlow = false;
    blockedInCurrentTurn = false;
    const active = session;
    const err =
      inFlight?.signingStarted && UNCERTAIN_ON_CLOSE_METHODS.has(inFlight.method)
        ? makeOutcomeUnknownError("Dusk Web Wallet provider was destroyed", inFlight)
        : rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet provider was destroyed", {
            reason: "provider_destroyed",
            sent: false,
          });
    teardownSession(active, { closePopup: true, notifyReason: "dapp_closed", abortError: err });
    detachMessageListener();
    settleInFlightError(err);
    listeners.clear();
  };

  return {
    [WEB_POPUP_BRAND]: true,
    isDusk: true,
    walletOrigin,
    connectUrl,
    info,
    get isBusy() {
      return inFlight !== null;
    },
    get chainId() {
      return state.authorized ? state.chainId : null;
    },
    get node() {
      return state.authorized && state.chainId && state.nodeUrl
        ? Object.freeze({
            chainId: state.chainId,
            nodeUrl: state.nodeUrl,
            ...(state.networkName ? { networkName: state.networkName } : {}),
          })
        : null;
    },
    get profiles() {
      return state.authorized ? state.profiles : Object.freeze([]);
    },
    get isAuthorized() {
      return state.authorized;
    },
    request,
    on,
    once,
    off,
    removeListener: off,
    removeAllListeners,
    prepareFromGesture,
    closePreparedPopup,
    destroy,
  };
}

/** Create a {@link DuskWebPopupProviderDetail} wrapping a new {@link DuskWebPopupProvider}. */
export function createWebPopupProviderDetail(
  options: WebPopupProviderOptions
): DuskWebPopupProviderDetail {
  const provider = createWebPopupProvider(options);
  return Object.freeze({ info: provider.info, provider });
}
