import { defineDuskConnectButton } from "../../dist/ui.js";
import { createDuskWallet } from "../../dist/index.js";

defineDuskConnectButton();

const wallet = createDuskWallet();
const $ = id => document.getElementById(id);
$("connectBtn").wallet = wallet;
const picker = $("providerSelect");
picker.addEventListener("change", () => {
  if (picker.value) wallet.selectProvider(picker.value);
});

wallet.subscribe(({ providers, selectedProvider, session }) => {
  const count = providers.length;
  const account = session.profile?.account;
  const labels = { connected: "Connected", locked: "Locked", disconnected: "Not connected" };
  $("status").textContent = !count ? "No wallet discovered"
    : selectedProvider ? labels[session.status] : "Choose wallet";
  $("walletCount").textContent = count;
  $("providerName").textContent = selectedProvider?.name ?? "—";
  $("account").textContent = account?.length > 21 ? `${account.slice(0, 10)}…${account.slice(-8)}` : account ?? "—";
  $("chainId").textContent = session.network?.chainId ?? "—";

  const key = JSON.stringify(providers);
  if (picker.dataset.options !== key) {
    const prompt = count > 1 ? "Choose wallet" : count ? "Wallet auto-selected" : "No wallets found";
    picker.replaceChildren(new Option(prompt, ""),
      ...providers.map(p => new Option(`${p.name} (${p.rdns})`, p.uuid)));
    picker.dataset.options = key;
  }
  picker.value = selectedProvider?.uuid ?? "";
  picker.disabled = count < 2;
});

await wallet.refresh().catch(() => {});
