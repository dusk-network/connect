// Compile against public declarations after building; never executed.
import {
  createDuskWallet,
  createDuskApp,
  createDuskContract,
  createDuskNodeClient,
  createWebPopupProvider,
  createWebPopupProviderDetail,
  isWebPopupProvider,
  isDuskProviderTransport,
  DUSK_PROVIDER_TRANSPORTS,
  DuskError,
  isDuskError,
  toDuskError,
  type DuskProviderCapabilities,
  type DuskProviderTransport,
  type DuskSession,
  type ExpectedContext,
  type SignAuthResult,
  type SignMessageResult,
  type SignTypedDataResult,
  type TxReceipt,
} from "@dusk/connect";
import { parsePopupEnvelope, encodePopupEnvelope } from "@dusk/connect/popup";
import { defineDuskConnectButton, createDuskConnectKit } from "@dusk/connect/ui";

const app = createDuskApp({
  nodeUrl: "https://testnet.nodes.dusk.network",
  wallet: { providerReadTimeoutMs: 20_000 },
});
// @ts-expect-error nodeUrl must be a string.
createDuskApp({ nodeUrl: 42 });
// @ts-expect-error providerReadTimeoutMs must be a number.
createDuskWallet({ providerReadTimeoutMs: "20s" });

const webPopup = createWebPopupProvider({ connectUrl: "https://wallet.dusk.network/connect.html" });
const webDetail = createWebPopupProviderDetail({ connectUrl: "https://wallet.dusk.network/connect.html" });
const transport: DuskProviderTransport = webDetail.info.transport;
const wallet = createDuskWallet({
  providers: [webDetail],
  nodeUrl: "https://testnet.nodes.dusk.network",
});
const prepared: boolean = wallet.prepareProviderGesture(webDetail.info.uuid, { keepOpenForFlow: true });
if (isWebPopupProvider(webPopup)) {
  webPopup.prepareFromGesture({ keepOpenForFlow: true, expected: { chainId: "dusk:1" } });
}

const session: DuskSession = wallet.state.session;
if (session.status === "connected") {
  const acct: string = session.profile.account;
  void acct;
}

const expected: ExpectedContext = { chainId: "dusk:2", account: "acct0" };
const err = new DuskError("outcome_unknown", "Uncertain");
const isUnknown: boolean = isDuskError(err, "outcome_unknown");
const normalized = toDuskError(err);

const node = createDuskNodeClient({ baseUrl: "https://testnet.nodes.dusk.network" });
const receiptPromise: Promise<TxReceipt> = node.waitForTx("00".repeat(32));
const contract = createDuskContract({
  contractId: "0x" + "ab".repeat(32),
  driverUrl: "https://example.com/driver.wasm",
  node,
  wallet,
});
const caps: DuskProviderCapabilities = await wallet.getCapabilities();
const kit = createDuskConnectKit({ wallet: { providers: [webDetail] } });
const defined: boolean = defineDuskConnectButton();
const parsed = parsePopupEnvelope(
  encodePopupEnvelope({
    protocol: "dusk.connect.popup",
    v: 1,
    type: "READY",
    boot: "0123456789abcdef0123456789abcdef",
  })
);
const lazyWallet = createDuskWallet({ autoDiscover: false });
const msgSig: SignMessageResult = await wallet.signMessage({ message: "hi" });
const typedSig: SignTypedDataResult = await wallet.signTypedData({
  domain: {},
  types: {},
  primaryType: "Mail",
  message: {},
});
const authSig: SignAuthResult = await wallet.signAuth({ nonce: "n1" });
const signedFields = [
  msgSig.payload,
  msgSig.messageHash,
  msgSig.messageLen,
  typedSig.digestHex,
  typedSig.origin,
  typedSig.chainId,
  typedSig.primaryType,
  authSig.payload,
  authSig.nonce,
  authSig.issuedAt,
  authSig.expiresAt,
  authSig.message,
];
void [
  lazyWallet,
  signedFields,
  app,
  transport,
  prepared,
  expected,
  isUnknown,
  normalized,
  receiptPromise,
  contract,
  caps,
  kit,
  defined,
  parsed,
  isDuskProviderTransport("mobile"),
  DUSK_PROVIDER_TRANSPORTS,
];
