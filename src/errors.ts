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
  const rec = plainRecord(data);
  if (rec?.sent === "unknown") return "outcome_unknown";
  if (typeof rec?.reason === "string" && Object.hasOwn(DATA_REASON_MAP, rec.reason)) {
    const mapped = DATA_REASON_MAP[rec.reason];
    if (mapped) return mapped;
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

/** @internal Narrow `value` to a non-array object, or return `null`. */
export function plainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function finiteCode(code: unknown): number | undefined {
  return typeof code === "number" && Number.isFinite(code) ? code : undefined;
}

/** @internal Build the canonical post-dispatch error: code 4900 and `submission: "unknown"`. */
export function outcomeUnknownError(
  message: string,
  data?: Record<string, unknown> | null,
  cause?: unknown
): DuskError {
  return new DuskError("outcome_unknown", message, {
    code: ERROR_CODES.DISCONNECTED,
    submission: "unknown",
    data: { ...data, reason: "outcome_unknown", sent: "unknown" },
    cause,
  });
}

/** @internal Build an `invalid_params` error (-32602). */
export function invalidParams(message: string, cause?: unknown): DuskError {
  return new DuskError("invalid_params", message, { code: ERROR_CODES.INVALID_PARAMS, cause });
}

/** @internal Build the error for a session or context that moved under a pending operation. */
export function changedError(
  reason: "session_changed" | "context_changed",
  message: string,
  submission?: DuskSubmissionState
): DuskError {
  return new DuskError(reason, message, {
    code: ERROR_CODES.DISCONNECTED,
    data: { reason },
    ...(submission ? { submission } : {}),
  });
}

/** @internal Mark a failure from before dispatch as `"not_sent"`, keeping any submission state it already has. */
export function asNotSent(err: DuskError): DuskError {
  if (err.submission) return err;
  return new DuskError(err.reason, err.message, {
    ...(err.code !== undefined ? { code: err.code } : {}),
    data: err.data,
    submission: "not_sent",
    cause: err,
  });
}

/** Construct a {@link DuskError} from an RPC code, message, and optional wire data. */
export function rpcError(code: number, message: string, data?: unknown): DuskError {
  const reason = inferReason(code, data, "internal");
  if (reason === "outcome_unknown") {
    return outcomeUnknownError(
      isSafeUncertainMessage(code, message, false) ? message : DEFAULT_OUTCOME_UNKNOWN_MESSAGE,
      plainRecord(data)
    );
  }
  return new DuskError(reason, message, { code, data });
}

/** Yield `err` and up to 4 nested `.cause` objects, stopping at a cycle or a non-object. */
function* causeChain(err: unknown): Generator<Record<string, unknown>> {
  const seen = new Set<unknown>();
  let cur = err;
  while (cur && typeof cur === "object" && seen.size <= 4 && !seen.has(cur)) {
    seen.add(cur);
    yield cur as Record<string, unknown>;
    cur = (cur as { cause?: unknown }).cause;
  }
}

/** @internal Scan up to 4 `.cause` hops for any post-dispatch outcome uncertainty signal. */
export function inspectOutcomeUncertainty(err: unknown): {
  uncertain: boolean;
  error?: DuskError;
  hash?: string;
  data?: Record<string, unknown>;
  message?: string;
} {
  const found: ReturnType<typeof inspectOutcomeUncertainty> = { uncertain: false };
  for (const hop of causeChain(err)) {
    const data = plainRecord(hop.data);
    const unknownReason = hop.reason === "outcome_unknown";
    if (
      hop.submission !== "unknown" &&
      !unknownReason &&
      data?.reason !== "outcome_unknown" &&
      data?.sent !== "unknown"
    ) {
      continue;
    }
    // Only uncertain hops contribute details, so an unrelated outer hash is never adopted.
    // Name and reason are compared structurally to recognize a DuskError from another package copy.
    found.uncertain = true;
    const isDuskErr = hop instanceof DuskError;
    const hash = typeof data?.hash === "string" ? data.hash.trim() : "";
    if (!found.hash && hash) found.hash = hash;
    if (!found.data && data) found.data = data;
    if (
      isSafeUncertainMessage(
        finiteCode(hop.code),
        hop.message,
        unknownReason && (isDuskErr || hop.name === "DuskError")
      )
    ) {
      found.message ??= hop.message;
      if (isDuskErr && unknownReason && hop.submission === "unknown") found.error ??= hop;
    }
  }
  return found;
}

/**
 * Normalize any unknown thrown value (unwrapping a nested {@link DuskError} or wire error
 * across up to 4 `.cause` hops) into a {@link DuskError}.
 *
 * Any outcome-uncertainty signal (`outcome_unknown`, `sent: "unknown"`, `submission: "unknown"`)
 * anywhere in the bounded cause chain takes precedence over conflicting rejection/unauthorized codes.
 */
export function toDuskError(err: unknown, fallbackReason: DuskErrorReason = "internal"): DuskError {
  const { uncertain, error, hash, data: uncertainData, message: uncertainMessage } =
    inspectOutcomeUncertainty(err);
  if (uncertain) {
    if (error && (!hash || plainRecord(error.data)?.hash === hash)) return error;
    return outcomeUnknownError(
      uncertainMessage ?? DEFAULT_OUTCOME_UNKNOWN_MESSAGE,
      { ...uncertainData, ...(hash ? { hash } : {}) },
      err
    );
  }
  if (err instanceof DuskError) return err;

  const record = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
  let code = finiteCode(record?.code);
  let data = record?.data;
  if (code === undefined && data === undefined) {
    for (const hop of causeChain(err)) {
      if (hop instanceof DuskError) return hop;
      code ??= finiteCode(hop.code);
      if (data === undefined) data = hop.data;
    }
  }

  let fallbackMessage = "Unknown Dusk wallet error";
  if (err != null) {
    try {
      fallbackMessage = String(err);
    } catch {
      // Null-prototype objects have no toString/valueOf
    }
  }
  const message =
    err instanceof Error
      ? err.message
      : typeof record?.message === "string" && record.message.trim()
        ? record.message
        : fallbackMessage;
  return new DuskError(inferReason(code, data, fallbackReason), message, {
    ...(code !== undefined ? { code } : {}),
    data,
    cause: err,
  });
}

/** Strict type guard checking whether `err` is a {@link DuskError}, optionally matching `reason`. */
export function isDuskError(err: unknown, reason?: DuskErrorReason): err is DuskError {
  return err instanceof DuskError && (!reason || err.reason === reason);
}
