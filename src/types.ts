/** CAIP-2 Dusk chain identifier (e.g. `dusk:1`, `dusk:2`). */
export type ChainId = string;

/** Moonlight public account identifier (96-byte Base58 public key). */
export type AccountId = string;

/** Shielded Phoenix receive address string. */
export type Address = string;

/** Canonical 32-byte contract identifier (`0x` + 64 lowercase hex characters). */
export type ContractId = string;

/** Canonical 32-byte transaction hash (64 lowercase hex characters). */
export type TxHash = string;

/** Atomic Dusk amount in Lux formatted as an unsigned decimal integer string (`1 DUSK = 1e9 Lux`). */
export type LuxString = string;

/** Accepted binary input encodings at public API boundaries. */
export type ByteLike = Uint8Array | ArrayBuffer | readonly number[] | string;

/** Supported transport categories for Dusk wallet providers. */
export type DuskProviderTransport = "extension" | "web" | "mobile" | "custom";

/** Immutable identity metadata for an available Dusk wallet provider. */
export type DuskProviderInfo = Readonly<{
  uuid: string;
  name: string;
  icon: string;
  rdns: string;
  transport: DuskProviderTransport;
}>;

/** Connected wallet network identity. */
export type DuskNetwork = Readonly<{
  chainId: ChainId;
  nodeUrl?: string;
  networkName?: string;
}>;

/** Wallet profile exposed to a connected dApp. */
export type DuskProfile = Readonly<{
  profileId: string;
  account: AccountId;
  shieldedAddress?: Address;
  name?: string;
}>;

/** Wire payload emitted by `duskNodeChanged` and exposed on `provider.node`. */
export type DuskNodePayload = Readonly<{
  chainId: ChainId;
  nodeUrl: string;
  networkName?: string;
}>;

/**
 * Expected wallet context pinned on signing and sending operations.
 * Checked locally before dispatch and atomically inside the wallet before signing.
 */
export type ExpectedContext = Readonly<{
  account?: AccountId;
  chainId?: ChainId;
}>;

/**
 * Discriminated wallet session state.
 * Illegal combinations (such as disconnected with stale profiles) are unrepresentable.
 */
export type DuskSession =
  | Readonly<{ status: "disconnected" }>
  | Readonly<{ status: "locked"; network: DuskNetwork | null }>
  | Readonly<{
      status: "connected";
      profile: DuskProfile;
      profiles: readonly [DuskProfile, ...DuskProfile[]];
      network: DuskNetwork | null;
    }>;

/** Static capability declaration returned by `dusk_getCapabilities`. */
export type DuskProviderCapabilities = Readonly<{
  provider: string;
  walletVersion?: string;
  chainId?: ChainId;
  nodeUrl?: string;
  networkName?: string;
  methods?: readonly string[];
  txKinds?: readonly ("transfer" | "contract_call")[];
  limits?: Readonly<{
    maxFnArgsBytes?: number;
    maxFnNameChars?: number;
    maxMemoBytes?: number;
  }>;
  features?: Readonly<{
    shieldedRead?: boolean;
    shieldedRecipients?: boolean;
    shieldedReceiveAddress?: boolean;
    signMessage?: boolean;
    signTypedData?: boolean;
    signTypedDataVersions?: readonly number[];
    signAuth?: boolean;
    contractCallPrivacy?: boolean;
    watchAsset?: boolean;
  }>;
}>;

/** Immutable snapshot exposed by {@link DuskWallet.state} and delivered to subscribers. */
export type DuskWalletState = Readonly<{
  ready: boolean;
  providers: readonly DuskProviderInfo[];
  selectedProvider: DuskProviderInfo | null;
  preferredProviderMissing: boolean;
  session: DuskSession;
  capabilities: DuskProviderCapabilities | null;
}>;

/** Low-level RPC request passed to a {@link DuskProvider}. */
export type DuskRpcRequest = {
  method: string;
  params?: unknown;
  expected?: ExpectedContext;
};

/** Low-level Dusk provider interface implemented by extensions and configured transports. */
export interface DuskProvider {
  readonly isDusk: true;
  request<T = unknown>(args: DuskRpcRequest): Promise<T>;
  on(event: string, handler: (...args: any[]) => void): void;
  off(event: string, handler: (...args: any[]) => void): void;
  once?(event: string, handler: (...args: any[]) => void): void;
  removeListener?(event: string, handler: (...args: any[]) => void): void;
  removeAllListeners?(event?: string): void;
  readonly chainId?: ChainId | null;
  readonly node?: DuskNodePayload | null;
  readonly profiles?: readonly DuskProfile[];
  readonly isAuthorized?: boolean;
}

/** Provider metadata paired with its underlying {@link DuskProvider}. */
export type DuskProviderDetail = Readonly<{
  info: DuskProviderInfo;
  provider: DuskProvider;
}>;

/** Options for {@link DuskWallet.connect}. */
export type ConnectOptions = {
  /** Select and connect to this provider UUID in one synchronous user gesture. */
  providerId?: string;
  /** Also request shielded receive address disclosure during connect. */
  shieldedReceiveAddress?: boolean;
  /** Keep a web-wallet popup open across sequential non-terminal requests in this flow. */
  keepOpenForFlow?: boolean;
};

/** Options for {@link DuskWallet.requestShieldedAddress}. */
export type RequestShieldedAddressParams = {
  /** Select this provider UUID first if provided. */
  providerId?: string;
  keepOpenForFlow?: boolean;
};

/** Response returned by `dusk_requestShieldedAddress`. */
export type ShieldedAddressResult = Readonly<{
  address: Address;
  account: AccountId;
  profileId: string;
  chainId?: ChainId;
}>;

/** Network switch target for {@link DuskWallet.switchNetwork} and {@link DuskWallet.ensureChain}. */
export type SwitchChainParams =
  | { chainId: ChainId; nodeUrl?: never }
  | { nodeUrl: string; chainId?: never };

/** Public Moonlight account balance and nonce. */
export type PublicBalanceResult = Readonly<{
  value: LuxString;
  nonce?: string;
}>;

/** Network mempool gas-price statistics in Lux. */
export type GasPriceStats = Readonly<{
  average: LuxString;
  max: LuxString;
  median: LuxString;
  min: LuxString;
}>;

/** Optional explicit gas override for a transaction. */
export type TxGas = {
  limit?: string | number | bigint;
  price?: string | number | bigint;
};

/** Optional human-readable approval preview hints attached to a contract call. */
export type ContractCallDisplay = {
  title?: string;
  action?: string;
  summary?: string;
  fields?: readonly { label: string; value: string }[];
};

/** Parameters for `dusk_sendTransaction` (transfer or contract call). */
export type SendTransactionParams =
  | {
      kind: "transfer";
      privacy: "public" | "shielded";
      to: string;
      amount: LuxString | bigint;
      memo?: string;
      gas?: TxGas;
      expected?: ExpectedContext;
    }
  | {
      kind: "contract_call";
      privacy: "public" | "shielded";
      contractId: ByteLike;
      fnName: string;
      fnArgs?: ByteLike;
      amount?: LuxString | bigint;
      deposit?: LuxString | bigint;
      memo?: string;
      gas?: TxGas;
      display?: ContractCallDisplay;
      expected?: ExpectedContext;
    };

/** Submission result returned by `dusk_sendTransaction`. */
export type TxResult = Readonly<{
  hash: TxHash;
  nonce?: string;
  nullifiers?: readonly string[];
}>;

/** Parameters for `dusk_signMessage`. */
export type SignMessageParams = {
  message: ByteLike;
  domain?: string;
  expected?: ExpectedContext;
};

/** Signature result returned by `dusk_signMessage`. */
export type SignMessageResult = Readonly<{
  account: AccountId;
  origin?: string;
  chainId?: ChainId;
  messageHash?: string;
  messageLen?: number;
  publicKeyHex?: string;
  signature: string;
  payload?: string;
}>;

/** Parameters for `dusk_signTypedData` (v1). */
export type SignTypedDataParams = {
  version?: 1;
  domain: Record<string, unknown>;
  types: Record<string, readonly { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
  expected?: ExpectedContext;
};

/** Signature result returned by `dusk_signTypedData`. */
export type SignTypedDataResult = Readonly<{
  account: AccountId;
  publicKeyHex?: string;
  origin?: string;
  chainId?: ChainId;
  primaryType?: string;
  digestHex?: string;
  signature: string;
}>;

/** Parameters for `dusk_signAuth`. */
export type SignAuthParams = {
  domain?: string;
  nonce: string;
  statement?: string;
  uri?: string;
  issuedAt?: string;
  expiresAt?: string;
  expected?: ExpectedContext;
};

/** Signature result returned by `dusk_signAuth`. */
export type SignAuthResult = Readonly<{
  account: AccountId;
  origin?: string;
  chainId?: ChainId;
  nonce?: string;
  issuedAt?: string;
  expiresAt?: string;
  message?: string;
  publicKeyHex?: string;
  signature: string;
  payload?: string;
}>;

/** Parameters for `dusk_watchAsset`. */
export type WatchAssetParams = {
  type: "DRC20" | "DRC721";
  options: {
    contractId: ByteLike;
    symbol?: string;
    decimals?: number;
    name?: string;
    tokenId?: string | bigint;
  };
};

/** Parameters for `dusk_openPaymentLink`. */
export type OpenPaymentLinkParams = {
  link: string;
};

/** Decoded RUES transaction execution event. */
export type TxExecutedEvent = Readonly<{
  headers: Headers;
  payload: unknown;
}>;

/** Options for waiting on a transaction execution event via RUES. */
export type WaitForTxOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
};

/** Discriminated on-chain transaction receipt returned by `waitForTx` and `TxHandle.wait`. */
export type TxReceipt =
  | Readonly<{ status: "executed"; hash: TxHash; event?: TxExecutedEvent }>
  | Readonly<{ status: "failed"; hash: TxHash; error: string; event?: TxExecutedEvent }>
  | Readonly<{ status: "unrecognized"; hash: TxHash; event?: TxExecutedEvent }>
  | Readonly<{ status: "timeout"; hash: TxHash }>
  | Readonly<{ status: "unavailable"; hash: TxHash; reason: string }>;

/** Submitted contract-write handle supporting receipt observation. */
export type TxHandle = Readonly<{
  hash: TxHash;
  nonce?: string;
  network: DuskNetwork | null;
  wait(opts?: WaitForTxOptions): Promise<TxReceipt>;
}>;
