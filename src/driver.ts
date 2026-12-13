/**
 * Rust `ConvertibleContract` WASM data-driver bindings and self-evicting cache.
 */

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

/** Self-evicting cache for fetched WASM data-drivers (failed fetches are never pinned). */
export type DuskDriverCache = Readonly<{
  get(url: string, opts?: { fetch?: typeof fetch; init?: RequestInit }): Promise<DuskDataDriver>;
  clear(): void;
}>;

type WasmExports = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  alloc: (len: number) => number;
  dealloc: (ptr: number, len: number) => void;
  get_last_error: (outPtr: number, outSize: number) => number;
  encode_input_fn: (
    fnPtr: number,
    fnLen: number,
    jsonPtr: number,
    jsonLen: number,
    outPtr: number,
    outSize: number
  ) => number;
  decode_input_fn: (
    fnPtr: number,
    fnLen: number,
    rkyvPtr: number,
    rkyvLen: number,
    outPtr: number,
    outSize: number
  ) => number;
  decode_output_fn: (
    fnPtr: number,
    fnLen: number,
    rkyvPtr: number,
    rkyvLen: number,
    outPtr: number,
    outSize: number
  ) => number;
  decode_event: (
    evPtr: number,
    evLen: number,
    rkyvPtr: number,
    rkyvLen: number,
    outPtr: number,
    outSize: number
  ) => number;
  get_schema: (outPtr: number, outSize: number) => number;
  get_version: (outPtr: number, outSize: number) => number;
  init?: () => number;
};

const OUT_START = 64 * 1024;
const OUT_MAX = 2 * 1024 * 1024;
const OUT_TRIES = 6;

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

/** Instantiate a {@link DuskDataDriver} from compiled WASM bytes. */
export async function loadWasmDataDriver(bytes: Uint8Array | ArrayBuffer): Promise<DuskDataDriver> {
  const wasmBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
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

  const withAllocStr = <T>(s: string, fn: (ptr: number, len: number) => T): T =>
    withAllocBytes(enc.encode(s), fn);

  const readOut = (ptr: number, outSize: number): Uint8Array => {
    const n = new DataView(memory.buffer, ptr, 4).getUint32(0, true);
    if (n > outSize - 4) throw new Error(`Invalid output size: ${n}`);
    return new Uint8Array(memory.buffer, ptr + 4, n).slice();
  };

  const getLastError = (): string => {
    let outSize = 4 * 1024;
    for (let i = 0; i < 6; i++) {
      const bufSize = outSize;
      const outPtr = exports.alloc(bufSize);
      try {
        exports.get_last_error(outPtr, bufSize);
        return dec.decode(readOut(outPtr, bufSize));
      } catch (e: unknown) {
        if (String((e as Error)?.message ?? "").includes("Invalid output size") && bufSize < 64 * 1024) {
          outSize = bufSize * 2;
          continue;
        }
        return "";
      } finally {
        safeDealloc(outPtr, bufSize);
      }
    }
    return "";
  };

  const callOut = (ffi: (outPtr: number, outSize: number) => number): Uint8Array => {
    let outSize = OUT_START;
    for (let attempt = 0; attempt < OUT_TRIES; attempt++) {
      const bufSize = outSize;
      const outPtr = exports.alloc(bufSize);
      try {
        const code = ffi(outPtr, bufSize);
        if (code === 0) return readOut(outPtr, bufSize);
        const err = getLastError();
        if (err && looksLikeBufferTooSmall(err) && bufSize < OUT_MAX) {
          outSize = Math.min(bufSize * 2, OUT_MAX);
          continue;
        }
        throw new Error(`FFI call failed (${code}): ${err || "unknown error"}`);
      } finally {
        safeDealloc(outPtr, bufSize);
      }
    }
    throw new Error("FFI call failed: output buffer too small (max retries reached)");
  };

  const callStrBytes = (
    ffi: (a: number, b: number, c: number, d: number, e: number, f: number) => number,
    name: string,
    rkyvBytes: Uint8Array
  ): unknown =>
    JSON.parse(
      dec.decode(
        withAllocStr(name, (namePtr, nameLen) =>
          withAllocBytes(rkyvBytes, (bPtr, bLen) =>
            callOut((outPtr, outSize) => ffi(namePtr, nameLen, bPtr, bLen, outPtr, outSize))
          )
        )
      )
    );

  return {
    encodeInputFn: (fnName, json) =>
      withAllocStr(String(fnName), (fnPtr, fnLen) =>
        withAllocStr(String(json), (jsonPtr, jsonLen) =>
          callOut((outPtr, outSize) =>
            exports.encode_input_fn(fnPtr, fnLen, jsonPtr, jsonLen, outPtr, outSize)
          )
        )
      ),
    decodeInputFn: (fnName, rkyvBytes) => callStrBytes(exports.decode_input_fn, String(fnName), rkyvBytes),
    decodeOutputFn: (fnName, rkyvBytes) => callStrBytes(exports.decode_output_fn, String(fnName), rkyvBytes),
    decodeEvent: (eventName, rkyvBytes) => callStrBytes(exports.decode_event, String(eventName), rkyvBytes),
    getSchema: () => JSON.parse(dec.decode(callOut((outPtr, outSize) => exports.get_schema(outPtr, outSize)))),
    getVersion: () => dec.decode(callOut((outPtr, outSize) => exports.get_version(outPtr, outSize))),
    init: () => exports.init?.(),
  };
}

/** Fetch, instantiate, and initialize a WASM data-driver from a URL. */
export async function fetchWasmDataDriver(
  url: string,
  opts: { fetch?: typeof fetch; init?: RequestInit } = {}
): Promise<DuskDataDriver> {
  const f = opts.fetch ?? fetch;
  const res = await f(url, opts.init);
  if (!res.ok) throw new Error(`Failed to fetch data-driver wasm (${res.status} ${res.statusText})`);
  const driver = await loadWasmDataDriver(new Uint8Array(await res.arrayBuffer()));
  try {
    driver.init?.();
  } catch {
    // ignore optional init errors
  }
  return driver;
}

/** Create a URL-keyed WASM data-driver cache that evicts rejected loads so retries succeed cleanly. */
export function createDriverCache(): DuskDriverCache {
  const cache = new Map<string, Promise<DuskDataDriver>>();
  return Object.freeze({
    get(url, opts) {
      const key = String(url);
      const existing = cache.get(key);
      if (existing) return existing;
      const pending = fetchWasmDataDriver(key, opts).catch((err) => {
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
