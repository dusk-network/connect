/**
 * Canonical cross-origin `window.postMessage` popup wire protocol (`dusk.connect.popup` v1).
 *
 * Security invariants enforced by this codec:
 * - Pure UTF-8 JSON strings only (<= 256 KiB): no structured-clone objects, no `MessagePort`.
 * - Null-prototype (`Object.create(null)`) recursive sanitization rejecting `__proto__`,
 *   `constructor`, `prototype`, excessive depth, oversized objects/arrays, and unknown keys.
 * - Strict `Map`-based message-type dispatch immune to inherited `Object.prototype` keys.
 * - Method allowlist enforced inside `parsePopupEnvelope` so both SDK and wallet responder
 *   fail closed on internal (`DUSK_UI_*`, `DUSK_PENDING_*`) or unknown methods.
 * - Strict origin & URL policy: HTTPS only by default (loopback HTTP requires dev opt-in),
 *   rejects `blob:` / custom schemes, credentials, queries, fragments, and root `/` paths.
 */

import type { ChainId, DuskProfile } from "../types.js";

/** Wire protocol identifier carried on every popup `postMessage` envelope. */
export const POPUP_PROTOCOL_ID = "dusk.connect.popup" as const;

/** Wire protocol major version. */
export const POPUP_PROTOCOL_VERSION = 1 as const;

/** Maximum UTF-8 byte size for any serialized envelope (256 KiB). */
export const POPUP_MAX_ENVELOPE_BYTES = 256 * 1024;

/** Maximum nested container depth accepted inside parsed JSON payloads. */
export const POPUP_MAX_JSON_DEPTH = 16;

/** Maximum enumerable keys per JSON object. */
export const POPUP_MAX_OBJECT_KEYS = 256;

/** Maximum elements per JSON array. */
export const POPUP_MAX_ARRAY_LENGTH = 1024;

/** Shared dApp payload limits matching `dusk-network/wallet`'s canonical `DAPP_LIMITS`. */
export const POPUP_LIMITS = Object.freeze({
  maxFnArgsBytes: 64 * 1024,
  maxFnNameChars: 64,
  maxMemoBytes: 512,
});

/** Known built-in Dusk chain IDs permitted by the web wallet's strict `connect-src` CSP. */
export const POPUP_KNOWN_CHAIN_IDS: ReadonlySet<string> = new Set([
  "dusk:0",
  "dusk:1",
  "dusk:2",
  "dusk:3",
]);

/** Interactive RPC methods routed across the cross-origin popup channel. */
export const POPUP_INTERACTIVE_METHODS: ReadonlySet<string> = new Set([
  "dusk_requestProfiles",
  "dusk_switchNetwork",
  "dusk_sendTransaction",
  "dusk_signMessage",
  "dusk_signTypedData",
  "dusk_signAuth",
  "dusk_requestShieldedAddress",
  "dusk_watchAsset",
  "dusk_openPaymentLink",
  "dusk_disconnect",
]);

/** Read methods answered locally by the SDK provider without opening a popup. */
export const POPUP_LOCAL_READ_METHODS: ReadonlySet<string> = new Set([
  "dusk_getCapabilities",
  "dusk_chainId",
  "dusk_profiles",
]);

/** Chain-read RPCs intentionally unsupported over the popup transport (dApps query the node directly). */
export const POPUP_UNSUPPORTED_METHODS: ReadonlySet<string> = new Set([
  "dusk_getPublicBalance",
  "dusk_estimateGas",
]);

/** Terminal actions after which the popup session is immediately torn down. */
export const POPUP_TERMINAL_METHODS: ReadonlySet<string> = new Set([
  "dusk_sendTransaction",
  "dusk_signMessage",
  "dusk_signTypedData",
  "dusk_signAuth",
  "dusk_disconnect",
]);

/** Signing/sending actions eligible for `expected` account/chain pinning. */
export const POPUP_PINNABLE_METHODS: ReadonlySet<string> = new Set([
  "dusk_sendTransaction",
  "dusk_signMessage",
  "dusk_signTypedData",
  "dusk_signAuth",
]);

/** Methods whose on-chain submission outcome is unknown if the popup dies after dispatch. */
export const POPUP_UNCERTAIN_ON_CLOSE_METHODS: ReadonlySet<string> = new Set([
  "dusk_sendTransaction",
]);

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LOCAL_HTTP_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const HEX_16_RE = /^[0-9a-f]{32}$/;
const CLOSE_REASON_RE = /^[a-z_]{1,32}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

const textEncoder = new TextEncoder();

/** All wire envelope message types in `dusk.connect.popup` v1. */
export type PopupMessageType = "READY" | "REQ" | "RES" | "PING" | "PONG" | "CLOSE";

/** Optional expected wallet context pinned by the dApp for a signing/sending request. */
export type PopupExpectedContext = {
  chainId?: ChainId;
  account?: string;
};

/** Optional wallet state snapshot echoed in a `RES` message. */
export type PopupWalletStateHint = {
  authorized?: boolean;
  walletVersion?: string;
  chainId?: ChainId | null;
  nodeUrl?: string;
  networkName?: string;
  profiles?: DuskProfile[];
};

/** Wire-level RPC error shape carried in failed `RES` messages. */
export type PopupWireError = {
  code: number;
  message: string;
  data?: unknown;
};

/** Wallet -> Opener readiness announcement (the only message ever posted with `"*"`). */
export type PopupReadyMessage = {
  protocol: typeof POPUP_PROTOCOL_ID;
  v: typeof POPUP_PROTOCOL_VERSION;
  type: "READY";
  boot: string;
};

/** Opener -> Wallet interactive RPC request. */
export type PopupReqMessage = {
  protocol: typeof POPUP_PROTOCOL_ID;
  v: typeof POPUP_PROTOCOL_VERSION;
  type: "REQ";
  boot: string;
  sessionId: string;
  requestId: string;
  method: string;
  params?: unknown;
  expected?: PopupExpectedContext;
};

/** Wallet -> Opener RPC response. */
export type PopupResMessage =
  | {
      protocol: typeof POPUP_PROTOCOL_ID;
      v: typeof POPUP_PROTOCOL_VERSION;
      type: "RES";
      boot: string;
      sessionId: string;
      requestId: string;
      ok: true;
      result: unknown;
      state?: PopupWalletStateHint;
    }
  | {
      protocol: typeof POPUP_PROTOCOL_ID;
      v: typeof POPUP_PROTOCOL_VERSION;
      type: "RES";
      boot: string;
      sessionId: string;
      requestId: string;
      ok: false;
      error: PopupWireError;
      state?: PopupWalletStateHint;
    };

/** Wallet -> Opener pre-execution liveness challenge. */
export type PopupPingMessage = {
  protocol: typeof POPUP_PROTOCOL_ID;
  v: typeof POPUP_PROTOCOL_VERSION;
  type: "PING";
  boot: string;
  sessionId: string;
  requestId: string;
  nonce: string;
};

/** Opener -> Wallet liveness acknowledgement. */
export type PopupPongMessage = {
  protocol: typeof POPUP_PROTOCOL_ID;
  v: typeof POPUP_PROTOCOL_VERSION;
  type: "PONG";
  boot: string;
  sessionId: string;
  requestId: string;
  nonce: string;
};

/** Session teardown signal (reason must be a short fixed snake_case code, never prose). */
export type PopupCloseMessage = {
  protocol: typeof POPUP_PROTOCOL_ID;
  v: typeof POPUP_PROTOCOL_VERSION;
  type: "CLOSE";
  boot: string;
  sessionId: string;
  reason?: string;
};

/** Union of all valid `dusk.connect.popup` v1 wire envelopes. */
export type PopupEnvelope =
  | PopupReadyMessage
  | PopupReqMessage
  | PopupResMessage
  | PopupPingMessage
  | PopupPongMessage
  | PopupCloseMessage;

/** Result returned by {@link parsePopupEnvelope}. */
export type ParsePopupEnvelopeResult =
  | { ok: true; msg: PopupEnvelope }
  | { ok: false; reason: string };

const ALLOWED_TOP_LEVEL_KEYS = new Map<PopupMessageType, ReadonlySet<string>>([
  ["READY", new Set(["protocol", "v", "type", "boot"])],
  ["REQ", new Set(["protocol", "v", "type", "boot", "sessionId", "requestId", "method", "params", "expected"])],
  ["RES", new Set(["protocol", "v", "type", "boot", "sessionId", "requestId", "ok", "result", "error", "state"])],
  ["PING", new Set(["protocol", "v", "type", "boot", "sessionId", "requestId", "nonce"])],
  ["PONG", new Set(["protocol", "v", "type", "boot", "sessionId", "requestId", "nonce"])],
  ["CLOSE", new Set(["protocol", "v", "type", "boot", "sessionId", "reason"])],
]);

/** Generate a cryptographically random 128-bit lowercase hex token (32 chars). */
export function randomHex16(): string {
  const bytes = new Uint8Array(16);
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") {
    throw new Error("Web Crypto getRandomValues is required for popup session tokens");
  }
  cryptoObj.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

/** Return exact UTF-8 byte length of `text`. */
export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

/** Options controlling origin validation in {@link isAllowedPopupOrigin}. */
export type PopupOriginPolicyOptions = {
  /** Optional origin to reject (e.g., disallow same-origin self-messaging). */
  selfOrigin?: string;
  /** Permit `http://localhost`, `http://127.0.0.1`, and `http://[::1]` for local dev only. Default: false. */
  allowLocalHttp?: boolean;
};

/**
 * Validate an exact origin string for cross-origin popup messaging.
 * Rejects opaque `"null"` origins, paths, queries, userinfo, non-HTTPS origins
 * (unless `allowLocalHttp: true` on loopback), and optional `selfOrigin`.
 */
export function isAllowedPopupOrigin(origin: unknown, opts: PopupOriginPolicyOptions = {}): origin is string {
  if (typeof origin !== "string" || !origin || origin === "null") return false;
  if (opts.selfOrigin && origin === opts.selfOrigin) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.origin !== origin) return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:" && opts.allowLocalHttp === true && LOCAL_HTTP_HOSTS.has(parsed.hostname)) {
    return true;
  }
  return false;
}

/**
 * Parse and validate the standalone web wallet's isolated connect-page URL.
 * Rejects non-HTTP(S) schemes (including `blob:`), credentials, query strings,
 * fragments, root `/` paths (the main wallet document uses `COOP: same-origin`),
 * and disallowed origins.
 */
export function resolveWalletConnectUrl(
  connectUrl: string,
  opts: { allowLocalHttp?: boolean; selfOrigin?: string } = {}
): { connectUrl: string; walletOrigin: string } {
  if (typeof connectUrl !== "string" || !connectUrl.trim()) {
    throw new TypeError("connectUrl must be a non-empty URL string");
  }
  let parsed: URL;
  try {
    parsed = new URL(connectUrl);
  } catch {
    throw new TypeError(`Invalid connectUrl: ${connectUrl}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new TypeError(`Disallowed connectUrl scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new TypeError("connectUrl must not contain credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new TypeError("connectUrl must not include query parameters or fragments");
  }
  if (!parsed.pathname || parsed.pathname === "/") {
    throw new TypeError("connectUrl must point to an isolated connect document path (e.g. /connect.html)");
  }
  const policyOpts: PopupOriginPolicyOptions = {};
  if (opts.allowLocalHttp !== undefined) policyOpts.allowLocalHttp = opts.allowLocalHttp;
  if (opts.selfOrigin !== undefined) policyOpts.selfOrigin = opts.selfOrigin;
  if (!isAllowedPopupOrigin(parsed.origin, policyOpts)) {
    throw new TypeError(`Disallowed web wallet origin: ${parsed.origin}`);
  }
  return {
    connectUrl: parsed.href,
    walletOrigin: parsed.origin,
  };
}

function sanitizeJsonValue(value: unknown, depth: number): unknown {
  if (depth > POPUP_MAX_JSON_DEPTH) {
    throw new Error("Envelope exceeds maximum nesting depth");
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite number in envelope");
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > POPUP_MAX_ARRAY_LENGTH) {
      throw new Error("Envelope array exceeds maximum length");
    }
    return value.map((item) => sanitizeJsonValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>);
    if (keys.length > POPUP_MAX_OBJECT_KEYS) {
      throw new Error("Envelope object exceeds maximum key count");
    }
    const clean = Object.create(null) as Record<string, unknown>;
    for (const key of keys) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new Error(`Forbidden key in envelope: ${key}`);
      }
      clean[key] = sanitizeJsonValue((value as Record<string, unknown>)[key], depth + 1);
    }
    return clean;
  }
  throw new Error("Unsupported value type in envelope");
}

/**
 * Rebuild a sanitized null-prototype JSON value into standard plain objects/arrays
 * before handing response data to dApp callers (matching injected extension providers).
 */
export function toPlainJson(value: unknown, depth = 0): unknown {
  if (depth > POPUP_MAX_JSON_DEPTH) {
    throw new Error("Value exceeds maximum nesting depth");
  }
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => toPlainJson(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    out[key] = toPlainJson((value as Record<string, unknown>)[key], depth + 1);
  }
  return out;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Serialize a popup wire envelope as a bounded UTF-8 JSON string.
 * Validates the encoded output with {@link parsePopupEnvelope} before returning.
 */
export function encodePopupEnvelope(msg: PopupEnvelope): string {
  const json = JSON.stringify(msg);
  if (typeof json !== "string") {
    throw new Error("Envelope could not be serialized to JSON");
  }
  const checked = parsePopupEnvelope(json);
  if (!checked.ok) {
    throw new Error(`Invalid popup envelope: ${checked.reason}`);
  }
  return json;
}

/**
 * Parse and strictly validate an incoming `postMessage` payload.
 * Rejects non-string data, oversized UTF-8 payloads, forbidden prototype keys,
 * unknown message types, disallowed RPC methods, unexpected top-level fields,
 * and malformed control fields.
 */
export function parsePopupEnvelope(raw: unknown): ParsePopupEnvelopeResult {
  if (typeof raw !== "string") {
    return { ok: false, reason: "Envelope payload must be a JSON string" };
  }
  // Fast reject before allocating a UTF-8 buffer (each UTF-16 code unit encodes to >= 1 byte).
  if (raw.length > POPUP_MAX_ENVELOPE_BYTES || utf8ByteLength(raw) > POPUP_MAX_ENVELOPE_BYTES) {
    return { ok: false, reason: "Envelope exceeds UTF-8 byte length limit" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "Envelope is not valid JSON" };
  }
  if (!isPlainRecord(parsed)) {
    return { ok: false, reason: "Envelope must be a JSON object" };
  }

  let clean: Record<string, unknown>;
  try {
    clean = sanitizeJsonValue(parsed, 0) as Record<string, unknown>;
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : "Envelope sanitization failed" };
  }

  if (clean.protocol !== POPUP_PROTOCOL_ID || clean.v !== POPUP_PROTOCOL_VERSION) {
    return { ok: false, reason: "Protocol or version mismatch" };
  }

  const msgType = clean.type;
  if (typeof msgType !== "string") {
    return { ok: false, reason: "Missing envelope type" };
  }
  const allowedKeys = ALLOWED_TOP_LEVEL_KEYS.get(msgType as PopupMessageType);
  if (!allowedKeys) {
    return { ok: false, reason: `Unknown envelope type: ${msgType}` };
  }
  for (const key of Object.keys(clean)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, reason: `Unexpected field "${key}" for ${msgType}` };
    }
  }

  if (typeof clean.boot !== "string" || !HEX_16_RE.test(clean.boot)) {
    return { ok: false, reason: "Invalid boot token" };
  }

  if (msgType === "READY") {
    return { ok: true, msg: clean as unknown as PopupReadyMessage };
  }

  if (typeof clean.sessionId !== "string" || !HEX_16_RE.test(clean.sessionId)) {
    return { ok: false, reason: "Invalid sessionId" };
  }

  if (msgType === "CLOSE") {
    if (clean.reason !== undefined) {
      if (typeof clean.reason !== "string" || !CLOSE_REASON_RE.test(clean.reason)) {
        return { ok: false, reason: "Invalid CLOSE.reason token" };
      }
    }
    return { ok: true, msg: clean as unknown as PopupCloseMessage };
  }

  if (typeof clean.requestId !== "string" || !REQUEST_ID_RE.test(clean.requestId)) {
    return { ok: false, reason: "Invalid requestId" };
  }

  if (msgType === "PING" || msgType === "PONG") {
    if (typeof clean.nonce !== "string" || !HEX_16_RE.test(clean.nonce)) {
      return { ok: false, reason: `Invalid ${msgType}.nonce` };
    }
    return { ok: true, msg: clean as unknown as PopupPingMessage | PopupPongMessage };
  }

  if (msgType === "REQ") {
    if (typeof clean.method !== "string" || !POPUP_INTERACTIVE_METHODS.has(clean.method)) {
      return { ok: false, reason: `Disallowed or unknown REQ.method: ${String(clean.method ?? "")}` };
    }
    if (clean.expected !== undefined) {
      if (!isPlainRecord(clean.expected)) {
        return { ok: false, reason: "Invalid REQ.expected" };
      }
      for (const key of Object.keys(clean.expected)) {
        if (key !== "chainId" && key !== "account") {
          return { ok: false, reason: `Unexpected REQ.expected field "${key}"` };
        }
        const val = clean.expected[key];
        if (val !== undefined && typeof val !== "string") {
          return { ok: false, reason: `Invalid REQ.expected.${key}` };
        }
      }
    }
    return { ok: true, msg: clean as unknown as PopupReqMessage };
  }

  // RES
  if (typeof clean.ok !== "boolean") {
    return { ok: false, reason: "Missing RES.ok boolean" };
  }
  if (clean.state !== undefined && !isPlainRecord(clean.state)) {
    return { ok: false, reason: "Invalid RES.state" };
  }
  if (clean.ok === true) {
    if (!Object.hasOwn(clean, "result")) {
      return { ok: false, reason: "Successful RES must include result" };
    }
    if (clean.error !== undefined) {
      return { ok: false, reason: "Successful RES must not include error" };
    }
  } else {
    if (clean.result !== undefined) {
      return { ok: false, reason: "Failed RES must not include result" };
    }
    if (
      !isPlainRecord(clean.error) ||
      typeof clean.error.code !== "number" ||
      !Number.isInteger(clean.error.code) ||
      typeof clean.error.message !== "string"
    ) {
      return { ok: false, reason: "Invalid RES.error object" };
    }
  }

  return { ok: true, msg: clean as unknown as PopupResMessage };
}
