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
  | "popup_blocked_cancelled"
  | "context_changed"
  | "provider_changed"
  | "session_changed"
  | "network_changed"
  | "not_installed"
  | "request_pending"
  | "invalid_params"
  | "internal";

/** Broadcast certainty attached to `dusk_sendTransaction` failures. */
export type DuskSubmissionState = "not_sent" | "unknown";

/** Optional metadata attached to a {@link DuskError}. */
export type DuskErrorOptions = {
  code?: number;
  data?: unknown;
  submission?: DuskSubmissionState;
  cause?: unknown;
};

/** Single semantic error class used across all `@dusk/connect` modules. */
export class DuskError extends Error {
  override readonly name: string = "DuskError";
  readonly reason: DuskErrorReason;
  readonly code?: number;
  readonly data?: unknown;
  readonly submission?: DuskSubmissionState;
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
    if (reason === "outcome_unknown") {
      this.submission = "unknown";
    } else if (options.submission === "not_sent" || options.submission === "unknown") {
      this.submission = options.submission;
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
  popup_blocked_cancelled: "popup_blocked_cancelled",
  request_timeout: "timeout",
});

function inferReason(code: number | undefined, data: unknown, fallback: DuskErrorReason): DuskErrorReason {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const rec = data as Record<string, unknown>;
    if (rec.sent === "unknown") {
      return "outcome_unknown";
    }
    if (typeof rec.reason === "string") {
      const mapped = DATA_REASON_MAP[rec.reason];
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

/** Safe default guidance whenever transaction broadcast status is uncertain. */
export const DEFAULT_OUTCOME_UNKNOWN_MESSAGE =
  "Could not confirm whether this transaction was sent. Check your wallet activity before trying again.";

function isSafeUncertainMessage(
  code: number | undefined,
  message: unknown,
  isDirectOutcomeUnknownDuskError: boolean
): message is string {
  if (typeof message !== "string" || !message.trim()) return false;
  if (code === ERROR_CODES.DISCONNECTED) return true;
  return code === undefined && isDirectOutcomeUnknownDuskError;
}

/** Construct a {@link DuskError} from an RPC code, message, and optional wire data. */
export function rpcError(code: number, message: string, data?: unknown): DuskError {
  const reason = inferReason(code, data, "internal");
  if (reason === "outcome_unknown") {
    const safeMessage = isSafeUncertainMessage(code, message, false)
      ? message
      : DEFAULT_OUTCOME_UNKNOWN_MESSAGE;
    const plainData = asPlainData(data);
    return new DuskError("outcome_unknown", safeMessage, {
      code: ERROR_CODES.DISCONNECTED,
      submission: "unknown",
      data: { ...(plainData ?? {}), reason: "outcome_unknown", sent: "unknown" },
    });
  }
  return new DuskError(reason, message, {
    code,
    ...(data !== undefined ? { data } : {}),
  });
}

function asPlainData(data: unknown): Record<string, unknown> | null {
  return data && typeof data === "object" && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : null;
}

/** @internal Scan up to 4 `.cause` hops for any post-dispatch outcome uncertainty signal. */
export function inspectOutcomeUncertainty(err: unknown): {
  uncertain: boolean;
  error?: DuskError;
  hash?: string;
  data?: Record<string, unknown>;
  message?: string;
} {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  let uncertain = false;
  let uncertainError: DuskError | undefined;
  let uncertainHash: string | undefined;
  let fallbackHash: string | undefined;
  let uncertainData: Record<string, unknown> | undefined;
  let uncertainMessage: string | undefined;

  for (let depth = 0; depth <= 4 && cur != null && !seen.has(cur); depth++) {
    seen.add(cur);
    if (cur instanceof DuskError) {
      const data = asPlainData(cur.data);
      const hopHash = typeof data?.hash === "string" && data.hash.trim() ? data.hash.trim() : undefined;
      if (!fallbackHash && hopHash) fallbackHash = hopHash;
      if (
        cur.submission === "unknown" ||
        cur.reason === "outcome_unknown" ||
        data?.reason === "outcome_unknown" ||
        data?.sent === "unknown"
      ) {
        uncertain = true;
        if (!uncertainHash && hopHash) uncertainHash = hopHash;
        const safeMsg = isSafeUncertainMessage(cur.code, cur.message, cur.reason === "outcome_unknown");
        if (
          !uncertainError &&
          cur.reason === "outcome_unknown" &&
          cur.submission === "unknown" &&
          safeMsg
        ) {
          uncertainError = cur;
        }
        if (!uncertainData && data) uncertainData = data;
        if (!uncertainMessage && safeMsg) {
          uncertainMessage = cur.message;
        }
      }
      cur = cur.cause;
      continue;
    }
    if (typeof cur === "object") {
      const rec = cur as Record<string, unknown>;
      const data = asPlainData(rec.data);
      const hopHash = typeof data?.hash === "string" && data.hash.trim() ? data.hash.trim() : undefined;
      if (!fallbackHash && hopHash) fallbackHash = hopHash;
      const recCode = typeof rec.code === "number" && Number.isFinite(rec.code) ? rec.code : undefined;
      // Recognize cross-package/structural DuskError uncertainty as well as wire data markers.
      if (
        rec.submission === "unknown" ||
        rec.reason === "outcome_unknown" ||
        data?.reason === "outcome_unknown" ||
        data?.sent === "unknown"
      ) {
        uncertain = true;
        if (!uncertainHash && hopHash) uncertainHash = hopHash;
        if (!uncertainData && data) uncertainData = data;
        if (
          !uncertainMessage &&
          isSafeUncertainMessage(recCode, rec.message, rec.name === "DuskError" && rec.reason === "outcome_unknown")
        ) {
          uncertainMessage = rec.message;
        }
      }
      cur = rec.cause;
    } else {
      break;
    }
  }

  const hash = uncertainHash ?? fallbackHash;
  return {
    uncertain,
    ...(uncertainError ? { error: uncertainError } : {}),
    ...(hash ? { hash } : {}),
    ...(uncertainData ? { data: uncertainData } : {}),
    ...(uncertainMessage ? { message: uncertainMessage } : {}),
  };
}

/**
 * Normalize any unknown thrown value (unwrapping a nested {@link DuskError} or wire error
 * across up to 4 `.cause` hops) into a {@link DuskError}.
 *
 * Any outcome-uncertainty signal (`outcome_unknown`, `sent: "unknown"`, `submission: "unknown"`)
 * anywhere in the bounded cause chain takes precedence over conflicting rejection/unauthorized codes.
 */
export function toDuskError(err: unknown, fallbackReason: DuskErrorReason = "internal"): DuskError {
  const uncertainty = inspectOutcomeUncertainty(err);
  if (uncertainty.uncertain) {
    if (
      uncertainty.error &&
      (!uncertainty.hash || asPlainData(uncertainty.error.data)?.hash === uncertainty.hash)
    ) {
      return uncertainty.error;
    }
    const mergedData: Record<string, unknown> = {
      ...(uncertainty.data ?? {}),
      reason: "outcome_unknown",
      sent: "unknown",
      ...(uncertainty.hash ? { hash: uncertainty.hash } : {}),
    };
    return new DuskError(
      "outcome_unknown",
      uncertainty.message ?? DEFAULT_OUTCOME_UNKNOWN_MESSAGE,
      {
        code: ERROR_CODES.DISCONNECTED,
        data: mergedData,
        submission: "unknown",
        cause: err,
      }
    );
  }

  if (err instanceof DuskError) return err;

  const record = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
  const outerCode =
    typeof record?.code === "number" && Number.isFinite(record.code) ? record.code : undefined;
  const outerData = record?.data;
  const outerHasSignal = outerCode !== undefined || outerData !== undefined;

  let code = outerCode;
  let data = outerData;
  if (!outerHasSignal) {
    const seen = new Set<unknown>();
    let cur: unknown = err;
    for (let depth = 0; depth <= 4 && cur != null && !seen.has(cur); depth++) {
      seen.add(cur);
      if (cur instanceof DuskError) return cur;
      if (typeof cur === "object") {
        const rec = cur as Record<string, unknown>;
        if (code === undefined && typeof rec.code === "number" && Number.isFinite(rec.code)) {
          code = rec.code;
        }
        if (data === undefined && rec.data !== undefined) {
          data = rec.data;
        }
        cur = rec.cause;
      } else {
        break;
      }
    }
  }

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

/** Strict type guard checking whether `err` is a {@link DuskError}, optionally matching `reason`. */
export function isDuskError(err: unknown, reason?: DuskErrorReason): err is DuskError {
  return err instanceof DuskError && (!reason || err.reason === reason);
}
