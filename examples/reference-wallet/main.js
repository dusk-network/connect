import { createDuskWallet } from "../../dist/index.js";

const DUSK_REQUEST_PROVIDER_EVENT = "dusk:requestProvider";
const DUSK_ANNOUNCE_PROVIDER_EVENT = "dusk:announceProvider";

function svgIcon() {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
      <rect width="64" height="64" rx="8" fill="#101010" />
      <rect x="8" y="8" width="48" height="48" rx="4" fill="#71B1FF" />
      <text x="50%" y="53%" dominant-baseline="middle" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="22" font-weight="500" fill="#101010">DW</text>
    </svg>
  `;

  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function hexOf(value) {
  return `0x${[...new TextEncoder().encode(String(value || ""))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`;
}

function createReferenceWallet() {
  const info = {
    uuid: crypto.randomUUID(),
    name: "Reference Wallet",
    icon: svgIcon(),
    rdns: "dev.reference.wallet",
  };

  const listeners = new Map();
  const accounts = [
    "dusk1referenceaccount1111111111111111111111111111111",
    "dusk1secondreferenceaccount11111111111111111111111111",
  ];
  // Send a name only after checking that its forward record points to the account.
  const names = ["reference.dusk"];

  let authorized = false;
  let accountIndex = 0;
  let chainId = "dusk:2";
  let networkName = "Testnet";
  let nodeUrl = "https://testnet.nodes.dusk.network";
  let balance = { nonce: "7", value: "12500000000" };
  let txCounter = 0;

  const emit = (eventName, payload) => {
    const set = listeners.get(eventName);
    if (!set) return;
    for (const handler of [...set]) handler(payload);
  };

  const on = (eventName, handler) => {
    const set = listeners.get(eventName) ?? new Set();
    set.add(handler);
    listeners.set(eventName, set);
  };

  const off = (eventName, handler) => {
    listeners.get(eventName)?.delete(handler);
  };

  const announce = () => {
    window.dispatchEvent(
      new CustomEvent(DUSK_ANNOUNCE_PROVIDER_EVENT, {
        detail: { info, provider },
      })
    );
    log("wallet announced itself");
  };

  const requireAuthorized = () => {
    if (authorized) return;
    throw Object.assign(new Error("Origin is not connected"), { code: 4100 });
  };

  const currentProfiles = (includeShielded = false) =>
    authorized
      ? [
          {
            profileId: `profile:${accountIndex}`,
            account: accounts[accountIndex],
            ...(names[accountIndex] ? { name: names[accountIndex] } : {}),
            ...(includeShielded
              ? { shieldedAddress: "dusk1referenceshieldedreceiveaddress111111111111111111111111" }
              : {}),
          },
        ]
      : [];

  const provider = {
    isDusk: true,
    get chainId() {
      return chainId;
    },
    get profiles() {
      return currentProfiles();
    },
    get isAuthorized() {
      return authorized;
    },
    async request({ method, params }) {
      switch (method) {
        case "dusk_getCapabilities":
          return {
            provider: info.rdns,
            walletVersion: "0.0.0-reference",
            chainId,
            nodeUrl,
            networkName,
            methods: [
              "dusk_getCapabilities",
              "dusk_requestProfiles",
              "dusk_profiles",
              "dusk_requestShieldedAddress",
              "dusk_chainId",
              "dusk_switchNetwork",
              "dusk_getPublicBalance",
              "dusk_estimateGas",
              "dusk_sendTransaction",
              "dusk_watchAsset",
              "dusk_signMessage",
              "dusk_signAuth",
              "dusk_disconnect",
            ],
            txKinds: ["transfer", "contract_call"],
            limits: {
              maxFnArgsBytes: 65536,
              maxFnNameChars: 64,
              maxMemoBytes: 512,
            },
            features: {
              shieldedRead: false,
              shieldedRecipients: true,
              shieldedReceiveAddress: true,
              signMessage: true,
              signAuth: true,
              contractCallPrivacy: true,
              watchAsset: true,
            },
          };

        case "dusk_profiles":
          return currentProfiles();

        case "dusk_requestProfiles": {
          authorized = true;
          emit("connect", { chainId });
          renderWalletPanel();
          const includeShielded = Boolean(params?.shieldedReceiveAddress);
          const profiles = currentProfiles(includeShielded);
          emit("profilesChanged", profiles);
          log(includeShielded ? "wallet approved profile + shielded address" : "wallet approved profile");
          return profiles;
        }

        case "dusk_requestShieldedAddress":
          log("wallet approved shielded receive address");
          return {
            address: "dusk1referenceshieldedreceiveaddress111111111111111111111111",
            profileId: `profile:${accountIndex}`,
            account: accounts[accountIndex],
            chainId,
          };

        case "dusk_chainId":
          return chainId;

        case "dusk_switchNetwork": {
          requireAuthorized();
          const next = Array.isArray(params) ? params[0] : params;
          const nextChainId = next?.chainId === "dusk:3" ? "dusk:3" : "dusk:2";
          chainId = nextChainId;
          networkName = chainId === "dusk:3" ? "Devnet" : "Testnet";
          nodeUrl =
            chainId === "dusk:3"
              ? "https://devnet.nodes.dusk.network"
              : "https://testnet.nodes.dusk.network";
          emit("chainChanged", chainId);
          emit("duskNodeChanged", { chainId, nodeUrl, networkName });
          renderWalletPanel();
          log(`wallet switched network -> ${chainId}`);
          return null;
        }

        case "dusk_getPublicBalance":
          requireAuthorized();
          return { ...balance };

        case "dusk_estimateGas":
          requireAuthorized();
          return { average: "1", max: "2", median: "1", min: "1" };

        case "dusk_sendTransaction":
          requireAuthorized();
          txCounter += 1;
          return { hash: `0xreference${String(txCounter).padStart(4, "0")}`, nonce: String(200 + txCounter) };

        case "dusk_watchAsset":
          requireAuthorized();
          return true;

        case "dusk_signMessage":
          requireAuthorized();
          return {
            account: accounts[accountIndex],
            origin: window.location.origin,
            chainId,
            messageHash: hexOf("message-hash"),
            messageLen: String(params?.message ?? "").length,
            signature: hexOf("message-signature"),
            payload: hexOf(params?.message ?? ""),
          };

        case "dusk_signAuth":
          requireAuthorized();
          return {
            account: accounts[accountIndex],
            origin: window.location.origin,
            chainId,
            nonce: String(params?.nonce ?? "nonce"),
            issuedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
            message: "Reference auth payload",
            signature: hexOf("auth-signature"),
            payload: hexOf("Reference auth payload"),
          };

        case "dusk_disconnect":
          authorized = false;
          emit("disconnect", { code: 4900, message: "Disconnected" });
          emit("profilesChanged", []);
          renderWalletPanel();
          log("wallet disconnected");
          return true;

        default:
          throw Object.assign(new Error(`Unsupported method: ${method}`), { code: 4200 });
      }
    },
    on,
    once(eventName, handler) {
      const wrapped = (payload) => {
        off(eventName, wrapped);
        handler(payload);
      };
      on(eventName, wrapped);
    },
    off,
    removeListener: off,
    removeAllListeners(eventName) {
      if (eventName) listeners.delete(eventName);
      else listeners.clear();
    },
    isConnected() {
      return true;
    },
  };

  window.addEventListener(DUSK_REQUEST_PROVIDER_EVENT, announce);

  return {
    info,
    provider,
    announce,
    rotateAccount() {
      accountIndex = accountIndex === 0 ? 1 : 0;
      if (authorized) emit("profilesChanged", currentProfiles());
      renderWalletPanel();
      log(`wallet rotated account -> ${accounts[accountIndex]}`);
    },
    switchChain() {
      chainId = chainId === "dusk:2" ? "dusk:3" : "dusk:2";
      networkName = chainId === "dusk:3" ? "Devnet" : "Testnet";
      nodeUrl =
        chainId === "dusk:3"
          ? "https://devnet.nodes.dusk.network"
          : "https://testnet.nodes.dusk.network";
      if (authorized) {
        emit("chainChanged", chainId);
        emit("duskNodeChanged", { chainId, nodeUrl, networkName });
      }
      renderWalletPanel();
      log(`wallet switched chain locally -> ${chainId}`);
    },
    disconnect() {
      authorized = false;
      emit("disconnect", { code: 4900, message: "Disconnected" });
      emit("profilesChanged", []);
      renderWalletPanel();
      log("wallet forced a disconnect");
    },
    snapshot() {
      return {
        authorized,
        account: authorized ? accounts[accountIndex] : null,
        chainId,
      };
    },
  };
}

const $ = (id) => document.getElementById(id);
const elWalletName = $("walletName");
const elWalletUuid = $("walletUuid");
const elWalletRdns = $("walletRdns");
const elWalletAuthorized = $("walletAuthorized");
const elWalletAccount = $("walletAccount");
const elWalletChain = $("walletChain");
const elSdkStatus = $("sdkStatus");
const elSdkProvider = $("sdkProvider");
const elSdkAccount = $("sdkAccount");
const elSdkName = $("sdkName");
const elSdkChain = $("sdkChain");
const elSdkBalance = $("sdkBalance");
const elProviderSummary = $("providerSummary");
const elLog = $("log");

function log(line) {
  const stamp = new Date().toLocaleTimeString();
  elLog.textContent = `[${stamp}] ${line}\n${elLog.textContent}`;
}

const fixture = createReferenceWallet();

function renderWalletPanel() {
  const state = fixture.snapshot();
  elWalletName.textContent = fixture.info.name;
  elWalletUuid.textContent = fixture.info.uuid;
  elWalletRdns.textContent = fixture.info.rdns;
  elWalletAuthorized.textContent = state.authorized ? "Yes" : "No";
  elWalletAccount.textContent = state.account ?? "-";
  elWalletChain.textContent = state.chainId;
}

const wallet = createDuskWallet({ storageKey: null });

let lastSessionKey = "";
function renderSdkPanel(state) {
  const installed = state.providers.length > 0;
  const connected = state.session.status === "connected";
  const net = state.session.status !== "disconnected" ? state.session.network : null;

  elSdkStatus.textContent = !installed
    ? "No provider discovered"
    : connected
      ? "Connected"
      : state.session.status === "locked"
        ? "Locked"
        : state.selectedProvider
          ? "Discovered"
          : "Choose provider";
  elSdkProvider.textContent = state.selectedProvider?.uuid ?? "-";
  const profile = connected ? state.session.profile : null;
  elSdkAccount.textContent = profile?.account ?? "-";
  elSdkName.textContent = profile?.name ?? "-"; // For display only.
  elSdkChain.textContent = net?.chainId ?? "-";
  elProviderSummary.textContent = state.providers.length
    ? `${state.providers[0].name} | ${state.providers[0].uuid} | ${state.providers[0].rdns}`
    : "-";

  const key = JSON.stringify([state.session.status, profile?.account ?? "", net?.chainId ?? "", net?.nodeUrl ?? ""]);
  if (key !== lastSessionKey) {
    lastSessionKey = key;
    log(
      `dapp observed session -> status=${state.session.status} account=${profile?.account ?? "-"} chain=${net?.chainId ?? "-"}`
    );
  }
}

wallet.subscribe((state) => {
  renderSdkPanel(state);
});

renderWalletPanel();
fixture.announce();
wallet.selectProvider(fixture.info.uuid);
renderSdkPanel(wallet.state);

$("btnAnnounce").addEventListener("click", () => {
  fixture.announce();
});

$("btnRotateAccount").addEventListener("click", () => {
  fixture.rotateAccount();
});

$("btnSwitchChain").addEventListener("click", () => {
  fixture.switchChain();
});

$("btnDisconnectWallet").addEventListener("click", () => {
  fixture.disconnect();
});

$("btnDiscover").addEventListener("click", () => {
  wallet.discoverProviders();
  log("dapp requested rediscovery");
});

$("btnConnect").addEventListener("click", async () => {
  const profiles = await wallet.connect();
  log(`dapp connected -> ${profiles.map((profile) => profile.account).join(", ")}`);
});

$("btnBalance").addEventListener("click", async () => {
  const balance = await wallet.getPublicBalance();
  elSdkBalance.textContent = `${balance.value} Lux`;
  log(`dapp read balance -> ${balance.value} Lux`);
});

$("btnDisconnect").addEventListener("click", async () => {
  await wallet.disconnect();
  log("dapp disconnected");
});
