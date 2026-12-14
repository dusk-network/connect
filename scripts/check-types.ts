// Compile against public declarations after building; never executed.
import {
  createDuskWallet,
  createDuskApp,
  createDuskContract,
  createDuskNodeClient,
  createWebPopupProvider,
  createWebPopupProviderDetail,
  isWebPopupProvider,
  DuskError,
  isDuskError,
  toDuskError,
  type DuskProviderCapabilities,
  type DuskProviderTransport,
  type DuskSession,
  type DuskSubmissionState,
  type DuskWebPopupProviderDetail,
  type ExpectedContext,
  type PopupBlockedContext,
  type SignAuthResult,
  type SignMessageResult,
  type SignTypedDataResult,
  type TxReceipt,
} from "@dusk/connect";
import {
  parsePopupEnvelope,
  encodePopupEnvelope,
  isAllowedOpenerOrigin,
  type PopupParseFailure,
} from "@dusk/connect/popup";
import { defineDuskConnectButton, createDuskConnectKit } from "@dusk/connect/ui";

const app = createDuskApp({
  nodeUrl: "https://testnet.nodes.dusk.network",
  wallet: { providerReadTimeoutMs: 20_000 },
});
// @ts-expect-error nodeUrl must be a string.
createDuskApp({ nodeUrl: 42 });
// @ts-expect-error providerReadTimeoutMs must be a number.
createDuskWallet({ providerReadTimeoutMs: "20s" });

const onPopupBlocked = (ctx: PopupBlockedContext): void => {
  const opened: boolean = ctx.retry();
  if (!opened) ctx.cancel();
};
const webPopup = createWebPopupProvider({
  connectUrl: "https://wallet.dusk.network/connect.html",
  onPopupBlocked,
});
const webDetail: DuskWebPopupProviderDetail = createWebPopupProviderDetail({
  connectUrl: "https://wallet.dusk.network/connect.html",
});
webDetail.provider.closePreparedPopup();
const transport: DuskProviderTransport = webDetail.info.transport;
const wallet = createDuskWallet({
  providers: [webDetail],
  nodeUrl: "https://testnet.nodes.dusk.network",
});
const prepared: boolean = wallet.prepareProviderGesture(webDetail.info.uuid, { keepOpenForFlow: true });
wallet.closePreparedPopup(webDetail.info.uuid);
if (isWebPopupProvider(webPopup)) {
  webPopup.prepareFromGesture({ keepOpenForFlow: true });
  // @ts-expect-error expected is pinned on requests, not on prepareFromGesture.
  webPopup.prepareFromGesture({ expected: { chainId: "dusk:1" } });
}

const session: DuskSession = wallet.state.session;
if (session.status === "connected") {
  const acct: string = session.profile.account;
  void acct;
}

const expected: ExpectedContext = { chainId: "dusk:2", account: "acct0" };
const err = new DuskError("outcome_unknown", "Uncertain", { submission: "unknown" });
const submission: DuskSubmissionState | undefined = err.submission;
const isUnknown: boolean = isDuskError(err, "outcome_unknown");
const isCancelledBlocked: boolean = isDuskError(err, "popup_blocked_cancelled");
const normalized = toDuskError(err);

const node = createDuskNodeClient({ baseUrl: "https://testnet.nodes.dusk.network" });
const receiptPromise: Promise<TxReceipt> = node.waitForTx("00".repeat(32));
const contract = createDuskContract({
  contractId: "0x" + "ab".repeat(32),
  driverUrl: "https://example.com/driver.wasm",
  driverSha256: "8e414705a13359da1954533dffdacfbb481f6119bc1089c8827f088d386bb3a0",
  node,
  wallet,
});
const pinnedApp = createDuskApp({
  nodeUrl: "https://testnet.nodes.dusk.network",
  contracts: {
    sample: {
      contractId: "0x" + "ab".repeat(32),
      driverUrl: "https://example.com/driver.wasm",
      driverSha256: "8e414705a13359da1954533dffdacfbb481f6119bc1089c8827f088d386bb3a0",
    },
  },
});
void pinnedApp;
// @ts-expect-error defaultWrite does not accept autoConnect.
createDuskContract({ contractId: "0x" + "ab".repeat(32), driverUrl: "https://example.com/d.wasm", defaultWrite: { autoConnect: true } });
// @ts-expect-error contract_call does not accept memo.
void wallet.sendTransaction({ kind: "contract_call", privacy: "public", contractId: "0x" + "ab".repeat(32), fnName: "x", memo: "nope" });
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
if (!parsed.ok) {
  const code: PopupParseFailure = parsed.reasonCode;
  void code;
}
const allowedOpener: boolean = isAllowedOpenerOrigin("https://dapp.example", "https://wallet.dusk.network");
void allowedOpener;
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
  submission,
  isUnknown,
  isCancelledBlocked,
  normalized,
  receiptPromise,
  contract,
  caps,
  kit,
  defined,
  parsed,
];
