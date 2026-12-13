import { DuskError, ERROR_CODES } from "./errors.js";
import type {
  AccountId,
  ByteLike,
  ChainId,
  ContractId,
  DuskNetwork,
  DuskProfile,
  ExpectedContext,
  LuxString,
  SendTransactionParams,
  TxHash,
} from "./types.js";

/** Number of Lux decimal places in one DUSK. */
export const LUX_DECIMALS = 9;

/** Number of Lux units in one DUSK (`10^9`). */
export const LUX_SCALE: bigint = 10n ** 9n;

const MAX_U64 = 18_446_744_073_709_551_615n;
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const PUBLIC_KEY_BYTES = 96;
const MAX_ACCOUNT_CHARS = 132;
// Canonical .dusk spelling: root + up to 3 subname labels, 1..63 lowercase ASCII letters/digits/inner hyphens.
const DUSK_NAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,4}dusk$/;

/** Strip a leading `0x`/`0X` prefix if present. */
export function strip0x(hex: string): string {
  return String(hex ?? "").replace(/^0x/i, "");
}

/** Return true when `value` is an even-length hexadecimal string (without `0x`). */
export function isHexString(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0;
}

function arrayToUint8Array(values: readonly unknown[]): Uint8Array {
  const out = new Uint8Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const n = values[i];
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 255) {
      throw new RangeError("Byte array values must be integers between 0 and 255");
    }
    out[i] = n;
  }
  return out;
}

/** Decode a hex string (with or without `0x`) into bytes. */
export function hexToBytes(hex: string): Uint8Array {
  const s = strip0x(String(hex ?? "").trim());
  if (s === "") return new Uint8Array();
  if (!isHexString(s)) throw new Error("Invalid hex string");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Encode bytes into a lowercase hex string without `0x`. */
export function bytesToHex(bytes: ArrayBuffer | Uint8Array | readonly number[]): string {
  const b =
    bytes instanceof Uint8Array
      ? bytes
      : Array.isArray(bytes)
        ? arrayToUint8Array(bytes)
        : new Uint8Array(bytes as ArrayBuffer);
  let out = "";
  for (let i = 0; i < b.length; i++) {
    out += (b[i] ?? 0).toString(16).padStart(2, "0");
  }
  return out;
}

/** Convert a hex string, `Uint8Array`, `ArrayBuffer`, or `number[]` into a `Uint8Array`. */
export function toBytes(value: unknown): Uint8Array {
  if (value == null) return new Uint8Array();
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return arrayToUint8Array(value);
  if (typeof value === "string") {
    const s = value.trim();
    if (s === "") return new Uint8Array();
    if (/^0x/i.test(s) || isHexString(s)) return hexToBytes(s);
  }
  throw new Error("Unsupported byte encoding (use hex string, Uint8Array, ArrayBuffer, or number[])");
}

/** Normalize a 32-byte contract ID to canonical `0x` + 64 lowercase hex characters. */
export function normalizeContractId(value: ByteLike): ContractId {
  if (typeof value === "string") {
    const clean = strip0x(value.trim()).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(clean)) {
      throw new TypeError("Contract ID must be 32 bytes (64 hex characters with optional 0x prefix)");
    }
    return `0x${clean}`;
  }
  const bytes = toBytes(value);
  if (bytes.length !== 32) {
    throw new TypeError(`Contract ID must be exactly 32 bytes (got ${bytes.length})`);
  }
  return `0x${bytesToHex(bytes)}`;
}

/** Normalize a 32-byte transaction hash to 64 lowercase hex characters (no `0x`). */
export function normalizeTxHash(hash: string): TxHash {
  const clean = strip0x(String(hash ?? "").trim()).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new TypeError("Transaction hash must be 64 hex characters (optional 0x prefix)");
  }
  return clean;
}

/** Normalize a CAIP-2 Dusk chain ID (`dusk:<digits>`), or return `null` if invalid. */
export function normalizeChainId(value: unknown): ChainId | null {
  if (typeof value !== "string") return null;
  const s = value.trim();
  const idx = s.indexOf(":");
  if (idx <= 0) return null;
  const ns = s.slice(0, idx).toLowerCase();
  const ref = s.slice(idx + 1);
  if (ns !== "dusk" || !/^\d+$/.test(ref)) return null;
  return `${ns}:${ref}`;
}

/** Accept HTTPS, or loopback HTTP (`localhost`, `127.*`, `[::1]`), without credentials, query, or fragment. */
export function normalizeNodeUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    const loopback =
      url.hostname === "localhost" ||
      url.hostname === "[::1]" ||
      /^127(?:\.\d+){3}$/.test(url.hostname);
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username ||
      url.password ||
      url.href.includes("?") ||
      url.href.includes("#")
    ) {
      return null;
    }
    return url.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** Return canonical lowercase `.dusk` name, or `null` for anything else. */
export function normalizeDuskName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return DUSK_NAME_RE.test(name) ? name : null;
}

function decodeBase58(value: string): Uint8Array {
  if (typeof value !== "string" || !value || value.length > MAX_ACCOUNT_CHARS) {
    throw new Error("Invalid Base58 account");
  }
  let number = 0n;
  for (const ch of value) {
    const digit = BASE58.indexOf(ch);
    if (digit < 0) throw new Error("Invalid Base58 account");
    number = number * 58n + BigInt(digit);
  }
  let hex = number.toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const bytes = number === 0n ? [] : hexToBytes(hex);
  const leadingZeros = value.match(/^1*/)?.[0].length ?? 0;
  return Uint8Array.from([...new Uint8Array(leadingZeros), ...bytes]);
}

function encodeBase58(bytes: Uint8Array): string {
  let number = 0n;
  for (const byte of bytes) number = number * 256n + BigInt(byte);
  let encoded = "";
  while (number > 0n) {
    encoded = BASE58.charAt(Number(number % 58n)) + encoded;
    number /= 58n;
  }
  let leadingZeros = 0;
  while (bytes[leadingZeros] === 0) leadingZeros++;
  return "1".repeat(leadingZeros) + encoded;
}

/** Convert a Base58 Moonlight account into its `0x`-prefixed 96-byte public key hex. */
export function accountToHex(account: AccountId): string {
  const bytes = decodeBase58(account);
  if (bytes.length !== PUBLIC_KEY_BYTES) {
    throw new Error("A Moonlight account must encode 96 bytes");
  }
  return `0x${bytesToHex(bytes)}`;
}

/** Convert a 96-byte Moonlight public key hex string into its canonical Base58 account. */
export function hexToAccount(publicKey: string): AccountId {
  if (typeof publicKey !== "string") throw new Error("Invalid public-key hex");
  const bytes = hexToBytes(publicKey);
  if (bytes.length !== PUBLIC_KEY_BYTES) {
    throw new Error("A Moonlight public key must be 96 bytes");
  }
  return encodeBase58(bytes);
}

/** Parse a decimal DUSK amount string into an atomic Lux string (`1 DUSK = 1e9 Lux`). */
export function parseDuskToLux(duskStr: string): LuxString {
  const s = String(duskStr ?? "").trim();
  if (!/^\d+(?:\.\d+)?$/.test(s)) {
    throw new Error("Invalid amount. Use a non-negative decimal like 1 or 0.123");
  }
  const [whole = "0", frac = ""] = s.split(".");
  if (frac.length > LUX_DECIMALS) {
    throw new Error(`Amount exceeds ${LUX_DECIMALS} decimal places`);
  }
  const value = BigInt(whole) * LUX_SCALE + BigInt(frac.padEnd(LUX_DECIMALS, "0"));
  if (value > MAX_U64) throw new RangeError("Amount exceeds u64 maximum");
  return value.toString();
}

/** Format an atomic Lux amount into a human-readable DUSK decimal string. */
export function formatLuxToDusk(luxValue: LuxString | bigint | number): string {
  const lux = BigInt(luxValue);
  if (lux < 0n) throw new RangeError("Lux amount must be non-negative");
  if (lux === 0n) return "0";
  const whole = lux / LUX_SCALE;
  const frac = lux % LUX_SCALE;
  if (frac === 0n) return whole.toString();
  const fracStr = frac.toString().padStart(LUX_DECIMALS, "0").replace(/0+$/, "");
  return `${whole.toString()}.${fracStr}`;
}

/** Format an atomic Lux amount clamped to `maxDecimals` without rounding non-zero values down to `"0"`. */
export function formatLuxShort(luxValue: LuxString | bigint | number, maxDecimals = 6): string {
  const full = formatLuxToDusk(luxValue);
  if (!full.includes(".")) return full;
  const [whole = "0", frac = ""] = full.split(".");
  const clampedFrac = frac.slice(0, Math.max(0, maxDecimals)).replace(/0+$/, "");
  const clamped = clampedFrac ? `${whole}.${clampedFrac}` : whole;
  return BigInt(luxValue) !== 0n && clamped === "0" ? full : clamped;
}

/** Validate and parse an unsigned 64-bit integer string/bigint/safe-number into a canonical Lux string. */
export function normalizeU64String(raw: unknown, label = "value"): LuxString {
  let text: string;
  if (typeof raw === "bigint") {
    text = raw.toString();
  } else if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
    text = String(raw);
  } else if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    text = raw.trim();
  } else {
    throw new DuskError("invalid_params", `${label} must be an unsigned 64-bit integer`, {
      code: ERROR_CODES.INVALID_PARAMS,
    });
  }
  const n = BigInt(text);
  if (n < 0n || n > MAX_U64) {
    throw new DuskError("invalid_params", `${label} is out of u64 range`, {
      code: ERROR_CODES.INVALID_PARAMS,
    });
  }
  return n.toString();
}

/** Normalize a wire profile object, validating canonical `.dusk` names and freezing the result. */
export function normalizeProfile(raw: unknown, index = 0): DuskProfile | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const account = typeof rec.account === "string" ? rec.account.trim() : "";
  if (!account) return null;
  const profileId =
    typeof rec.profileId === "string" && rec.profileId.trim()
      ? rec.profileId.trim()
      : `profile:${index}`;
  const shieldedAddress =
    typeof rec.shieldedAddress === "string" && rec.shieldedAddress.trim()
      ? rec.shieldedAddress.trim()
      : undefined;
  const name = normalizeDuskName(rec.name) ?? undefined;
  return Object.freeze({
    profileId,
    account,
    ...(shieldedAddress ? { shieldedAddress } : {}),
    ...(name ? { name } : {}),
  });
}

/** Normalize a wire profile list into frozen {@link DuskProfile} entries. */
export function normalizeProfiles(raw: unknown): readonly DuskProfile[] {
  if (!Array.isArray(raw)) return Object.freeze([]);
  const out: DuskProfile[] = [];
  for (let i = 0; i < raw.length; i++) {
    const profile = normalizeProfile(raw[i], i);
    if (profile) out.push(profile);
  }
  return Object.freeze(out);
}

/** Build a frozen {@link DuskNetwork} from untrusted chain/node fields, or `null` when chainId is absent. */
export function normalizeNetwork(input: {
  chainId?: unknown;
  nodeUrl?: unknown;
  networkName?: unknown;
} | null | undefined): DuskNetwork | null {
  if (!input) return null;
  const chainId = normalizeChainId(input.chainId);
  if (!chainId) return null;
  const nodeUrl = normalizeNodeUrl(input.nodeUrl) ?? undefined;
  const networkName =
    typeof input.networkName === "string" && input.networkName.trim()
      ? input.networkName.trim()
      : undefined;
  return Object.freeze({
    chainId,
    ...(nodeUrl ? { nodeUrl } : {}),
    ...(networkName ? { networkName } : {}),
  });
}

/** Normalize and validate an optional {@link ExpectedContext}. */
export function normalizeExpectedContext(raw: ExpectedContext | undefined): ExpectedContext | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DuskError("invalid_params", "expected must be an object with optional chainId and account", {
      code: ERROR_CODES.INVALID_PARAMS,
    });
  }
  const out: { chainId?: ChainId; account?: AccountId } = {};
  if (raw.chainId !== undefined) {
    const cid = normalizeChainId(raw.chainId);
    if (!cid) {
      throw new DuskError("invalid_params", `Invalid expected.chainId: ${String(raw.chainId)}`, {
        code: ERROR_CODES.INVALID_PARAMS,
      });
    }
    out.chainId = cid;
  }
  if (raw.account !== undefined) {
    const acct = typeof raw.account === "string" ? raw.account.trim() : "";
    if (!acct) {
      throw new DuskError("invalid_params", "expected.account must be a non-empty string", {
        code: ERROR_CODES.INVALID_PARAMS,
      });
    }
    out.account = acct;
  }
  return out.chainId || out.account ? Object.freeze(out) : undefined;
}

/** Normalize a transaction request into wire-ready JSON params (stripping `expected`). */
export function normalizeTransactionParams(params: SendTransactionParams): Record<string, unknown> {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new DuskError("invalid_params", "Transaction params must be an object", {
      code: ERROR_CODES.INVALID_PARAMS,
    });
  }
  if (params.kind !== "transfer" && params.kind !== "contract_call") {
    throw new DuskError("invalid_params", 'Transaction kind must be "transfer" or "contract_call"', {
      code: ERROR_CODES.INVALID_PARAMS,
    });
  }
  if (params.privacy !== "public" && params.privacy !== "shielded") {
    throw new DuskError("invalid_params", 'Transaction privacy must be "public" or "shielded"', {
      code: ERROR_CODES.INVALID_PARAMS,
    });
  }

  const out: Record<string, unknown> = {
    kind: params.kind,
    privacy: params.privacy,
  };

  if (params.gas !== undefined) {
    const gas: Record<string, string> = {};
    if (params.gas.limit !== undefined) gas.limit = normalizeU64String(params.gas.limit, "gas.limit");
    if (params.gas.price !== undefined) gas.price = normalizeU64String(params.gas.price, "gas.price");
    if (Object.keys(gas).length > 0) out.gas = gas;
  }

  if (params.kind === "transfer") {
    if (params.memo !== undefined) out.memo = String(params.memo);
    const to = typeof params.to === "string" ? params.to.trim() : "";
    if (!to) {
      throw new DuskError("invalid_params", "Transfer requires a recipient address (`to`)", {
        code: ERROR_CODES.INVALID_PARAMS,
      });
    }
    out.to = to;
    out.amount = normalizeU64String(params.amount, "amount");
    return out;
  }

  const rawMemo = (params as Record<string, unknown>).memo;
  if (rawMemo !== undefined && rawMemo !== null && String(rawMemo) !== "") {
    throw new DuskError("invalid_params", "memo is not allowed for contract_call", {
      code: ERROR_CODES.INVALID_PARAMS,
    });
  }

  try {
    out.contractId = normalizeContractId(params.contractId);
  } catch (err) {
    throw new DuskError("invalid_params", err instanceof Error ? err.message : "Invalid contractId", {
      code: ERROR_CODES.INVALID_PARAMS,
      cause: err,
    });
  }
  const fnName = typeof params.fnName === "string" ? params.fnName.trim() : "";
  if (!fnName) {
    throw new DuskError("invalid_params", "contract_call requires a non-empty fnName", {
      code: ERROR_CODES.INVALID_PARAMS,
    });
  }
  out.fnName = fnName;
  if (params.fnArgs !== undefined) {
    try {
      out.fnArgs = `0x${bytesToHex(toBytes(params.fnArgs))}`;
    } catch (err) {
      throw new DuskError("invalid_params", err instanceof Error ? err.message : "Invalid fnArgs", {
        code: ERROR_CODES.INVALID_PARAMS,
        cause: err,
      });
    }
  }
  if (params.amount !== undefined) out.amount = normalizeU64String(params.amount, "amount");
  if (params.deposit !== undefined) out.deposit = normalizeU64String(params.deposit, "deposit");
  if (params.display !== undefined) out.display = params.display;
  return out;
}
