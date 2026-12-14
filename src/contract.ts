import {
  createDriverCache,
  encodeDriverJson,
  type DuskDataDriver,
  type DuskDriverCache,
} from "./driver.js";
import { DuskError, ERROR_CODES, asNotSent, changedError, invalidParams, toDuskError } from "./errors.js";
import { createDuskNodeClient, type ContractCallOptions, type DuskNodeClient } from "./node.js";
import type {
  ByteLike,
  ContractCallDisplay,
  ContractId,
  DuskNetwork,
  ExpectedContext,
  LuxString,
  SendTransactionParams,
  SwitchChainParams,
  TxGas,
  TxHandle,
  WaitForTxOptions,
} from "./types.js";
import { bytesToHex, normalizeContractId, normalizeExpectedContext } from "./values.js";
import { createDuskWallet, type DuskWallet, type DuskWalletOptions } from "./wallet.js";

/** Transaction overrides for contract writes. */
export type ContractWriteOptions = {
  privacy?: "public" | "shielded";
  amount?: LuxString | bigint;
  deposit?: LuxString | bigint;
  gas?: TxGas;
  display?: ContractCallDisplay;
  /** Target chain verified via `wallet.ensureChain()` before sending. */
  chain?: SwitchChainParams;
  /** Pin expected wallet context (`chainId` / `account`). Merged into captured session context when omitted or partial. */
  expected?: ExpectedContext;
  /** Call `wallet.connect()` automatically when disconnected. Default: `false` (fail closed). */
  autoConnect?: boolean;
};

/** Options for creating a direct, data-driver-backed {@link DuskContract}. */
export type CreateDuskContractOptions = {
  contractId: ByteLike;
  driver?: DuskDataDriver;
  driverUrl?: string;
  /** Trusted SHA-256 digest of the fetched WASM data-driver (64 hex digits). */
  driverSha256?: string;
  driverCache?: DuskDriverCache;
  node?: DuskNodeClient;
  wallet?: DuskWallet;
  chain?: SwitchChainParams;
  defaultWrite?: Omit<ContractWriteOptions, "chain" | "expected" | "autoConnect">;
  fetch?: typeof fetch;
};

/** Direct contract client with `read`, `prepare`, and `write` (no Proxy indirection). */
export type DuskContract = Readonly<{
  readonly contractId: ContractId;
  schema(): Promise<unknown>;
  version(): Promise<string>;
  encode(fnName: string, args?: unknown): Promise<Uint8Array>;
  read<T = unknown>(fnName: string, args?: unknown, opts?: ContractCallOptions): Promise<T>;
  prepare(
    fnName: string,
    args?: unknown,
    opts?: Omit<ContractWriteOptions, "chain" | "autoConnect">
  ): Promise<Extract<SendTransactionParams, { kind: "contract_call" }>>;
  write(fnName: string, args?: unknown, opts?: ContractWriteOptions): Promise<TxHandle>;
}>;

/** Preset contract definition for {@link createDuskApp}. */
export type DuskContractPreset = Readonly<Omit<CreateDuskContractOptions, "driverCache" | "node" | "wallet" | "fetch">>;

/** Options for {@link createDuskApp}. */
export type CreateDuskAppOptions<
  TContracts extends Record<string, DuskContractPreset> = Record<string, DuskContractPreset>,
> = {
  /** Authoritative Dusk node URL for all app reads (never hijacked by wallet network switches). */
  nodeUrl: string;
  wallet?: DuskWallet | DuskWalletOptions;
  contracts?: TContracts;
  fetch?: typeof fetch;
};

/** High-level app container binding an immutable read node, shared driver cache, and wallet. */
export type DuskApp<
  TContracts extends Record<string, DuskContractPreset> = Record<string, DuskContractPreset>,
> = Readonly<{
  readonly node: DuskNodeClient;
  readonly wallet: DuskWallet;
  readonly drivers: DuskDriverCache;
  contract(target: keyof TContracts | DuskContractPreset): DuskContract;
  preloadDrivers(): Promise<void>;
  destroy(): void;
}>;

/** Create a direct contract facade backed by a WASM data-driver, immutable node, and wallet. */
export function createDuskContract(opts: CreateDuskContractOptions): DuskContract {
  const contractId = normalizeContractId(opts.contractId);
  if (!opts.driver && !opts.driverUrl) {
    throw new TypeError("createDuskContract requires either `driver` or `driverUrl`");
  }
  if (opts.driver && opts.driverSha256 !== undefined) {
    throw new TypeError("driverSha256 cannot be combined with a preloaded driver");
  }
  const cache = opts.driverCache ?? createDriverCache();
  const fetchOpt = opts.fetch ? { fetch: opts.fetch } : undefined;
  const driverOpts =
    opts.fetch || opts.driverSha256 !== undefined
      ? { ...fetchOpt, ...(opts.driverSha256 !== undefined ? { sha256: opts.driverSha256 } : {}) }
      : undefined;

  const loadDriver = (): Promise<DuskDataDriver> =>
    opts.driver ? Promise.resolve(opts.driver) : cache.get(opts.driverUrl!, driverOpts);

  const encode = async (fnName: string, args?: unknown): Promise<Uint8Array> => {
    const driver = await loadDriver();
    return driver.encodeInputFn(String(fnName), encodeDriverJson(args));
  };

  const read = async <T = unknown>(
    fnName: string,
    args?: unknown,
    callOpts?: ContractCallOptions
  ): Promise<T> => {
    if (!opts.node) {
      throw new DuskError("unsupported", "Cannot read contract without a configured `node` client");
    }
    const driver = await loadDriver();
    const input = driver.encodeInputFn(String(fnName), encodeDriverJson(args));
    const raw = await opts.node.contractCall(contractId, String(fnName), input, callOpts);
    return driver.decodeOutputFn(String(fnName), raw) as T;
  };

  const prepare = async (
    fnName: string,
    args?: unknown,
    writeOpts: Omit<ContractWriteOptions, "chain" | "autoConnect"> = {}
  ): Promise<Extract<SendTransactionParams, { kind: "contract_call" }>> => {
    const encoded = await encode(fnName, args);
    const merged = { ...opts.defaultWrite, ...writeOpts };
    return {
      kind: "contract_call",
      privacy: merged.privacy ?? "public",
      contractId,
      fnName: String(fnName),
      fnArgs: `0x${bytesToHex(encoded)}`,
      ...(merged.amount !== undefined ? { amount: merged.amount } : {}),
      ...(merged.deposit !== undefined ? { deposit: merged.deposit } : {}),
      ...(merged.gas !== undefined ? { gas: merged.gas } : {}),
      ...(merged.display !== undefined ? { display: merged.display } : {}),
      ...(writeOpts.expected !== undefined ? { expected: writeOpts.expected } : {}),
    };
  };

  const write = async (
    fnName: string,
    args?: unknown,
    writeOpts: ContractWriteOptions = {}
  ): Promise<TxHandle> => {
    const wallet = opts.wallet;
    let activeNetwork: DuskNetwork | null = null;
    let txParams: SendTransactionParams;
    try {
      if (!wallet) {
        throw new DuskError("unsupported", "Cannot write contract without a configured `wallet`", {
          submission: "not_sent",
        });
      }

      if (wallet.state.session.status !== "connected" && writeOpts.autoConnect) {
        await wallet.connect();
      }
      if (wallet.state.session.status !== "connected") {
        throw new DuskError("unauthorized", "Wallet must be connected before writing to a contract", {
          code: ERROR_CODES.UNAUTHORIZED,
          submission: "not_sent",
        });
      }

      const startProvider = wallet.provider;
      const startProviderUuid = wallet.state.selectedProvider?.uuid;
      const startAccount = wallet.state.session.profile.account;
      /** Require the starting provider, session, and account; returns the session's current network. */
      const requireSameWallet = (during: string): DuskNetwork | null => {
        const { session, selectedProvider } = wallet.state;
        if (wallet.provider !== startProvider || selectedProvider?.uuid !== startProviderUuid) {
          throw new DuskError("provider_changed", `Wallet provider changed while ${during}`, {
            submission: "not_sent",
          });
        }
        if (session.status !== "connected") {
          throw changedError("session_changed", `Wallet disconnected or locked while ${during}`, "not_sent");
        }
        if (session.profile.account !== startAccount) {
          throw changedError("context_changed", `Connected wallet account changed while ${during}`, "not_sent");
        }
        return session.network;
      };

      const targetChain = writeOpts.chain ?? opts.chain;
      activeNetwork = wallet.state.session.network;
      if (targetChain) {
        activeNetwork = await wallet.ensureChain(targetChain);
        requireSameWallet("switching network");
      }

      const explicitExpected = normalizeExpectedContext(writeOpts.expected);
      const pinnedExpected: ExpectedContext = Object.freeze({
        ...(activeNetwork ? { chainId: activeNetwork.chainId } : {}),
        account: startAccount,
        ...(explicitExpected ?? {}),
      });

      txParams = await prepare(fnName, args, {
        ...writeOpts,
        expected: pinnedExpected,
      });

      // Re-verify provider & session continuity immediately before dispatching to the wallet.
      // Once sendTransaction() is dispatched, completed hashes are always returned even if
      // selection changes while awaiting approval.
      const currentChainId = requireSameWallet("preparing transaction")?.chainId;
      if (activeNetwork && currentChainId !== activeNetwork.chainId) {
        throw changedError(
          "context_changed",
          `Wallet is on ${currentChainId ?? "an unknown network"}, expected ${activeNetwork.chainId}`,
          "not_sent"
        );
      }
    } catch (err) {
      throw asNotSent(toDuskError(err));
    }

    const sent = await wallet!.sendTransaction(txParams);

    const waitNode =
      opts.node ??
      (activeNetwork?.nodeUrl
        ? createDuskNodeClient({ baseUrl: activeNetwork.nodeUrl, ...fetchOpt })
        : null);

    return Object.freeze({
      hash: sent.hash,
      ...(sent.nonce !== undefined ? { nonce: sent.nonce } : {}),
      network: activeNetwork,
      wait(waitOpts?: WaitForTxOptions) {
        if (!waitNode) {
          return Promise.resolve(
            Object.freeze({
              status: "unavailable" as const,
              hash: sent.hash,
              reason: "No node URL available to observe transaction execution",
            })
          );
        }
        return waitNode.waitForTx(sent.hash, waitOpts);
      },
    });
  };

  return Object.freeze({
    contractId,
    schema: async () => (await loadDriver()).getSchema(),
    version: async () => (await loadDriver()).getVersion(),
    encode,
    read,
    prepare,
    write,
  });
}

/**
 * Create a Dusk app container with an immutable app-owned read node,
 * self-evicting driver cache, and shared wallet instance.
 */
export function createDuskApp<
  TContracts extends Record<string, DuskContractPreset> = Record<string, DuskContractPreset>,
>(opts: CreateDuskAppOptions<TContracts>): DuskApp<TContracts> {
  const fetchOpt = opts.fetch ? { fetch: opts.fetch } : undefined;
  const node = createDuskNodeClient({ baseUrl: opts.nodeUrl, ...fetchOpt });
  const ownsWallet = !(opts.wallet && typeof (opts.wallet as DuskWallet).subscribe === "function");
  const wallet = ownsWallet
    ? createDuskWallet({
        nodeUrl: node.baseUrl,
        ...fetchOpt,
        ...(opts.wallet as DuskWalletOptions | undefined),
      })
    : (opts.wallet as DuskWallet);
  const drivers = createDriverCache();
  const presets = opts.contracts ?? ({} as TContracts);

  const contract: DuskApp<TContracts>["contract"] = (target) => {
    const def = (
      typeof target === "string" || typeof target === "number" || typeof target === "symbol"
        ? presets[target as keyof TContracts]
        : target
    ) as CreateDuskContractOptions | undefined;
    if (!def) throw invalidParams(`Unknown contract preset: ${String(target)}`);
    return createDuskContract({ ...def, node, wallet, driverCache: drivers, ...fetchOpt });
  };

  const preloadDrivers = async (): Promise<void> => {
    const targets = new Map<string, { url: string; sha256?: string }>();
    for (const def of Object.values(presets)) {
      if (!def.driverUrl) continue;
      const key = JSON.stringify([def.driverUrl, def.driverSha256 ?? null]);
      if (!targets.has(key)) {
        targets.set(key, {
          url: def.driverUrl,
          ...(def.driverSha256 !== undefined ? { sha256: def.driverSha256 } : {}),
        });
      }
    }
    await Promise.all(
      [...targets.values()].map(({ url, sha256 }) =>
        drivers.get(url, { ...fetchOpt, ...(sha256 !== undefined ? { sha256 } : {}) })
      )
    );
  };

  const destroy = (): void => {
    drivers.clear();
    if (ownsWallet) wallet.destroy();
  };

  return Object.freeze({ node, wallet, drivers, contract, preloadDrivers, destroy });
}
