/**
 * Cross-origin top-level popup `window.postMessage` {@link DuskProvider} implementation
 * (`dusk.connect.popup` v1).
 *
 * Host dApp requirements:
 * - Serve `Cross-Origin-Opener-Policy: same-origin-allow-popups` (or omit COOP);
 *   `COOP: same-origin` severs `window.opener` and prevents the `READY` handshake.
 * - Call `prepareFromGesture()` synchronously inside the user's click/tap handler
 *   whenever async work (such as gas estimation or chain checks) precedes `request()`,
 *   or provide `onPopupBlocked` to render a "Continue in Dusk Wallet" recovery button.
 */

import { bytesToHex, toBytes } from "../bytes.js";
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
  POPUP_LOCAL_READ_METHODS,
  POPUP_PINNABLE_METHODS,
  POPUP_PROTOCOL_ID,
  POPUP_PROTOCOL_VERSION,
  POPUP_TERMINAL_METHODS,
  POPUP_UNCERTAIN_ON_CLOSE_METHODS,
  POPUP_UNSUPPORTED_METHODS,
  encodePopupEnvelope,
  parsePopupEnvelope,
  randomHex16,
  resolveWalletConnectUrl,
  toPlainJson,
  type PopupExpectedContext,
  type PopupReqMessage,
  type PopupResMessage,
  type PopupWalletStateHint,
} from "./protocol.js";

/** Default provider RDNS advertised by the standalone Dusk Web Wallet popup transport. */
export const DEFAULT_WEB_WALLET_RDNS = "network.dusk.web-wallet";

/** Default display name advertised by the standalone Dusk Web Wallet popup transport. */
export const DEFAULT_WEB_WALLET_NAME = "Dusk Web Wallet";

/** Default popup window dimensions matching the approval layout. */
export const DEFAULT_POPUP_FEATURES = "popup=yes,width=430,height=680";

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 150_000;
const DEFAULT_POPUP_BLOCKED_TIMEOUT_MS = 60_000;
const DEFAULT_FLOW_GRACE_MS = 5_000;
const CLOSE_POLL_MS = 250;

const WEB_POPUP_BRAND = Symbol.for("dusk.connect.webPopupProvider");

/** Context passed to {@link WebPopupProviderOptions.onPopupBlocked}. */
export type PopupBlockedContext = {
  /** Exact `/connect.html` URL to open in a fresh user gesture. */
  connectUrl: string;
  /** RPC method that triggered the popup. */
  method: string;
  /**
   * Synchronously retries `window.open` when invoked from a user click/tap handler.
   * Returns `null` without opening a window once `signal` has aborted.
   */
  open: () => Window | null;
  /**
   * Aborted if the blocked-popup wait expires (`popupBlockedTimeoutMs`) or the
   * provider is destroyed, so dApps can dismiss stale recovery UI immediately.
   */
  readonly signal: AbortSignal;
};

/** Options passed to {@link DuskWebPopupProvider.prepareFromGesture}. */
export type PrepareFromGestureOptions = {
  /** Keep the opened popup alive across sequential non-terminal requests (e.g. connect -> switchNetwork -> sendTransaction). */
  keepOpenForFlow?: boolean;
  /** Pin expected chainId/account context on the signing/sending request in this flow. */
  expected?: PopupExpectedContext;
};

/** Configuration for {@link createWebPopupProvider}. */
export type WebPopupProviderOptions = {
  /** Absolute URL to the standalone web wallet's isolated `/connect.html` document. */
  connectUrl: string;
  /** Permit loopback HTTP (`localhost`, `127.0.0.1`, `[::1]`) for local development only. Default: false. */
  allowLocalHttp?: boolean;
  /** Popup features string passed to `window.open`. Default: `"popup=yes,width=430,height=680"`. */
  popupFeatures?: string;
  /** Handshake timeout awaiting `READY` in ms. Default: 15_000. */
  handshakeTimeoutMs?: number;
  /** Per-request timeout awaiting `RES` in ms (refreshed after `PING`/`PONG` on sends). Default: 150_000. */
  requestTimeoutMs?: number;
  /** Maximum time to wait for `onPopupBlocked` recovery hook before failing closed. Default: 60_000. */
  popupBlockedTimeoutMs?: number;
  /**
   * Grace window (ms) to keep a non-terminal popup open after `dusk_requestProfiles` or
   * `dusk_switchNetwork` so an immediately chained `switchChain` / `sendTransaction`
   * reuses the live popup without triggering a second `window.open`. Set `0` to close
   * non-terminal popups immediately unless `keepOpenForFlow: true` was set. Default: 5_000.
   */
  flowGraceMs?: number;
  /** Optional custom provider metadata overrides for discovery/picker UIs. */
  providerInfo?: Partial<DuskProviderInfo>;
  /**
   * Optional recovery hook invoked when `window.open` returns `null` (e.g., Safari popup blocker
   * after an async gap). Return a freshly opened `Window` (from a user click calling `ctx.open()`)
   * to continue the pending request, or `null` without calling `ctx.open()` to reject as a user
   * cancel (`4001`, `popup_blocked_cancelled`). If `ctx.open()` is blocked again or `ctx.signal`
   * aborts on timeout, the request fails with `4900` (`popup_blocked`).
   */
  onPopupBlocked?: (ctx: PopupBlockedContext) => Promise<Window | null> | Window | null;
  /**
   * Optional diagnostic callback invoked when the popup handle closes before `READY` or times out
   * waiting for `READY` — typically indicating `Cross-Origin-Opener-Policy: same-origin` on the dApp
   * (or the user closing the popup immediately before load).
   */
  onCoopMismatch?: (detail: {
    walletOrigin: string;
    method: string;
    reason: "coop_or_popup_closed" | "coop_or_handshake_timeout";
  }) => void;
  /** Override `window` (primarily for unit tests). */
  windowRef?: Window;
};

/** Extended {@link DuskProvider} returned by {@link createWebPopupProvider}. */
export interface DuskWebPopupProvider extends DuskProvider {
  readonly [WEB_POPUP_BRAND]: true;
  /** Normalized wallet origin (`https://...`) bound to all `postMessage` calls. */
  readonly walletOrigin: string;
  /** Normalized `/connect.html` URL opened in the popup. */
  readonly connectUrl: string;
  /** Provider metadata suitable for discovery and {@link DuskWallet}. */
  readonly info: DuskProviderInfo;
  /** True while a popup window is open or an interactive request is in flight. */
  readonly isBusy: boolean;
  /**
   * Synchronously open/reserve the popup window inside a user click/tap handler
   * before running async pre-flight work (e.g., gas estimation or `ensureChain`).
   * Returns `true` if a live popup handle is ready, `false` if blocked.
   */
  prepareFromGesture(options?: PrepareFromGestureOptions): boolean;
  /** Tear down message listeners, reject any in-flight request, and close any open popup. */
  destroy(): void;
}

type ActiveSession = {
  popup: Window;
  sessionId: string;
  boot: string | null;
  ready: boolean;
  readyPromise: Promise<string>;
  resolveReady: (boot: string) => void;
  rejectReady: (err: Error) => void;
  handshakeTimer: ReturnType<typeof setTimeout> | null;
  closePoller: ReturnType<typeof setInterval> | null;
  graceTimer: ReturnType<typeof setTimeout> | null;
};

type InFlightRequest = {
  requestId: string;
  method: string;
  dispatched: boolean;
  session: ActiveSession | null;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
  cancelBlockedWait?: () => void;
};

function isPopupAlive(popup: Window | null | undefined): popup is Window {
  if (!popup) return false;
  try {
    return popup.closed === false;
  } catch {
    return false;
  }
}

function cloneProfiles(list: readonly DuskProfile[]): DuskProfile[] {
  return list.map((p) => ({ ...p }));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateAndEncodeBytes(value: unknown, fieldName: string): string {
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array || value instanceof ArrayBuffer || Array.isArray(value)) {
    try {
      return "0x" + bytesToHex(toBytes(value)).toLowerCase();
    } catch (err) {
      throw rpcError(
        ERROR_CODES.INVALID_PARAMS,
        err instanceof Error ? `${fieldName}: ${err.message}` : `${fieldName} is invalid`
      );
    }
  }
  throw rpcError(ERROR_CODES.INVALID_PARAMS, `${fieldName} must be a hex/UTF-8 string, Uint8Array, ArrayBuffer, or byte array`);
}

function validateAndEncodeHexBytes(value: unknown, fieldName: string): string {
  if (
    typeof value === "string" ||
    value instanceof Uint8Array ||
    value instanceof ArrayBuffer ||
    Array.isArray(value)
  ) {
    try {
      return "0x" + bytesToHex(toBytes(value)).toLowerCase();
    } catch (err) {
      throw rpcError(
        ERROR_CODES.INVALID_PARAMS,
        err instanceof Error ? `${fieldName}: ${err.message}` : `${fieldName} is invalid`
      );
    }
  }
  throw rpcError(ERROR_CODES.INVALID_PARAMS, `${fieldName} must be a hex string, Uint8Array, ArrayBuffer, or byte array`);
}

function validateAndEncodeContractId(value: unknown, fieldName: string): string {
  if (
    typeof value === "string" ||
    value instanceof Uint8Array ||
    value instanceof ArrayBuffer ||
    Array.isArray(value)
  ) {
    try {
      return normalizeContractId0x(value instanceof ArrayBuffer ? new Uint8Array(value) : value);
    } catch (err) {
      throw rpcError(
        ERROR_CODES.INVALID_PARAMS,
        err instanceof Error ? `${fieldName}: ${err.message}` : `${fieldName} is invalid`
      );
    }
  }
  throw rpcError(ERROR_CODES.INVALID_PARAMS, `${fieldName} must be 32 bytes (0x + 64 hex chars)`);
}

function normalizeProfilesFromWire(raw: unknown): DuskProfile[] | null {
  if (!Array.isArray(raw)) return null;
  const out: DuskProfile[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!isPlainObject(item)) continue;
    const account = typeof item.account === "string" ? item.account.trim() : "";
    if (!account) continue;
    const profileId =
      typeof item.profileId === "string" && item.profileId.trim()
        ? item.profileId.trim()
        : `profile:${i}`;
    const next: DuskProfile = { profileId, account };
    if (typeof item.shieldedAddress === "string" && item.shieldedAddress.trim()) {
      next.shieldedAddress = item.shieldedAddress.trim();
    }
    if (typeof item.name === "string" && item.name.trim()) {
      next.name = item.name.trim();
    }
    out.push(next);
  }
  return out;
}

function normalizeInteractiveParams(method: string, params: unknown): unknown {
  if (method === "dusk_switchNetwork") {
    const raw = Array.isArray(params) ? params[0] : params;
    if (!isPlainObject(raw)) {
      throw rpcError(ERROR_CODES.INVALID_PARAMS, "dusk_switchNetwork requires { chainId }");
    }
    const nodeUrl = typeof raw.nodeUrl === "string" ? raw.nodeUrl.trim() : "";
    if (nodeUrl) {
      throw rpcError(
        ERROR_CODES.INVALID_PARAMS,
        "Web wallet supports known Dusk network chainId presets only; custom nodeUrl is not supported"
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
      return {
        ...params,
        message: validateAndEncodeBytes(params.message, "message"),
      };
    }
    return params;
  }

  if (method === "dusk_sendTransaction") {
    if (!isPlainObject(params)) {
      throw rpcError(ERROR_CODES.INVALID_PARAMS, "dusk_sendTransaction requires a transaction parameter object");
    }
    if (params.kind !== "transfer" && params.kind !== "contract_call") {
      throw rpcError(
        ERROR_CODES.INVALID_PARAMS,
        'dusk_sendTransaction requires kind "transfer" or "contract_call"'
      );
    }
    if (params.kind === "contract_call") {
      const out: Record<string, unknown> = { ...params };
      out.contractId = validateAndEncodeContractId(out.contractId, "contractId");
      if (out.fnArgs !== undefined) {
        out.fnArgs = validateAndEncodeHexBytes(out.fnArgs, "fnArgs");
      }
      return out;
    }
    return params;
  }

  if (method === "dusk_watchAsset") {
    if (!isPlainObject(params) || !isPlainObject(params.options)) {
      throw rpcError(ERROR_CODES.INVALID_PARAMS, "dusk_watchAsset requires { type, options }");
    }
    const nextOptions: Record<string, unknown> = { ...params.options };
    nextOptions.contractId = validateAndEncodeContractId(nextOptions.contractId, "options.contractId");
    if (typeof nextOptions.tokenId === "bigint") {
      nextOptions.tokenId = nextOptions.tokenId.toString();
    }
    return { ...params, options: nextOptions };
  }

  return params;
}

function makeUuidLike(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  const hex = randomHex16();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Type guard identifying a {@link DuskWebPopupProvider}. */
export function isWebPopupProvider(value: unknown): value is DuskWebPopupProvider {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Record<PropertyKey, unknown>)[WEB_POPUP_BRAND] === true
  );
}

/**
 * Create a hardened cross-origin web-wallet popup {@link DuskProvider}.
 */
export function createWebPopupProvider(options: WebPopupProviderOptions): DuskWebPopupProvider {
  const rawWin = options.windowRef ?? (typeof window !== "undefined" ? window : undefined);
  if (!rawWin) {
    throw new Error("createWebPopupProvider requires a browser Window environment");
  }
  const win: Window = rawWin;

  let selfOrigin: string | undefined;
  try {
    if (typeof win.location?.origin === "string" && win.location.origin !== "null") {
      selfOrigin = win.location.origin;
    }
  } catch {
    selfOrigin = undefined;
  }

  const resolveOpts: { allowLocalHttp?: boolean; selfOrigin?: string } = {};
  if (options.allowLocalHttp !== undefined) resolveOpts.allowLocalHttp = options.allowLocalHttp;
  if (selfOrigin !== undefined) resolveOpts.selfOrigin = selfOrigin;
  const { connectUrl, walletOrigin } = resolveWalletConnectUrl(options.connectUrl, resolveOpts);

  const popupFeatures = options.popupFeatures ?? DEFAULT_POPUP_FEATURES;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const popupBlockedTimeoutMs = options.popupBlockedTimeoutMs ?? DEFAULT_POPUP_BLOCKED_TIMEOUT_MS;
  const flowGraceMs = options.flowGraceMs ?? DEFAULT_FLOW_GRACE_MS;

  if (!Number.isInteger(handshakeTimeoutMs) || handshakeTimeoutMs < 1) {
    throw new TypeError("handshakeTimeoutMs must be a positive integer");
  }
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1) {
    throw new TypeError("requestTimeoutMs must be a positive integer");
  }
  if (!Number.isInteger(popupBlockedTimeoutMs) || popupBlockedTimeoutMs < 1) {
    throw new TypeError("popupBlockedTimeoutMs must be a positive integer");
  }
  if (!Number.isInteger(flowGraceMs) || flowGraceMs < 0) {
    throw new TypeError("flowGraceMs must be a non-negative integer");
  }

  const info: DuskProviderInfo = Object.freeze({
    uuid: options.providerInfo?.uuid?.trim() || makeUuidLike(),
    name: options.providerInfo?.name?.trim() || DEFAULT_WEB_WALLET_NAME,
    icon: options.providerInfo?.icon ?? "",
    rdns: (options.providerInfo?.rdns?.trim() || DEFAULT_WEB_WALLET_RDNS).toLowerCase(),
  });

  // Cached local state (zero popups on mount/refresh).
  let destroyed = false;
  let cachedAuthorized = false;
  let cachedWalletVersion = "";
  let cachedChainId: ChainId | null = null;
  let cachedNodeUrl = "";
  let cachedNetworkName = "";
  let cachedProfiles: DuskProfile[] = [];

  // Provider-level pending flow hints survive pre-flight switches and closed prepared popups.
  let pendingFlow: { keepOpenForFlow?: boolean; expected?: PopupExpectedContext } = {};

  // Active popup session & single in-flight RPC slot.
  let session: ActiveSession | null = null;
  let inFlight: InFlightRequest | null = null;
  let requestCounter = 0;

  // Minimal EIP-1193 EventEmitter.
  const listeners = new Map<string, Set<(...args: any[]) => void>>();

  function emit(eventName: string, payload: unknown): void {
    const handlers = listeners.get(eventName);
    if (!handlers || handlers.size === 0) return;
    for (const fn of [...handlers]) {
      try {
        fn(payload);
      } catch {
        // ignore application listener errors
      }
    }
  }

  function clearCachedSessionState(): void {
    cachedAuthorized = false;
    cachedWalletVersion = "";
    cachedChainId = null;
    cachedNodeUrl = "";
    cachedNetworkName = "";
    cachedProfiles = [];
  }

  function applyWalletState(hint: PopupWalletStateHint | undefined, fallbackProfiles?: DuskProfile[]): void {
    const prevAuthorized = cachedAuthorized;
    const prevChainId = cachedChainId;
    const prevNodeUrl = cachedNodeUrl;
    const prevProfilesJson = JSON.stringify(cachedProfiles);

    if (hint) {
      if (typeof hint.authorized === "boolean") cachedAuthorized = hint.authorized;
      if (typeof hint.walletVersion === "string") cachedWalletVersion = hint.walletVersion.trim();
      if (hint.chainId === null || (typeof hint.chainId === "string" && hint.chainId.trim())) {
        cachedChainId = hint.chainId === null ? null : hint.chainId.trim();
      }
      if (typeof hint.nodeUrl === "string") cachedNodeUrl = hint.nodeUrl.trim();
      if (typeof hint.networkName === "string") cachedNetworkName = hint.networkName.trim();
      if (hint.profiles !== undefined) {
        const normalized = normalizeProfilesFromWire(hint.profiles);
        if (normalized) cachedProfiles = normalized;
      }
    }

    if (fallbackProfiles) {
      cachedAuthorized = fallbackProfiles.length > 0;
      cachedProfiles = cloneProfiles(fallbackProfiles);
    }

    if (!cachedAuthorized) {
      clearCachedSessionState();
    }

    if (!prevAuthorized && cachedAuthorized && cachedChainId) {
      emit("connect", { chainId: cachedChainId });
    }
    if (cachedAuthorized && cachedChainId && cachedChainId !== prevChainId) {
      emit("chainChanged", cachedChainId);
    }
    if (
      cachedAuthorized &&
      cachedChainId &&
      cachedNodeUrl &&
      (cachedChainId !== prevChainId || cachedNodeUrl !== prevNodeUrl)
    ) {
      const nodePayload: DuskNodeChangedPayload = {
        chainId: cachedChainId,
        nodeUrl: cachedNodeUrl,
        networkName: cachedNetworkName,
      };
      emit("duskNodeChanged", nodePayload);
    }
    if (JSON.stringify(cachedProfiles) !== prevProfilesJson) {
      emit("profilesChanged", cloneProfiles(cachedProfiles));
    }
    if (prevAuthorized && !cachedAuthorized) {
      emit("disconnect", { code: ERROR_CODES.DISCONNECTED, message: "Disconnected from Dusk Web Wallet" });
    }
  }

  function sendToPopup(targetSession: ActiveSession, envelope: Parameters<typeof encodePopupEnvelope>[0]): void {
    if (!isPopupAlive(targetSession.popup)) {
      throw rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet popup is closed", {
        reason: "popup_closed",
      });
    }
    const raw = encodePopupEnvelope(envelope);
    targetSession.popup.postMessage(raw, walletOrigin);
  }

  function clearSessionTimers(target: ActiveSession): void {
    if (target.handshakeTimer !== null) {
      clearTimeout(target.handshakeTimer);
      target.handshakeTimer = null;
    }
    if (target.closePoller !== null) {
      clearInterval(target.closePoller);
      target.closePoller = null;
    }
    if (target.graceTimer !== null) {
      clearTimeout(target.graceTimer);
      target.graceTimer = null;
    }
  }

  function teardownSession(
    target: ActiveSession | null,
    opts: { closePopup?: boolean; notifyReason?: string; abortError?: Error } = {}
  ): void {
    if (!target) return;
    clearSessionTimers(target);

    if (opts.notifyReason && target.boot && isPopupAlive(target.popup)) {
      try {
        sendToPopup(target, {
          protocol: POPUP_PROTOCOL_ID,
          v: POPUP_PROTOCOL_VERSION,
          type: "CLOSE",
          boot: target.boot,
          sessionId: target.sessionId,
          reason: opts.notifyReason,
        });
      } catch {
        // best-effort teardown signal
      }
    }

    if (opts.closePopup && isPopupAlive(target.popup)) {
      try {
        target.popup.close();
      } catch {
        // ignore close errors
      }
    }

    if (!target.ready) {
      target.rejectReady(
        opts.abortError ??
          rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet popup closed before ready", {
            reason: "coop_or_popup_closed",
          })
      );
    }

    if (session === target) {
      session = null;
    }
  }

  function settleInFlightError(err: Error): void {
    if (!inFlight) return;
    const req = inFlight;
    inFlight = null;
    if (req.timer !== null) clearTimeout(req.timer);
    req.cancelBlockedWait?.();
    req.reject(err);
  }

  function makeOutcomeUnknownError(
    message?: string,
    req?: Pick<InFlightRequest, "requestId" | "method"> | null
  ): DuskWalletOutcomeUnknownError {
    const meta = req ? { requestId: req.requestId, method: req.method } : undefined;
    return new DuskWalletOutcomeUnknownError(
      message ??
        "Lost connection to Dusk Web Wallet after requesting your transaction. If you approved it, it may have gone through — check your wallet activity before trying again.",
      meta ? { data: meta } : undefined
    );
  }

  function armRequestTimer(req: InFlightRequest, active: ActiveSession): void {
    if (req.timer !== null) clearTimeout(req.timer);
    req.timer = setTimeout(() => {
      if (inFlight !== req) return;
      const isUncertain = req.dispatched && POPUP_UNCERTAIN_ON_CLOSE_METHODS.has(req.method);
      const err = isUncertain
        ? makeOutcomeUnknownError(
            "Timed out waiting for Dusk Web Wallet after requesting your transaction. If you approved it, it may have gone through — check your wallet activity before trying again.",
            req
          )
        : rpcError(ERROR_CODES.DISCONNECTED, `Dusk Web Wallet ${req.method} timed out`, {
            reason: "request_timeout",
          });
      if (POPUP_TERMINAL_METHODS.has(req.method)) pendingFlow = {};
      teardownSession(active, { closePopup: true, notifyReason: "request_timeout", abortError: err });
      settleInFlightError(err);
    }, requestTimeoutMs);
  }

  function handleUnexpectedPopupLoss(
    target: ActiveSession,
    reason: "popup_closed" | "popup_reloaded" | "wallet_closed"
  ): void {
    const activeReq = inFlight && inFlight.session === target ? inFlight : null;
    const isUncertainSend =
      activeReq !== null && activeReq.dispatched && POPUP_UNCERTAIN_ON_CLOSE_METHODS.has(activeReq.method);

    let err: Error;
    if (isUncertainSend) {
      err = makeOutcomeUnknownError(undefined, activeReq);
    } else if (!target.ready && reason === "popup_closed") {
      // On real browsers, COOP: same-origin severs the popup handle so popup.closed flips to true
      // before READY arrives (indistinguishable from an instant manual close before load).
      const method = activeReq?.method ?? "unknown";
      try {
        options.onCoopMismatch?.({ walletOrigin, method, reason: "coop_or_popup_closed" });
      } catch {
        // ignore diagnostic callback errors
      }
      err = rpcError(
        ERROR_CODES.DISCONNECTED,
        "Could not reach the Dusk Web Wallet window before handshake (window closed or blocked by Cross-Origin-Opener-Policy; dApp must serve same-origin-allow-popups)",
        { reason: "coop_or_popup_closed" }
      );
    } else if (activeReq !== null && reason === "popup_closed" && activeReq.dispatched) {
      err = rpcError(ERROR_CODES.USER_REJECTED, "User closed the Dusk Web Wallet popup", {
        reason: "popup_closed",
      });
    } else if (activeReq !== null && reason === "wallet_closed" && activeReq.dispatched) {
      err = rpcError(ERROR_CODES.USER_REJECTED, "Dusk Web Wallet ended the popup session", {
        reason: "wallet_closed",
      });
    } else {
      err = rpcError(
        ERROR_CODES.DISCONNECTED,
        reason === "popup_reloaded"
          ? "Dusk Web Wallet popup reloaded unexpectedly"
          : reason === "wallet_closed"
            ? "Dusk Web Wallet ended the popup session"
            : "Dusk Web Wallet popup closed",
        { reason }
      );
    }

    if (activeReq && POPUP_TERMINAL_METHODS.has(activeReq.method)) {
      pendingFlow = {};
    }
    teardownSession(target, {
      closePopup: reason === "popup_reloaded" || reason === "wallet_closed",
      ...(reason === "wallet_closed" ? { notifyReason: "session_closed" } : {}),
      abortError: err,
    });
    if (activeReq && inFlight === activeReq) {
      settleInFlightError(err);
    }
  }

  function createSessionFromPopup(popup: Window, methodHint = "unknown"): ActiveSession {
    let resolveReady!: (boot: string) => void;
    let rejectReady!: (err: Error) => void;
    const readyPromise = new Promise<string>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Prevent unhandled rejections if the popup closes before any request awaits readyPromise.
    void readyPromise.catch(() => {});

    const next: ActiveSession = {
      popup,
      sessionId: randomHex16(),
      boot: null,
      ready: false,
      readyPromise,
      resolveReady,
      rejectReady,
      handshakeTimer: null,
      closePoller: null,
      graceTimer: null,
    };

    next.handshakeTimer = setTimeout(() => {
      if (next.ready) return;
      const method = inFlight?.method ?? methodHint;
      try {
        options.onCoopMismatch?.({ walletOrigin, method, reason: "coop_or_handshake_timeout" });
      } catch {
        // ignore diagnostic callback errors
      }
      const err = rpcError(
        ERROR_CODES.DISCONNECTED,
        "Dusk Web Wallet popup handshake timed out (verify Cross-Origin-Opener-Policy: same-origin-allow-popups)",
        { reason: "coop_or_handshake_timeout" }
      );
      teardownSession(next, { closePopup: true, abortError: err });
      if (inFlight && inFlight.session === next) {
        settleInFlightError(err);
      }
    }, handshakeTimeoutMs);

    next.closePoller = setInterval(() => {
      if (!isPopupAlive(next.popup)) {
        handleUnexpectedPopupLoss(next, "popup_closed");
      }
    }, CLOSE_POLL_MS);

    session = next;
    return next;
  }

  function onMessage(event: MessageEvent): void {
    if (destroyed || !session) return;
    // Strict channel & origin verification: reject wrong origin, wrong window handle, or any MessagePort.
    if (event.origin !== walletOrigin) return;
    if (event.source !== session.popup) return;
    if (Array.isArray(event.ports) && event.ports.length > 0) return;

    const parsed = parsePopupEnvelope(event.data);
    if (!parsed.ok) return;
    const msg = parsed.msg;

    if (msg.type === "READY") {
      if (!session.ready) {
        session.boot = msg.boot;
        session.ready = true;
        if (session.handshakeTimer !== null) {
          clearTimeout(session.handshakeTimer);
          session.handshakeTimer = null;
        }
        session.resolveReady(msg.boot);
        return;
      }
      // A second READY with a new boot means the popup reloaded/navigated mid-session: fail closed!
      if (msg.boot !== session.boot) {
        handleUnexpectedPopupLoss(session, "popup_reloaded");
      }
      return;
    }

    if (!session.ready || !session.boot || msg.boot !== session.boot || msg.sessionId !== session.sessionId) {
      return;
    }

    if (msg.type === "PING") {
      if (!inFlight || inFlight.session !== session || msg.requestId !== inFlight.requestId) return;
      try {
        sendToPopup(session, {
          protocol: POPUP_PROTOCOL_ID,
          v: POPUP_PROTOCOL_VERSION,
          type: "PONG",
          boot: session.boot,
          sessionId: session.sessionId,
          requestId: msg.requestId,
          nonce: msg.nonce,
        });
        // User approved and wallet is now signing/broadcasting; refresh deadline so
        // slow proving/network I/O is not prematurely terminated mid-submission.
        if (POPUP_UNCERTAIN_ON_CLOSE_METHODS.has(inFlight.method)) {
          armRequestTimer(inFlight, session);
        }
      } catch {
        // If popup closed mid-pong, closePoller settles cleanly.
      }
      return;
    }

    if (msg.type === "CLOSE") {
      handleUnexpectedPopupLoss(session, "wallet_closed");
      return;
    }

    if (msg.type === "RES") {
      if (!inFlight || inFlight.session !== session || msg.requestId !== inFlight.requestId) return;
      const req = inFlight;
      const currentSession = session;
      const res: PopupResMessage = msg;

      if (req.timer !== null) clearTimeout(req.timer);

      const isTerminal = POPUP_TERMINAL_METHODS.has(req.method);
      const explicitKeepOpen = pendingFlow.keepOpenForFlow;
      const keepAlive =
        !isTerminal && (explicitKeepOpen === true || (explicitKeepOpen !== false && flowGraceMs > 0));

      if (isTerminal) {
        pendingFlow = {};
      }

      // Retire session BEFORE clearing inFlight and BEFORE running synchronous state listeners
      // so a listener that triggers the next RPC never attaches to a dying popup session.
      if (!keepAlive) {
        teardownSession(currentSession, { closePopup: true, notifyReason: "completed" });
      } else if (explicitKeepOpen !== true && flowGraceMs > 0) {
        if (currentSession.graceTimer !== null) clearTimeout(currentSession.graceTimer);
        currentSession.graceTimer = setTimeout(() => {
          if (session === currentSession && !inFlight) {
            teardownSession(currentSession, { closePopup: true, notifyReason: "completed" });
          }
        }, flowGraceMs);
      }

      inFlight = null;

      if (res.ok) {
        const plainResult = toPlainJson(res.result);
        const plainState = res.state ? (toPlainJson(res.state) as PopupWalletStateHint) : undefined;
        if (req.method === "dusk_requestProfiles") {
          const profiles = normalizeProfilesFromWire(plainResult);
          applyWalletState(plainState, profiles ?? undefined);
        } else if (req.method === "dusk_disconnect") {
          if (plainResult) {
            applyWalletState({ ...plainState, authorized: false, profiles: [] });
          } else if (plainState) {
            applyWalletState(plainState);
          }
        } else if (plainState) {
          applyWalletState(plainState);
        }
        req.resolve(plainResult);
      } else {
        const plainState = res.state ? (toPlainJson(res.state) as PopupWalletStateHint) : undefined;
        if (plainState) {
          applyWalletState(plainState);
        }
        const plainData = res.error.data !== undefined ? toPlainJson(res.error.data) : undefined;
        req.reject(rpcError(res.error.code, res.error.message, plainData));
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

    if (prepOpts.keepOpenForFlow !== undefined) {
      pendingFlow.keepOpenForFlow = prepOpts.keepOpenForFlow;
    }
    if (prepOpts.expected) {
      pendingFlow.expected = { ...prepOpts.expected };
    }

    if (session && isPopupAlive(session.popup)) {
      if (session.graceTimer !== null) {
        clearTimeout(session.graceTimer);
        session.graceTimer = null;
      }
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
    createSessionFromPopup(popup, "prepareFromGesture");
    return true;
  }

  function buildCapabilities(): DuskProviderCapabilities {
    const base = {
      provider: "dusk-web-popup",
      ...(cachedAuthorized
        ? {
            ...(cachedWalletVersion ? { walletVersion: cachedWalletVersion } : {}),
            ...(cachedChainId ? { chainId: cachedChainId } : {}),
            ...(cachedNodeUrl ? { nodeUrl: cachedNodeUrl } : {}),
            ...(cachedNetworkName ? { networkName: cachedNetworkName } : {}),
          }
        : {}),
      methods: [...POPUP_LOCAL_READ_METHODS, ...POPUP_INTERACTIVE_METHODS],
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
    };
    return base as DuskProviderCapabilities;
  }

  function resolveExpectedForMethod(method: string): PopupExpectedContext | undefined {
    if (!POPUP_PINNABLE_METHODS.has(method)) return undefined;
    if (pendingFlow.expected) {
      const pinned = { ...pendingFlow.expected };
      delete pendingFlow.expected;
      return pinned;
    }
    // Automatically pin known signer + chain on dusk_sendTransaction when caller didn't supply explicit expected.
    if (method === "dusk_sendTransaction" && cachedAuthorized) {
      const auto: PopupExpectedContext = {};
      if (cachedChainId) auto.chainId = cachedChainId;
      if (cachedProfiles[0]?.account) auto.account = cachedProfiles[0].account;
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
    let timer: ReturnType<typeof setTimeout> | null = null;
    const controller = new AbortController();
    let cancelResolve!: (win: Window | null) => void;

    const cancelPromise = new Promise<Window | null>((resolve) => {
      cancelResolve = resolve;
    });
    pending.cancelBlockedWait = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      controller.abort();
      cancelResolve(null);
    };

    const hookPromise = Promise.resolve().then(() =>
      options.onPopupBlocked!({
        connectUrl,
        method,
        open: () => {
          if (controller.signal.aborted || settled || destroyed || inFlight !== pending) {
            return null;
          }
          attemptedOpen = true;
          return openPopupSync();
        },
        signal: controller.signal,
      })
    );

    // Ensure a late-resolving hook never leaks an orphan popup or causes an unhandled rejection.
    void hookPromise.then(
      (lateWin) => {
        if ((settled || destroyed || inFlight !== pending) && isPopupAlive(lateWin)) {
          try {
            lateWin.close();
          } catch {
            // ignore
          }
        }
      },
      () => {}
    );

    const timeoutPromise = new Promise<Window | null>((resolve) => {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        timedOut = true;
        controller.abort();
        resolve(null);
      }, popupBlockedTimeoutMs);
    });

    try {
      const candidate = await Promise.race([hookPromise, cancelPromise, timeoutPromise]);
      settled = true;
      if (timer !== null) clearTimeout(timer);
      delete pending.cancelBlockedWait;
      if (destroyed || inFlight !== pending) {
        if (isPopupAlive(candidate)) {
          try {
            candidate.close();
          } catch {
            // ignore
          }
        }
        return { popup: null, cancelledByUser: false };
      }
      if (isPopupAlive(candidate)) {
        return { popup: candidate, cancelledByUser: false };
      }
      // If the recovery UI resolved null before timeout without retrying `ctx.open()`,
      // the user dismissed/cancelled the prompt rather than hitting a second browser block.
      return { popup: null, cancelledByUser: !timedOut && !attemptedOpen };
    } catch (err) {
      settled = true;
      if (timer !== null) clearTimeout(timer);
      controller.abort();
      delete pending.cancelBlockedWait;
      throw err;
    }
  }

  async function request<T = unknown>(args: DuskRpcRequest): Promise<T> {
    if (destroyed) {
      throw rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet provider has been destroyed");
    }
    if (!args || typeof args.method !== "string" || !args.method.trim()) {
      throw rpcError(ERROR_CODES.INVALID_PARAMS, "RPC request must include a method string");
    }

    const method = args.method.trim();

    // 1. Local non-interactive reads: NEVER open a popup on mount/refresh.
    if (method === "dusk_getCapabilities") {
      return buildCapabilities() as T;
    }
    if (method === "dusk_chainId") {
      return (cachedAuthorized ? cachedChainId : null) as T;
    }
    if (method === "dusk_profiles") {
      return (cachedAuthorized ? cloneProfiles(cachedProfiles) : []) as T;
    }

    // 2. Intentionally unsupported chain-read methods (use node directly).
    if (POPUP_UNSUPPORTED_METHODS.has(method)) {
      throw rpcError(
        ERROR_CODES.UNSUPPORTED,
        `${method} is not supported over the web-wallet popup transport; query the Dusk node directly`
      );
    }

    // 3. Hard allowlist: never forward unknown or internal methods.
    if (!POPUP_INTERACTIVE_METHODS.has(method)) {
      throw rpcError(ERROR_CODES.METHOD_NOT_FOUND, `Method not supported: ${method}`);
    }

    // 4. Synchronous pre-validation BEFORE opening any popup or touching active session.
    let normalizedParams: unknown;
    try {
      normalizedParams = normalizeInteractiveParams(method, args.params);
    } catch (err) {
      if (POPUP_TERMINAL_METHODS.has(method)) pendingFlow = {};
      throw err;
    }

    // 5. Enforce single in-flight request BEFORE any shortcut, await, or popup mutation.
    if (inFlight) {
      throw rpcError(ERROR_CODES.REQUEST_PENDING, "Another Dusk Web Wallet request is already pending");
    }

    // Reserve in-flight slot synchronously.
    const requestId = `req-${++requestCounter}-${randomHex16().slice(0, 8)}`;
    let resolveReq!: (value: unknown) => void;
    let rejectReq!: (err: Error) => void;
    const reqPromise = new Promise<T>((resolve, reject) => {
      resolveReq = resolve as (value: unknown) => void;
      rejectReq = reject;
    });
    // Observe rejection so cancellation during an awaited hook never emits unhandledRejection.
    void reqPromise.catch(() => {});

    const pending: InFlightRequest = {
      requestId,
      method,
      dispatched: false,
      session: null,
      resolve: resolveReq,
      reject: rejectReq,
      timer: null,
    };
    inFlight = pending;

    try {
      let active = session && isPopupAlive(session.popup) ? session : null;
      if (active && active.graceTimer !== null) {
        clearTimeout(active.graceTimer);
        active.graceTimer = null;
      }

      if (!active) {
        teardownSession(session, { closePopup: false });
        let popup = openPopupSync();
        let cancelledByUser = false;
        if (!popup && options.onPopupBlocked) {
          const recovered = await waitForBlockedRecovery(pending, method);
          popup = recovered.popup;
          cancelledByUser = recovered.cancelledByUser;
        }
        if (destroyed || inFlight !== pending) {
          return await reqPromise;
        }
        if (!popup) {
          if (cancelledByUser) {
            throw rpcError(
              ERROR_CODES.USER_REJECTED,
              "User cancelled opening the Dusk Web Wallet popup",
              { reason: "popup_blocked_cancelled" }
            );
          }
          throw rpcError(
            ERROR_CODES.DISCONNECTED,
            "Dusk Web Wallet popup was blocked by the browser",
            { reason: "popup_blocked" }
          );
        }
        active = createSessionFromPopup(popup, method);
      }

      pending.session = active;

      const boot = await active.readyPromise;
      if (destroyed || inFlight !== pending) {
        return await reqPromise;
      }

      const expected = resolveExpectedForMethod(method);
      const reqEnvelope: PopupReqMessage = {
        protocol: POPUP_PROTOCOL_ID,
        v: POPUP_PROTOCOL_VERSION,
        type: "REQ",
        boot,
        sessionId: active.sessionId,
        requestId,
        method,
        ...(normalizedParams !== undefined ? { params: normalizedParams } : {}),
        ...(expected ? { expected } : {}),
      };

      // Validate/encode before marking dispatched so invalid local payloads never corrupt state.
      const encoded = encodePopupEnvelope(reqEnvelope);

      armRequestTimer(pending, active);

      if (!isPopupAlive(active.popup)) {
        throw rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet popup closed before dispatch", {
          reason: "popup_closed",
        });
      }
      pending.dispatched = true;
      active.popup.postMessage(encoded, walletOrigin);

      return await reqPromise;
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (inFlight === pending) {
        if (POPUP_TERMINAL_METHODS.has(method)) pendingFlow = {};
        if (pending.session && pendingFlow.keepOpenForFlow !== true) {
          teardownSession(pending.session, { closePopup: true, notifyReason: "dapp_closed", abortError: error });
        }
        settleInFlightError(error);
      }
      return await reqPromise;
    }
  }

  function on(eventName: string, handler: (...args: any[]) => void): void {
    if (destroyed) return;
    let set = listeners.get(eventName);
    if (!set) {
      set = new Set();
      listeners.set(eventName, set);
    }
    set.add(handler);
  }

  function removeListener(eventName: string, handler: (...args: any[]) => void): void {
    listeners.get(eventName)?.delete(handler);
  }

  function once(eventName: string, handler: (...args: any[]) => void): void {
    const wrapped = (...args: any[]) => {
      removeListener(eventName, wrapped);
      handler(...args);
    };
    on(eventName, wrapped);
  }

  function removeAllListeners(eventName?: string): void {
    if (eventName === undefined) {
      listeners.clear();
    } else {
      listeners.delete(eventName);
    }
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    pendingFlow = {};
    win.removeEventListener("message", onMessage);
    const isUncertainSend =
      inFlight !== null && inFlight.dispatched && POPUP_UNCERTAIN_ON_CLOSE_METHODS.has(inFlight.method);
    const err = isUncertainSend
      ? makeOutcomeUnknownError(
          "Dusk Web Wallet provider was destroyed after requesting your transaction. If you approved it, it may have gone through — check your wallet activity before trying again.",
          inFlight
        )
      : rpcError(ERROR_CODES.DISCONNECTED, "Dusk Web Wallet provider has been destroyed", {
          reason: "provider_destroyed",
        });
    teardownSession(session, { closePopup: true, notifyReason: "dapp_closed", abortError: err });
    settleInFlightError(err);
    listeners.clear();
  }

  const provider: DuskWebPopupProvider = {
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
    isConnected() {
      return !destroyed;
    },
    get chainId() {
      return cachedAuthorized ? cachedChainId : null;
    },
    get profiles() {
      return cachedAuthorized ? cloneProfiles(cachedProfiles) : [];
    },
    get isAuthorized() {
      return cachedAuthorized;
    },
    get isBusy() {
      return Boolean(inFlight || (session && isPopupAlive(session.popup)));
    },
    prepareFromGesture,
    destroy,
  };

  return provider;
}

/**
 * Create a {@link DuskProviderDetail} wrapping a {@link DuskWebPopupProvider},
 * ready to pass to `createDuskWallet({ fallbackProvider })` or `announceDuskProvider()`.
 */
export function createWebPopupProviderDetail(options: WebPopupProviderOptions): DuskProviderDetail {
  const provider = createWebPopupProvider(options);
  return {
    info: { ...provider.info },
    provider,
  };
}
