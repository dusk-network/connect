/**
 * Rust `ConvertibleContract` WASM data-driver bindings and self-evicting cache.
 */

import { bytesToHex } from "./values.js";

/** Contract data-driver interface used to encode and decode RKYV contract calls. */
export type DuskDataDriver = {
  init?: () => number | void;
  encodeInputFn: (fnName: string, json: string) => Uint8Array;
  decodeInputFn: (fnName: string, rkyvBytes: Uint8Array) => unknown;
  decodeOutputFn: (fnName: string, rkyvBytes: Uint8Array) => unknown;
  decodeEvent: (eventName: string, rkyvBytes: Uint8Array) => unknown;
  getSchema: () => unknown;
  getVersion: () => string;
};

export type DuskDriverOptions = {
  fetch?: typeof fetch;
  init?: RequestInit;
  /** Trusted SHA-256 digest of the WASM bytes as 64 hex digits. */
  sha256?: string;
};

/** Self-evicting cache for fetched WASM data-drivers (failed fetches are never pinned). */
export type DuskDriverCache = Readonly<{
  get(url: string, opts?: DuskDriverOptions): Promise<DuskDataDriver>;
  clear(): void;
}>;

type DriverCall = (
  namePtr: number, nameLen: number,
  dataPtr: number, dataLen: number,
  outPtr: number, outSize: number
) => number;

type WasmExports = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  alloc: (len: number) => number;
  dealloc: (ptr: number, len: number) => void;
  get_last_error: (outPtr: number, outSize: number) => number;
  encode_input_fn: DriverCall;
  decode_input_fn: DriverCall;
  decode_output_fn: DriverCall;
  decode_event: DriverCall;
  get_schema: (outPtr: number, outSize: number) => number;
  get_version: (outPtr: number, outSize: number) => number;
  init?: () => number;
};

const OUT_START = 64 * 1024;
const OUT_MAX = 2 * 1024 * 1024;

function looksLikeBufferTooSmall(err: string): boolean {
  const s = err.toLowerCase();
  return (
    (s.includes("buffer") && s.includes("small")) ||
    s.includes("insufficient") ||
    s.includes("out_size")
  );
}

/**
 * Serialize JS input values to JSON for Rust `ConvertibleContract` drivers.
 * `bigint` values serialize as exact bare JSON integers (no `JsonText` workaround needed).
 */
export function encodeDriverJson(value: unknown): string {
  const seen = new Set<object>();
  const serialize = (v: unknown): string => {
    if (v === undefined || v === null) return "null";
    if (typeof v === "bigint") return v.toString();
    if (typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new TypeError("Non-finite number in contract input");
      return String(v);
    }
    if (typeof v === "object") {
      const obj = v as object;
      if (seen.has(obj)) throw new TypeError("Circular reference in contract input");
      seen.add(obj);
      try {
        if (Array.isArray(v)) {
          return `[${v.map((item) => serialize(item)).join(",")}]`;
        }
        const entries: string[] = [];
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          if (val === undefined) continue;
          entries.push(`${JSON.stringify(k)}:${serialize(val)}`);
        }
        return `{${entries.join(",")}}`;
      } finally {
        seen.delete(obj);
      }
    }
    throw new TypeError(`Unsupported contract argument type: ${typeof v}`);
  };
  return serialize(value);
}

function digestPin(pin: unknown): string | undefined {
  if (pin === undefined) return;
  if (typeof pin !== "string" || !/^[a-f0-9]{64}$/i.test(pin)) {
    throw new TypeError("sha256 must be 64 hex digits");
  }
  return pin.toLowerCase();
}

/** Instantiate a data-driver, optionally verifying a private copy before executing any WASM. */
export async function loadWasmDataDriver(
  bytes: Uint8Array | ArrayBuffer,
  { sha256 }: Pick<DuskDriverOptions, "sha256"> = {}
): Promise<DuskDataDriver> {
  return instantiateDriver(bytes, digestPin(sha256));
}

async function instantiateDriver(bytes: Uint8Array | ArrayBuffer, pin?: string): Promise<DuskDataDriver> {
  let wasmBytes = ArrayBuffer.isView(bytes)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  if (pin) {
    const copy = new Uint8Array(wasmBytes);
    const digest = await crypto.subtle.digest("SHA-256", copy);
    if (bytesToHex(new Uint8Array(digest)) !== pin) throw new Error("Data-driver SHA-256 mismatch");
    wasmBytes = copy;
  }
  const instantiated = (await WebAssembly.instantiate(
    wasmBytes,
    { env: {} } as WebAssembly.Imports
  )) as unknown as WebAssembly.WebAssemblyInstantiatedSource | WebAssembly.Instance;
  const instance: WebAssembly.Instance =
    "instance" in instantiated ? instantiated.instance : instantiated;
  const exports = instance.exports as unknown as WasmExports;

  if (!exports?.memory || typeof exports.alloc !== "function" || typeof exports.dealloc !== "function") {
    throw new Error("Invalid data-driver WASM: missing required exports (memory/alloc/dealloc)");
  }

  const { memory } = exports;
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const safeDealloc = (ptr: number, len: number) => {
    try {
      exports.dealloc(ptr, len);
    } catch {
      // ignore
    }
  };

  const withAllocBytes = <T>(data: Uint8Array, fn: (ptr: number, len: number) => T): T => {
    const ptr = exports.alloc(data.length);
    new Uint8Array(memory.buffer, ptr, data.length).set(data);
    try {
      return fn(ptr, data.length);
    } finally {
      safeDealloc(ptr, data.length);
    }
  };

  const readOut = (ptr: number, outSize: number): Uint8Array => {
    const n = new DataView(memory.buffer, ptr, 4).getUint32(0, true);
    if (n > outSize - 4) throw new Error(`Invalid output size: ${n}`);
    return new Uint8Array(memory.buffer, ptr + 4, n).slice();
  };

  const getLastError = (): string => {
    for (let bufSize = 4096; bufSize <= OUT_START; bufSize *= 2) {
      const outPtr = exports.alloc(bufSize);
      try {
        exports.get_last_error(outPtr, bufSize);
        return dec.decode(readOut(outPtr, bufSize));
      } catch (e: unknown) {
        if (!(e instanceof Error && e.message.includes("Invalid output size"))) return "";
      } finally {
        safeDealloc(outPtr, bufSize);
      }
    }
    return "";
  };

  const callOut = (ffi: (outPtr: number, outSize: number) => number): Uint8Array => {
    for (let bufSize = OUT_START; ; bufSize *= 2) {
      const outPtr = exports.alloc(bufSize);
      try {
        const code = ffi(outPtr, bufSize);
        if (code === 0) return readOut(outPtr, bufSize);
        const err = getLastError();
        if (bufSize < OUT_MAX && looksLikeBufferTooSmall(err)) continue;
        throw new Error(`FFI call failed (${code}): ${err || "unknown error"}`);
      } finally {
        safeDealloc(outPtr, bufSize);
      }
    }
  };

  const call = (ffi: DriverCall, name: string, input: Uint8Array) =>
    withAllocBytes(enc.encode(String(name)), (namePtr, nameLen) =>
      withAllocBytes(input, (ptr, len) =>
        callOut((out, size) => ffi(namePtr, nameLen, ptr, len, out, size))
      )
    );
  const decode = (ffi: DriverCall) => (name: string, bytes: Uint8Array) =>
    JSON.parse(dec.decode(call(ffi, name, bytes)));

  return {
    encodeInputFn: (name, json) => call(exports.encode_input_fn, name, enc.encode(String(json))),
    decodeInputFn: decode(exports.decode_input_fn),
    decodeOutputFn: decode(exports.decode_output_fn),
    decodeEvent: decode(exports.decode_event),
    getSchema: () => JSON.parse(dec.decode(callOut((outPtr, outSize) => exports.get_schema(outPtr, outSize)))),
    getVersion: () => dec.decode(callOut((outPtr, outSize) => exports.get_version(outPtr, outSize))),
    init: () => exports.init?.(),
  };
}

/** Fetch, instantiate, and initialize a WASM data-driver from a URL. */
export async function fetchWasmDataDriver(
  url: string,
  opts: DuskDriverOptions = {}
): Promise<DuskDataDriver> {
  return fetchDriver(url, opts, digestPin(opts.sha256));
}

async function fetchDriver(url: string, opts: DuskDriverOptions, pin?: string): Promise<DuskDataDriver> {
  const f = opts.fetch ?? fetch;
  const res = await f(url, opts.init);
  if (!res.ok) throw new Error(`Failed to fetch data-driver wasm (${res.status} ${res.statusText})`);
  const driver = await instantiateDriver(await res.arrayBuffer(), pin);
  try {
    driver.init?.();
  } catch {
    // ignore optional init errors
  }
  return driver;
}

/** Create a URL and digest keyed WASM data-driver cache that evicts rejected loads so retries succeed cleanly. */
export function createDriverCache(): DuskDriverCache {
  const cache = new Map<string, Promise<DuskDataDriver>>();
  return Object.freeze({
    get(url, opts = {}) {
      let sha256;
      try {
        sha256 = digestPin(opts.sha256);
      } catch (err) {
        return Promise.reject(err);
      }
      const href = String(url);
      const key = JSON.stringify([href, sha256]);
      const existing = cache.get(key);
      if (existing) return existing;
      const pending = fetchDriver(href, opts, sha256).catch((err) => {
        if (cache.get(key) === pending) cache.delete(key);
        throw err;
      });
      cache.set(key, pending);
      return pending;
    },
    clear() {
      cache.clear();
    },
  });
}
