/**
 * Canonical cross-origin `window.postMessage` popup wire protocol (`dusk.connect.popup` v1).
 *
 * Pure UTF-8 JSON strings (<= 256 KiB, no `MessagePort`), null-prototype sanitization
 * rejecting prototype-pollution keys and container-size bombs, strict per-type field
 * allowlists, interactive method allowlist, and HTTPS-only origin/URL policy.
 */

import type { ChainId, DuskProfile, ExpectedContext } from "../types.js";

export const POPUP_PROTOCOL_ID = "dusk.connect.popup" as const;
export const POPUP_PROTOCOL_VERSION = 1 as const;
export const POPUP_MAX_ENVELOPE_BYTES = 256 * 1024;
export const POPUP_MAX_JSON_DEPTH = 16;
export const POPUP_MAX_OBJECT_KEYS = 256;
export const POPUP_MAX_ARRAY_LENGTH = 1024;

/** Shared dApp payload limits matching `dusk-network/wallet`'s canonical `DAPP_LIMITS`. */
export const POPUP_LIMITS: Readonly<{
  maxFnArgsBytes: number;
  maxFnNameChars: number;
  maxMemoBytes: number;
}> = Object.freeze({
  maxFnArgsBytes: 64 * 1024,
  maxFnNameChars: 64,
  maxMemoBytes: 512,
});

/** Built-in Dusk chain IDs permitted by the web wallet's strict `connect-src` CSP. */
export const POPUP_KNOWN_CHAIN_IDS: ReadonlySet<string> = new Set([
  "dusk:0",
  "dusk:1",
  "dusk:2",
  "dusk:3",
]);

/** Interactive RPC methods allowed across the cross-origin popup channel. */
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

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const LOCAL_HTTP_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const HEX_16_RE = /^[0-9a-f]{32}$/;
const CLOSE_REASON_RE = /^[a-z_]{1,32}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const textEncoder = new TextEncoder();

export type PopupMessageType = "READY" | "REQ" | "RES" | "PING" | "PONG" | "CLOSE";

export type PopupExpectedContext = ExpectedContext;

export type PopupWalletStateHint = {
  authorized?: boolean;
  walletVersion?: string;
  chainId?: ChainId | null;
  nodeUrl?: string;
  networkName?: string;
  profiles?: readonly DuskProfile[];
};

export type PopupWireError = {
  code: number;
  message: string;
  data?: unknown;
};

type PopupBase = {
  protocol: typeof POPUP_PROTOCOL_ID;
  v: typeof POPUP_PROTOCOL_VERSION;
  boot: string;
};

type PopupSessionBase = PopupBase & { sessionId: string };
type PopupRequestBase = PopupSessionBase & { requestId: string };

export type PopupReadyMessage = PopupBase & { type: "READY" };
export type PopupReqMessage = PopupRequestBase & {
  type: "REQ";
  method: string;
  params?: unknown;
  expected?: PopupExpectedContext;
};
export type PopupResMessage =
  | (PopupRequestBase & { type: "RES"; ok: true; result: unknown; state?: PopupWalletStateHint })
  | (PopupRequestBase & { type: "RES"; ok: false; error: PopupWireError; state?: PopupWalletStateHint });
export type PopupPingMessage = PopupRequestBase & { type: "PING"; nonce: string };
export type PopupPongMessage = PopupRequestBase & { type: "PONG"; nonce: string };
export type PopupCloseMessage = PopupSessionBase & { type: "CLOSE"; reason?: string };

export type PopupEnvelope =
  | PopupReadyMessage
  | PopupReqMessage
  | PopupResMessage
  | PopupPingMessage
  | PopupPongMessage
  | PopupCloseMessage;

/** Stable parser categories. Method errors follow envelope and request ID validation. */
export type PopupParseFailure = "invalid_envelope" | "invalid_method_type" | "unsupported_method";

export type ParsePopupEnvelopeResult =
  | { ok: true; msg: PopupEnvelope }
  | { ok: false; reasonCode: PopupParseFailure; reason: string };

export type PopupOriginPolicyOptions = {
  selfOrigin?: string;
  /** Permit `http://localhost`, `http://127.0.0.1`, and `http://[::1]` for local dev only. Default: false. */
  allowLocalHttp?: boolean;
};

const BASE_KEYS = ["protocol", "v", "type", "boot"] as const;
const ALLOWED_TOP_LEVEL_KEYS = new Map<PopupMessageType, ReadonlySet<string>>([
  ["READY", new Set(BASE_KEYS)],
  ["REQ", new Set([...BASE_KEYS, "sessionId", "requestId", "method", "params", "expected"])],
  ["RES", new Set([...BASE_KEYS, "sessionId", "requestId", "ok", "result", "error", "state"])],
  ["PING", new Set([...BASE_KEYS, "sessionId", "requestId", "nonce"])],
  ["PONG", new Set([...BASE_KEYS, "sessionId", "requestId", "nonce"])],
  ["CLOSE", new Set([...BASE_KEYS, "sessionId", "reason"])],
]);

/** Generate a cryptographically random 128-bit lowercase hex token (32 chars). */
export function randomHex16(): string {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") {
    throw new Error("Web Crypto getRandomValues is required for popup session tokens");
  }
  const bytes = cryptoObj.getRandomValues(new Uint8Array(16));
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, "0");
  return out;
}

/** Return exact UTF-8 byte length of `text`. */
export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

/** Validate an exact cross-origin popup origin string (HTTPS only, optional loopback HTTP dev opt-in). */
export function isAllowedPopupOrigin(
  origin: unknown,
  opts: PopupOriginPolicyOptions = {}
): origin is string {
  if (typeof origin !== "string" || !origin || origin === "null") return false;
  if (opts.selfOrigin && origin === opts.selfOrigin) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.origin !== origin || parsed.username || parsed.password) return false;
  if (parsed.protocol === "https:") return true;
  return (
    parsed.protocol === "http:" &&
    opts.allowLocalHttp === true &&
    LOCAL_HTTP_HOSTS.has(parsed.hostname)
  );
}

/** Wallet-side check for the opener's MessageEvent.origin. Also check event.source against window.opener. */
export function isAllowedOpenerOrigin(origin: unknown, selfOrigin: string, allowLocalHttp = false): origin is string {
  return isAllowedPopupOrigin(selfOrigin, { allowLocalHttp }) &&
    isAllowedPopupOrigin(origin, { selfOrigin, allowLocalHttp });
}

/** Validate and normalize the standalone web wallet's isolated connect document URL (e.g. `/connect.html`). */
export function resolveWalletConnectUrl(
  connectUrl: string,
  opts: PopupOriginPolicyOptions = {}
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
  if (parsed.username || parsed.password) throw new TypeError("connectUrl must not contain credentials");
  if (parsed.search || parsed.hash) {
    throw new TypeError("connectUrl must not include query parameters or fragments");
  }
  if (!parsed.pathname || parsed.pathname === "/") {
    throw new TypeError("connectUrl must point to an isolated connect document path (e.g. /connect.html)");
  }
  if (!isAllowedPopupOrigin(parsed.origin, opts)) {
    throw new TypeError(`Disallowed web wallet origin: ${parsed.origin}`);
  }
  return { connectUrl: parsed.href, walletOrigin: parsed.origin };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeJsonValue(value: unknown, depth: number): unknown {
  if (depth > POPUP_MAX_JSON_DEPTH) throw new Error("Envelope exceeds maximum nesting depth");
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite number in envelope");
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > POPUP_MAX_ARRAY_LENGTH) throw new Error("Envelope array exceeds maximum length");
    return value.map((item) => sanitizeJsonValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>);
    if (keys.length > POPUP_MAX_OBJECT_KEYS) throw new Error("Envelope object exceeds maximum key count");
    const clean = Object.create(null) as Record<string, unknown>;
    for (const key of keys) {
      if (FORBIDDEN_KEYS.has(key)) throw new Error(`Forbidden key in envelope: ${key}`);
      clean[key] = sanitizeJsonValue((value as Record<string, unknown>)[key], depth + 1);
    }
    return clean;
  }
  throw new Error("Unsupported value type in envelope");
}

/** Rebuild a sanitized null-prototype JSON value into plain objects/arrays for dApp callers. */
export function toPlainJson(value: unknown, depth = 0): unknown {
  if (depth > POPUP_MAX_JSON_DEPTH) throw new Error("Value exceeds maximum nesting depth");
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => toPlainJson(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (!FORBIDDEN_KEYS.has(key)) out[key] = toPlainJson((value as Record<string, unknown>)[key], depth + 1);
  }
  return out;
}

/** Serialize and validate a popup wire envelope as a bounded UTF-8 JSON string. */
export function encodePopupEnvelope(msg: PopupEnvelope): string {
  const json = JSON.stringify(msg);
  if (typeof json !== "string") throw new Error("Envelope could not be serialized to JSON");
  const checked = parsePopupEnvelope(json);
  if (!checked.ok) throw new Error(`Invalid popup envelope: ${checked.reason}`);
  return json;
}

function fail(reason: string, reasonCode: PopupParseFailure = "invalid_envelope"): ParsePopupEnvelopeResult {
  return { ok: false, reasonCode, reason };
}

/** Parse and strictly validate an incoming `postMessage` JSON string payload. */
export function parsePopupEnvelope(raw: unknown): ParsePopupEnvelopeResult {
  if (typeof raw !== "string") return fail("Envelope payload must be a JSON string");
  if (raw.length > POPUP_MAX_ENVELOPE_BYTES || utf8ByteLength(raw) > POPUP_MAX_ENVELOPE_BYTES) {
    return fail("Envelope exceeds UTF-8 byte length limit");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail("Envelope is not valid JSON");
  }
  if (!isPlainRecord(parsed)) return fail("Envelope must be a JSON object");

  let clean: Record<string, unknown>;
  try {
    clean = sanitizeJsonValue(parsed, 0) as Record<string, unknown>;
  } catch (err) {
    return fail(err instanceof Error ? err.message : "Envelope sanitization failed");
  }

  if (clean.protocol !== POPUP_PROTOCOL_ID || clean.v !== POPUP_PROTOCOL_VERSION) {
    return fail("Protocol or version mismatch");
  }
  if (typeof clean.type !== "string") return fail("Missing envelope type");
  const allowedKeys = ALLOWED_TOP_LEVEL_KEYS.get(clean.type as PopupMessageType);
  if (!allowedKeys) return fail(`Unknown envelope type: ${clean.type}`);
  for (const key of Object.keys(clean)) {
    if (!allowedKeys.has(key)) return fail(`Unexpected field "${key}" for ${clean.type}`);
  }
  if (typeof clean.boot !== "string" || !HEX_16_RE.test(clean.boot)) return fail("Invalid boot token");
  if (clean.type === "READY") return { ok: true, msg: clean as unknown as PopupReadyMessage };
  if (typeof clean.sessionId !== "string" || !HEX_16_RE.test(clean.sessionId)) {
    return fail("Invalid sessionId");
  }

  if (clean.type === "CLOSE") {
    if (
      clean.reason !== undefined &&
      (typeof clean.reason !== "string" || !CLOSE_REASON_RE.test(clean.reason))
    ) {
      return fail("Invalid CLOSE.reason token");
    }
    return { ok: true, msg: clean as unknown as PopupCloseMessage };
  }

  if (typeof clean.requestId !== "string" || !REQUEST_ID_RE.test(clean.requestId)) {
    return fail("Invalid requestId");
  }

  if (clean.type === "PING" || clean.type === "PONG") {
    if (typeof clean.nonce !== "string" || !HEX_16_RE.test(clean.nonce)) {
      return fail(`Invalid ${clean.type}.nonce`);
    }
    return { ok: true, msg: clean as unknown as PopupPingMessage | PopupPongMessage };
  }

  if (clean.type === "REQ") {
    if (typeof clean.method !== "string") {
      return fail(`Disallowed or unknown REQ.method: ${typeof clean.method}`, "invalid_method_type");
    }
    if (!POPUP_INTERACTIVE_METHODS.has(clean.method)) {
      return fail(`Disallowed or unknown REQ.method: ${clean.method}`, "unsupported_method");
    }
    if (clean.expected !== undefined) {
      if (!isPlainRecord(clean.expected)) return fail("Invalid REQ.expected");
      for (const key of Object.keys(clean.expected)) {
        if (key !== "chainId" && key !== "account") {
          return fail(`Unexpected REQ.expected field "${key}"`);
        }
        const val = clean.expected[key];
        if (val !== undefined && typeof val !== "string") {
          return fail(`Invalid REQ.expected.${key}`);
        }
      }
    }
    return { ok: true, msg: clean as unknown as PopupReqMessage };
  }

  // RES
  if (typeof clean.ok !== "boolean") return fail("Missing RES.ok boolean");
  if (clean.state !== undefined && !isPlainRecord(clean.state)) return fail("Invalid RES.state");
  if (clean.ok) {
    if (!Object.prototype.hasOwnProperty.call(clean, "result")) {
      return fail("Successful RES must include result");
    }
    if (clean.error !== undefined) return fail("Successful RES must not include error");
  } else {
    if (clean.result !== undefined) return fail("Failed RES must not include result");
    if (
      !isPlainRecord(clean.error) ||
      typeof clean.error.code !== "number" ||
      !Number.isInteger(clean.error.code) ||
      typeof clean.error.message !== "string"
    ) {
      return fail("Invalid RES.error object");
    }
  }
  return { ok: true, msg: clean as unknown as PopupResMessage };
}
