/** Standard Dusk/EIP-1193/JSON-RPC error codes. */
export const ERROR_CODES: Readonly<{
  USER_REJECTED: 4001;
  UNAUTHORIZED: 4100;
  UNSUPPORTED: 4200;
  DISCONNECTED: 4900;
  CHAIN_DISCONNECTED: 4901;
  REQUEST_PENDING: -32002;
  INVALID_PARAMS: -32602;
  METHOD_NOT_FOUND: -32601;
  INTERNAL: -32603;
}> = Object.freeze({
  USER_REJECTED: 4001,
  UNAUTHORIZED: 4100,
  UNSUPPORTED: 4200,
  DISCONNECTED: 4900,
  CHAIN_DISCONNECTED: 4901,
  REQUEST_PENDING: -32002,
  INVALID_PARAMS: -32602,
  METHOD_NOT_FOUND: -32601,
  INTERNAL: -32603,
});

/** Semantic classification of every error raised or normalized by `@dusk/connect`. */
export type DuskErrorReason =
  | "user_rejected"
  | "unauthorized"
  | "unsupported"
  | "disconnected"
  | "outcome_unknown"
  | "timeout"
  | "popup_blocked"
  | "context_changed"
  | "provider_changed"
  | "session_changed"
  | "network_changed"
  | "not_installed"
  | "request_pending"
  | "invalid_params"
  | "internal";

/** Optional metadata attached to a {@link DuskError}. */
export type DuskErrorOptions = {
  code?: number;
  data?: unknown;
  cause?: unknown;
};

/** Single semantic error class used across all `@dusk/connect` modules. */
export class DuskError extends Error {
  override readonly name: string = "DuskError";
  readonly reason: DuskErrorReason;
  readonly code?: number;
  readonly data?: unknown;
  override readonly cause?: unknown;

  constructor(reason: DuskErrorReason, message: string, options: DuskErrorOptions = {}) {
    super(message);
    this.reason = reason;
    if (typeof options.code === "number" && Number.isFinite(options.code)) {
      this.code = options.code;
    }
    if (options.data !== undefined) {
      this.data = options.data;
    }
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

const DATA_REASON_MAP: Readonly<Record<string, DuskErrorReason>> = Object.freeze({
  outcome_unknown: "outcome_unknown",
  context_changed: "context_changed",
  popup_blocked: "popup_blocked",
  popup_blocked_cancelled: "user_rejected",
  request_timeout: "timeout",
});

function inferReason(code: number | undefined, data: unknown, fallback: DuskErrorReason): DuskErrorReason {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const raw = (data as Record<string, unknown>).reason;
    if (typeof raw === "string") {
      const mapped = DATA_REASON_MAP[raw];
      if (mapped) return mapped;
    }
  }
  switch (code) {
    case ERROR_CODES.USER_REJECTED:
      return "user_rejected";
    case ERROR_CODES.UNAUTHORIZED:
      return "unauthorized";
    case ERROR_CODES.UNSUPPORTED:
    case ERROR_CODES.METHOD_NOT_FOUND:
      return "unsupported";
    case ERROR_CODES.REQUEST_PENDING:
      return "request_pending";
    case ERROR_CODES.INVALID_PARAMS:
      return "invalid_params";
    case ERROR_CODES.DISCONNECTED:
    case ERROR_CODES.CHAIN_DISCONNECTED:
      return "disconnected";
    default:
      return fallback;
  }
}

/** Construct a {@link DuskError} from an RPC code, message, and optional wire data. */
export function rpcError(code: number, message: string, data?: unknown): DuskError {
  return new DuskError(inferReason(code, data, "internal"), message, {
    code,
    ...(data !== undefined ? { data } : {}),
  });
}

/** Normalize any unknown thrown value into a {@link DuskError}. */
export function toDuskError(err: unknown, fallbackReason: DuskErrorReason = "internal"): DuskError {
  if (err instanceof DuskError) return err;
  const record = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
  const code = typeof record?.code === "number" && Number.isFinite(record.code) ? record.code : undefined;
  const data = record?.data;
  const reason = inferReason(code, data, fallbackReason);
  const message =
    err instanceof Error
      ? err.message
      : typeof record?.message === "string" && record.message.trim()
        ? record.message
        : String(err ?? "Unknown Dusk wallet error");
  return new DuskError(reason, message, {
    ...(code !== undefined ? { code } : {}),
    ...(data !== undefined ? { data } : {}),
    cause: err,
  });
}

/**
 * Type guard checking whether `err` (or its `cause` chain, up to 4 hops) is a {@link DuskError},
 * optionally matching a specific {@link DuskErrorReason}.
 */
export function isDuskError(err: unknown, reason?: DuskErrorReason): err is DuskError {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  for (let depth = 0; depth <= 4 && cur != null && !seen.has(cur); depth++) {
    seen.add(cur);
    if (cur instanceof DuskError) {
      if (!reason || cur.reason === reason) return true;
    }
    cur = typeof cur === "object" ? (cur as { cause?: unknown }).cause : undefined;
  }
  return false;
}
