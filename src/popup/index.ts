export {
  POPUP_PROTOCOL_ID,
  POPUP_PROTOCOL_VERSION,
  POPUP_MAX_ENVELOPE_BYTES,
  POPUP_MAX_JSON_DEPTH,
  POPUP_MAX_OBJECT_KEYS,
  POPUP_MAX_ARRAY_LENGTH,
  POPUP_LIMITS,
  POPUP_KNOWN_CHAIN_IDS,
  POPUP_INTERACTIVE_METHODS,
  randomHex16,
  utf8ByteLength,
  isAllowedPopupOrigin,
  resolveWalletConnectUrl,
  toPlainJson,
  encodePopupEnvelope,
  parsePopupEnvelope,
} from "./protocol.js";

export {
  DEFAULT_WEB_WALLET_RDNS,
  DEFAULT_WEB_WALLET_NAME,
  DEFAULT_POPUP_FEATURES,
  isWebPopupProvider,
  createWebPopupProvider,
  createWebPopupProviderDetail,
} from "./provider.js";
export type * from "./protocol.js";
export type * from "./provider.js";
