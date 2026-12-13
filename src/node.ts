import type {
  AccountId,
  ByteLike,
  GasPriceStats,
  PublicBalanceResult,
  TxExecutedEvent,
  TxReceipt,
  WaitForTxOptions,
} from "./types.js";
import {
  accountToHex,
  normalizeContractId,
  normalizeNodeUrl,
  normalizeTxHash,
  normalizeU64String,
  strip0x,
  toBytes,
} from "./values.js";

/** Options for low-level read-only contract calls through Rusk HTTP. */
export type ContractCallOptions = {
  /** Force (`true`) or disable (`false`) feeder mode; omit to auto-fallback on `"missing feed"`. */
  feeder?: boolean;
  signal?: AbortSignal;
};

/** Options for querying account status or gas prices from Rusk HTTP. */
export type NodeQueryOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
};

/** Immutable Rusk HTTP & RUES node client. */
export type DuskNodeClient = Readonly<{
  readonly baseUrl: string;
  contractCall(
    contractId: ByteLike,
    fnName: string,
    body: ByteLike,
    opts?: ContractCallOptions
  ): Promise<Uint8Array>;
  getPublicBalance(account: AccountId, opts?: NodeQueryOptions): Promise<PublicBalanceResult>;
  getGasPrice(opts?: NodeQueryOptions & { maxTransactions?: number }): Promise<GasPriceStats>;
  waitForTx(hash: string, opts?: WaitForTxOptions): Promise<TxReceipt>;
}>;

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const RUES_VERSION = "1.0.0-rc.0";
const RUES_KEEP_ALIVE_MS = 30_000;
const JSON_TOKEN_RE = /"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
const JSON_SCAN_RE = /"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}[\]:,]/g;

function shouldRetryWithFeeder(text: string): boolean {
  return /missing\s+feed/i.test(text) || /M\s*i\s*s\s*s\s*i\s*n\s*g\s+f\s*e\s*e\s*d/i.test(text);
}

function hasDuplicateTopLevelKey(text: string): boolean {
  let depth = 0;
  let expectingKey = false;
  const seen = new Set<string>();
  const tokens = text.match(JSON_SCAN_RE) ?? [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === "{") {
      depth++;
      if (depth === 1) expectingKey = true;
    } else if (tok === "}") {
      depth--;
    } else if (tok === "[") {
      depth++;
    } else if (tok === "]") {
      depth--;
    } else if (depth === 1 && tok === ",") {
      expectingKey = true;
    } else if (depth === 1 && expectingKey && tok.startsWith('"') && tokens[i + 1] === ":") {
      const key = JSON.parse(tok) as string;
      if (seen.has(key)) return true;
      seen.add(key);
      expectingKey = false;
    }
  }
  return false;
}

function parseLosslessJsonObject(text: string, errorMessage: string): Record<string, unknown> {
  const quoted = text.replace(JSON_TOKEN_RE, (token) =>
    token.startsWith('"') ? token : `"${token}"`
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(quoted);
  } catch {
    throw new Error(errorMessage);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || hasDuplicateTopLevelKey(text)) {
    throw new Error(errorMessage);
  }
  return parsed as Record<string, unknown>;
}

async function fetchWithRetry(
  f: typeof fetch,
  url: string,
  init: RequestInit,
  signal?: AbortSignal
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await f(url, init);
      if (res.ok || attempt === 2 || !RETRYABLE_STATUSES.has(res.status)) return res;
      try {
        await res.body?.cancel?.();
      } catch {
        // ignore cancel failure
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      lastError = err;
      if (attempt === 2) throw err;
    }
    await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
  }
  throw lastError instanceof Error ? lastError : new Error("Node request failed");
}

function toWsUrl(baseUrl: string): string {
  const u = new URL(baseUrl);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = "/on";
  u.search = "";
  u.hash = "";
  return u.toString();
}

function parseRuesFrame(data: ArrayBuffer): TxExecutedEvent {
  const view = new DataView(data);
  if (view.byteLength < 4) throw new Error("Invalid RUES frame");
  const headersLen = view.getUint32(0, true);
  if (4 + headersLen > view.byteLength) throw new Error("Invalid RUES headers length");

  let headerPairs: [string, string][] = [];
  try {
    headerPairs = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, headersLen)));
  } catch {
    headerPairs = [];
  }
  const headers = new Headers(headerPairs);
  const body = new Uint8Array(data, 4 + headersLen);
  const ct = String(headers.get("content-type") || "");

  if (/json/i.test(ct) || body[0] === 0x7b || body[0] === 0x5b) {
    try {
      return { headers, payload: JSON.parse(new TextDecoder().decode(body)) };
    } catch {
      // fall through to raw bytes
    }
  }
  return { headers, payload: body };
}

function interpretTxEvent(hash: string, event: TxExecutedEvent): TxReceipt {
  const payload = event.payload;
  if (!payload || typeof payload !== "object" || payload instanceof Uint8Array) {
    return Object.freeze({ status: "unrecognized", hash, event });
  }
  const rec = payload as Record<string, unknown>;
  const resultRec =
    rec.result && typeof rec.result === "object" && !Array.isArray(rec.result)
      ? (rec.result as Record<string, unknown>)
      : null;

  const rawErr = rec.err ?? rec.error ?? resultRec?.err ?? resultRec?.error;
  const explicitlyFailed =
    rec.success === false ||
    resultRec?.success === false ||
    (rawErr !== undefined && rawErr !== null);

  if (explicitlyFailed) {
    const error =
      typeof rawErr === "string"
        ? rawErr
        : rawErr && typeof rawErr === "object" && typeof (rawErr as { message?: unknown }).message === "string"
          ? (rawErr as { message: string }).message
          : rawErr
            ? JSON.stringify(rawErr)
            : "Transaction execution failed";
    return Object.freeze({ status: "failed", hash, error, event });
  }

  if (
    rec.success === true ||
    resultRec?.success === true ||
    (Object.prototype.hasOwnProperty.call(rec, "err") && rec.err === null)
  ) {
    return Object.freeze({ status: "executed", hash, event });
  }

  return Object.freeze({ status: "unrecognized", hash, event });
}

async function subscribeRues(
  f: typeof fetch,
  url: string,
  sessionId: string,
  signal?: AbortSignal
): Promise<void> {
  const headers = new Headers({
    "rusk-version": RUES_VERSION,
    "rusk-session-id": sessionId,
  });
  const init: RequestInit = { method: "GET", headers, ...(signal ? { signal } : {}) };
  const res = await f(url, init);
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(txt || `Unable to subscribe (${res.status} ${res.statusText})`);
  }
  try {
    await res.body?.cancel();
  } catch {
    // ignore
  }
}

function querySignal(opts?: NodeQueryOptions): AbortSignal | undefined {
  if (opts?.signal) return opts.signal;
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(opts?.timeoutMs ?? 10_000);
  }
  return undefined;
}

/** Create an immutable Rusk HTTP/RUES client pinned to one validated `baseUrl`. */
export function createDuskNodeClient(opts: {
  baseUrl: string;
  fetch?: typeof fetch;
}): DuskNodeClient {
  const baseUrl = normalizeNodeUrl(opts?.baseUrl);
  if (!baseUrl) {
    throw new TypeError(
      "DuskNodeClient: invalid baseUrl (expected HTTPS or loopback HTTP without credentials, query, or fragment)"
    );
  }
  const f = opts.fetch ?? fetch;

  const contractCall: DuskNodeClient["contractCall"] = async (
    contractId,
    fnName,
    body,
    callOpts = {}
  ) => {
    const cid = strip0x(normalizeContractId(contractId));
    const url = `${baseUrl}/on/contracts:${cid}/${String(fnName)}`;
    const bodyBytes = toBytes(body);
    const bodyArrayBuffer = (bodyBytes.buffer as ArrayBuffer).slice(
      bodyBytes.byteOffset,
      bodyBytes.byteOffset + bodyBytes.byteLength
    );

    const doFetch = async (feeder: boolean): Promise<Response> => {
      const headers = new Headers({
        "Content-Type": "application/octet-stream",
        Accept: "application/octet-stream",
        ...(feeder ? { "Rusk-feeder": "true" } : {}),
      });
      const init: RequestInit = {
        method: "POST",
        headers,
        body: bodyArrayBuffer,
        ...(callOpts.signal ? { signal: callOpts.signal } : {}),
      };
      return fetchWithRetry(f, url, init, callOpts.signal);
    };

    if (callOpts.feeder === true || callOpts.feeder === false) {
      const res = await doFetch(callOpts.feeder);
      if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    }

    let res = await doFetch(false);
    if (!res.ok) {
      const txt = await res.text();
      if (!shouldRetryWithFeeder(txt)) throw new Error(txt || `HTTP ${res.status}`);
      res = await doFetch(true);
      if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  };

  const getPublicBalance: DuskNodeClient["getPublicBalance"] = async (account, queryOpts) => {
    const key = String(account ?? "").trim();
    accountToHex(key); // validates 96-byte Base58 Moonlight key
    const sig = querySignal(queryOpts);
    const res = await f(`${baseUrl}/on/account:${encodeURIComponent(key)}/status`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: "{}",
      ...(sig ? { signal: sig } : {}),
    });
    if (!res.ok) throw new Error(`Failed to fetch public balance (HTTP ${res.status})`);
    const body = parseLosslessJsonObject(await res.text(), "Invalid account status JSON");
    const value = normalizeU64String(body.balance, "balance");
    const nonce =
      body.nonce !== undefined && body.nonce !== null
        ? normalizeU64String(body.nonce, "nonce")
        : undefined;
    return Object.freeze({ value, ...(nonce !== undefined ? { nonce } : {}) });
  };

  const getGasPrice: DuskNodeClient["getGasPrice"] = async (queryOpts) => {
    const sig = querySignal(queryOpts);
    const maxTx =
      typeof queryOpts?.maxTransactions === "number" &&
      Number.isFinite(queryOpts.maxTransactions) &&
      queryOpts.maxTransactions > 0
        ? Math.floor(queryOpts.maxTransactions)
        : null;
    const res = await f(`${baseUrl}/on/blocks/gas-price`, {
      method: "POST",
      headers: { Accept: "application/json" },
      ...(maxTx !== null ? { body: String(maxTx) } : {}),
      ...(sig ? { signal: sig } : {}),
    });
    if (!res.ok) throw new Error(`Failed to fetch gas price (HTTP ${res.status})`);
    const body = parseLosslessJsonObject(await res.text(), "Invalid gas-price JSON");
    return Object.freeze({
      average: normalizeU64String(body.average, "gasPrice.average"),
      max: normalizeU64String(body.max, "gasPrice.max"),
      median: normalizeU64String(body.median, "gasPrice.median"),
      min: normalizeU64String(body.min, "gasPrice.min"),
    });
  };

  const waitForTx: DuskNodeClient["waitForTx"] = async (hash, waitOpts = {}) => {
    const tx = normalizeTxHash(hash);
    const signal = waitOpts.signal;
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? "Aborted"));
    }
    if (typeof WebSocket === "undefined") {
      return Object.freeze({
        status: "unavailable",
        hash: tx,
        reason: "WebSocket is unavailable in this environment",
      });
    }

    const timeoutMs = Math.max(1, Number(waitOpts.timeoutMs ?? 60_000));
    const wsUrl = toWsUrl(baseUrl);
    const topicUrl = `${baseUrl}/on/transactions:${tx}/Executed`;

    return new Promise<TxReceipt>((resolve, reject) => {
      let finished = false;
      let sessionId: string | null = null;
      let keepAliveId: ReturnType<typeof setInterval> | null = null;
      let timeoutId: ReturnType<typeof setTimeout> | null = null;

      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch (err) {
        resolve(
          Object.freeze({
            status: "unavailable",
            hash: tx,
            reason: err instanceof Error ? err.message : String(err),
          })
        );
        return;
      }

      const subController = new AbortController();
      ws.binaryType = "arraybuffer";

      const cleanup = () => {
        if (finished) return;
        finished = true;
        if (timeoutId !== null) clearTimeout(timeoutId);
        if (keepAliveId !== null) clearInterval(keepAliveId);
        subController.abort();
        try {
          ws.close();
        } catch {
          // ignore
        }
        signal?.removeEventListener("abort", onAbort);
      };

      const unavailable = (reason: string) => {
        if (finished) return;
        cleanup();
        resolve(Object.freeze({ status: "unavailable", hash: tx, reason }));
      };

      const onAbort = () => {
        if (finished) return;
        cleanup();
        const reason = signal?.reason;
        reject(reason instanceof Error ? reason : new Error(String(reason ?? "Aborted")));
      };

      signal?.addEventListener("abort", onAbort, { once: true });

      timeoutId = setTimeout(() => {
        cleanup();
        resolve(Object.freeze({ status: "timeout", hash: tx }));
      }, timeoutMs);

      ws.addEventListener("error", () => unavailable("RUES websocket error"));
      ws.addEventListener("close", () => unavailable("RUES websocket closed"));

      ws.addEventListener("message", async (ev) => {
        if (finished) return;
        try {
          if (!sessionId) {
            sessionId = typeof ev.data === "string" ? ev.data : String(ev.data);
            keepAliveId = setInterval(() => {
              try {
                if (ws.readyState === WebSocket.OPEN) ws.send("");
              } catch {
                // ignore
              }
            }, RUES_KEEP_ALIVE_MS);
            await subscribeRues(f, topicUrl, sessionId, subController.signal);
            return;
          }
          if (!(ev.data instanceof ArrayBuffer)) return;
          const event = parseRuesFrame(ev.data);
          const location = event.headers.get("content-location");
          if (!location) return;
          let pathname: string;
          try {
            pathname = new URL(location, baseUrl).pathname.toLowerCase();
          } catch {
            return;
          }
          if (pathname !== `/on/transactions:${tx}/executed`) return;
          cleanup();
          resolve(interpretTxEvent(tx, event));
        } catch (err) {
          unavailable(err instanceof Error ? err.message : String(err));
        }
      });
    });
  };

  return Object.freeze({ baseUrl, contractCall, getPublicBalance, getGasPrice, waitForTx });
}
