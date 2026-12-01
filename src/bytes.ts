/**
 * Byte encoding helpers.
 *
 * The SDK mostly needs:
 * - hex <-> Uint8Array
 * - a tiny `toBytes()` helper for node calls
 */

/** Return true when a value is a valid even-length hex string. */
export function isHexString(s: unknown): s is string {
  return typeof s === "string" && /^[0-9a-fA-F]+$/.test(s) && s.length % 2 === 0;
}

/** Decode a hex string, with or without `0x`, into bytes. */
export function hexToBytes(hex: string): Uint8Array {
  let s = String(hex || "").trim();
  if (s.startsWith("0x") || s.startsWith("0X")) s = s.slice(2);
  if (s === "") return new Uint8Array();
  if (!isHexString(s)) throw new Error("Invalid hex");
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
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

/** Encode bytes as a lowercase hex string without `0x`. */
export function bytesToHex(bytes: ArrayBuffer | Uint8Array | number[]): string {
  const b =
    bytes instanceof Uint8Array
      ? bytes
      : Array.isArray(bytes)
        ? arrayToUint8Array(bytes)
        : new Uint8Array(bytes);
  let s = "";
  for (let i = 0; i < b.length; i++) {
    const v = b[i] ?? 0;
    s += v.toString(16).padStart(2, "0");
  }
  return s;
}

/**
 * Best-effort conversion of supported encodings to bytes.
 *
 * Supported:
 * - Uint8Array
 * - ArrayBuffer
 * - number[] (integers 0..255)
 * - hex string (0x.. or raw)
 */
export function toBytes(value: unknown): Uint8Array {
  if (value == null) return new Uint8Array();
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return arrayToUint8Array(value);

  if (typeof value === "string") {
    const s = value.trim();
    if (s.startsWith("0x") || isHexString(s)) {
      return hexToBytes(s);
    }
  }

  throw new Error("Unsupported byte encoding (use hex string, Uint8Array, ArrayBuffer, or number[])");
}
