// Core wallet & discovery
export { DuskWallet, createDuskWallet, type DuskWalletOptions } from "./wallet.js";
export {
  DUSK_REQUEST_PROVIDER_EVENT,
  DUSK_ANNOUNCE_PROVIDER_EVENT,
  DUSK_SELECTED_PROVIDER_STORAGE_KEY,
  DUSK_PROVIDER_TRANSPORTS,
  isDuskProvider,
  isDuskProviderInfo,
  isDuskProviderDetail,
  isDuskProviderTransport,
  normalizeDuskProviderInfo,
  normalizeDuskProviderDetail,
  announceDuskProvider,
  requestDuskProviders,
  subscribeDuskProviders,
  type RequestDuskProvidersOptions,
  type DuskProviderDiscoveryListener,
} from "./discovery.js";

// Popup transport (convenience re-exports; full wire protocol lives on `@dusk/connect/popup`)
export {
  DEFAULT_WEB_WALLET_RDNS,
  DEFAULT_WEB_WALLET_NAME,
  isWebPopupProvider,
  createWebPopupProvider,
  createWebPopupProviderDetail,
  type PopupBlockedContext,
  type PrepareFromGestureOptions,
  type WebPopupProviderOptions,
  type DuskWebPopupProvider,
} from "./popup/provider.js";

// Errors
export {
  ERROR_CODES,
  DuskError,
  isDuskError,
  toDuskError,
  rpcError,
  type DuskErrorReason,
  type DuskErrorOptions,
} from "./errors.js";

// Node, WASM data-driver & Contract/App
export {
  createDuskNodeClient,
  type DuskNodeClient,
  type ContractCallOptions,
  type NodeQueryOptions,
} from "./node.js";
export {
  loadWasmDataDriver,
  fetchWasmDataDriver,
  createDriverCache,
  encodeDriverJson,
  type DuskDataDriver,
  type DuskDriverCache,
} from "./driver.js";
export {
  createDuskContract,
  createDuskApp,
  type DuskContract,
  type CreateDuskContractOptions,
  type ContractWriteOptions,
  type DuskContractPreset,
  type CreateDuskAppOptions,
  type DuskApp,
} from "./contract.js";

// Canonical values & codecs
export {
  LUX_DECIMALS,
  LUX_SCALE,
  isHexString,
  hexToBytes,
  bytesToHex,
  toBytes,
  normalizeContractId,
  normalizeTxHash,
  normalizeChainId,
  normalizeNodeUrl,
  normalizeDuskName,
  accountToHex,
  hexToAccount,
  parseDuskToLux,
  formatLuxToDusk,
  formatLuxShort,
} from "./values.js";

// Core types
export type {
  ChainId,
  AccountId,
  Address,
  ContractId,
  TxHash,
  LuxString,
  ByteLike,
  DuskProviderTransport,
  DuskProviderInfo,
  DuskNetwork,
  DuskProfile,
  DuskNodePayload,
  ExpectedContext,
  DuskSession,
  DuskProviderCapabilities,
  DuskWalletState,
  DuskRpcRequest,
  DuskProvider,
  DuskProviderDetail,
  ConnectOptions,
  RequestShieldedAddressParams,
  ShieldedAddressResult,
  SwitchChainParams,
  PublicBalanceResult,
  GasPriceStats,
  TxGas,
  ContractCallDisplay,
  SendTransactionParams,
  TxResult,
  SignMessageParams,
  SignMessageResult,
  SignTypedDataParams,
  SignTypedDataResult,
  SignAuthParams,
  SignAuthResult,
  WatchAssetParams,
  OpenPaymentLinkParams,
  TxExecutedEvent,
  WaitForTxOptions,
  TxReceipt,
  TxHandle,
} from "./types.js";
