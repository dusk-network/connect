import type { TxOrigin } from "./types.js";

/**
 * Minimal EIP-1193-ish / JSON-RPC-ish error helpers.
 *
 * The injected Dusk provider rejects with an Error that may carry:
 * - error.code: number
 * - error.message: string
 * - error.data?: any
 */

/** JSON-RPC and EIP-1193-compatible error codes used by Dusk wallets. */
export const ERROR_CODES = {
  USER_REJECTED: 4001,
  UNAUTHORIZED: 4100,
  UNSUPPORTED: 4200,
  DISCONNECTED: 4900,
  REQUEST_PENDING: -32002,
  INTERNAL: -32603,
  INVALID_PARAMS: -32602,
  METHOD_NOT_FOUND: -32601,
} as const;

/** Numeric JSON-RPC or provider error code. */
export type RpcErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES] | number;

/** Error object shape returned by wallet providers. */
export type RpcErrorLike = Error & {
  code?: RpcErrorCode;
  data?: unknown;
};

/** Base error class used by Connect helpers. */
export class DuskSdkError extends Error {
  code?: RpcErrorCode;
  data?: unknown;

  constructor(message: string, opts?: { code?: RpcErrorCode; data?: unknown; cause?: unknown }) {
    super(message);
    this.name = "DuskSdkError";
    if (opts?.cause !== undefined) {
      // `cause` is part of the ES2022 Error spec; we attach best-effort.
      (this as any).cause = opts.cause;
    }
    if (opts?.code !== undefined) this.code = opts.code;
    if (opts?.data !== undefined) this.data = opts.data;
  }
}

/** Raised when no Dusk wallet provider is available. */
export class DuskWalletNotInstalledError extends DuskSdkError {
  constructor(message = "Dusk Wallet not detected") {
    super(message, { code: ERROR_CODES.UNSUPPORTED });
    this.name = "DuskWalletNotInstalledError";
  }
}

/** A non-interactive provider read timed out; the underlying operation is not cancelled. */
export class DuskWalletRequestTimeoutError extends DuskSdkError {
  constructor(method: string, timeoutMs: number) {
    super(`Dusk Wallet ${method} timed out after ${timeoutMs}ms`, { data: { method, timeoutMs } });
    this.name = "DuskWalletRequestTimeoutError";
  }
}

/** Raised when a provider does not support the requested method. */
export class DuskWalletUnsupportedMethodError extends DuskSdkError {
  constructor(
    message = "Dusk Wallet does not support this method",
    opts?: { data?: unknown; cause?: unknown }
  ) {
    super(message, { code: ERROR_CODES.UNSUPPORTED, ...opts });
    this.name = "DuskWalletUnsupportedMethodError";
  }
}

/** Raised when an origin is not connected or the wallet is locked. */
export class DuskWalletUnauthorizedError extends DuskSdkError {
  constructor(
    message = "Dusk Wallet is locked or the site is not connected",
    opts?: { data?: unknown; cause?: unknown }
  ) {
    super(message, { code: ERROR_CODES.UNAUTHORIZED, ...opts });
    this.name = "DuskWalletUnauthorizedError";
  }
}

/** Raised when the user rejects a wallet prompt. */
export class DuskWalletUserRejectedError extends DuskSdkError {
  constructor(
    message = "User rejected the request",
    opts?: { data?: unknown; cause?: unknown }
  ) {
    super(message, { code: ERROR_CODES.USER_REJECTED, ...opts });
    this.name = "DuskWalletUserRejectedError";
  }
}

/** Raised when the selected provider disconnects. */
export class DuskWalletDisconnectedError extends DuskSdkError {
  constructor(
    message = "Dusk Wallet provider is disconnected",
    opts?: { data?: unknown; cause?: unknown }
  ) {
    super(message, { code: ERROR_CODES.DISCONNECTED, ...opts });
    this.name = "DuskWalletDisconnectedError";
  }
}

/**
 * Raised when a transaction submission transport drops after dispatch so the
 * on-chain outcome is unknown. Callers MUST NOT auto-retry without checking
 * wallet activity or the explorer first.
 */
export class DuskWalletOutcomeUnknownError extends DuskWalletDisconnectedError {
  constructor(
    message = "Transaction outcome is unknown because the wallet transport disconnected after dispatch; check wallet activity before retrying.",
    opts?: { data?: unknown; cause?: unknown }
  ) {
    const data =
      opts?.data && typeof opts.data === "object" && !Array.isArray(opts.data)
        ? { reason: "outcome_unknown", ...(opts.data as Record<string, unknown>) }
        : { reason: "outcome_unknown" };
    super(message, { ...opts, data });
    this.name = "DuskWalletOutcomeUnknownError";
  }
}

/** Raised when a request needs a selected provider but none is selected. */
export class DuskWalletProviderSelectionError extends DuskSdkError {
  constructor(message = "Select a Dusk wallet provider before making requests") {
    super(message, { code: ERROR_CODES.UNSUPPORTED });
    this.name = "DuskWalletProviderSelectionError";
  }
}

/** Raised when an operation's selected provider changes before it completes. */
export class DuskWalletProviderChangedError extends DuskSdkError {
  constructor(message = "Selected Dusk wallet provider changed during the operation") {
    super(message, { code: ERROR_CODES.DISCONNECTED });
    this.name = "DuskWalletProviderChangedError";
  }
}

/** Raised when a submitted transaction cannot safely be tracked on its origin node. */
export class DuskTxTrackingUnavailableError extends DuskSdkError {
  readonly hash: string;
  readonly origin: TxOrigin;

  constructor(hash: string, origin: TxOrigin) {
    super("Transaction execution cannot be safely tracked on its submission node", { data: { hash, origin } });
    this.name = "DuskTxTrackingUnavailableError";
    this.hash = hash;
    this.origin = origin;
  }
}

/** Raised when a requested provider id is not available. */
export class DuskWalletProviderNotFoundError extends DuskSdkError {
  constructor(message = "Requested Dusk wallet provider is not available") {
    super(message, { code: ERROR_CODES.UNSUPPORTED });
    this.name = "DuskWalletProviderNotFoundError";
  }
}

/** Return true when a value looks like a wallet/RPC error. */
export function isRpcErrorLike(err: unknown): err is RpcErrorLike {
  return (
    typeof err === "object" &&
    err !== null &&
    "message" in err &&
    typeof (err as any).message === "string" &&
    ("code" in err ? typeof (err as any).code === "number" : true)
  );
}

/**
 * Normalize an unknown error into an Error with optional `code` and `data`.
 *
 * - If it's already an Error, we keep it.
 * - If it's a string, we wrap it.
 * - Otherwise, we stringify best-effort.
 */
export function normalizeError(err: unknown, fallbackMessage = "Unknown error"): RpcErrorLike {
  if (isRpcErrorLike(err)) return err;

  if (err instanceof Error) {
    return err as RpcErrorLike;
  }

  if (typeof err === "string") {
    return new DuskSdkError(err) as RpcErrorLike;
  }

  try {
    return new DuskSdkError(JSON.stringify(err)) as RpcErrorLike;
  } catch {
    return new DuskSdkError(fallbackMessage) as RpcErrorLike;
  }
}

/**
 * Convenience: create a JSON-RPC-like error.
 */
export function rpcError(code: RpcErrorCode, message: string, data?: unknown): RpcErrorLike {
  const err = new DuskSdkError(message, { code, data });
  return err as RpcErrorLike;
}
