import { defineDuskConnectButton } from "../../dist/ui.js";
import { createDuskApp } from "../../dist/index.js";

defineDuskConnectButton();

const $ = (id) => document.getElementById(id);
const elOut = $("out");

function log(line) {
  if (!elOut) return;
  const prev = elOut.textContent || "";
  elOut.textContent = prev ? prev + "\n" + line : line;
}

function setText(id, text) {
  const el = $(id);
  if (!el) return;
  el.textContent = String(text ?? "");
}

function normalizeContractIdInput(s) {
  const raw = String(s ?? "").trim();
  if (!raw) throw new Error("Missing contractId");
  if (/^0x[0-9a-f]{64}$/i.test(raw)) return raw.toLowerCase();
  if (/^[0-9a-f]{64}$/i.test(raw)) return `0x${raw.toLowerCase()}`;
  throw new Error("Invalid contractId (expected 32-byte hex)");
}

function parseDrcPrincipal(s) {
  const raw = String(s ?? "").trim();
  if (!raw) throw new Error("Missing account");
  if (/^0x[0-9a-f]{64}$/i.test(raw)) return { Contract: raw.toLowerCase() };
  return { Account: raw };
}

function parseU64(s, { name = "value" } = {}) {
  const raw = String(s ?? "").trim();
  if (!raw) throw new Error(`Missing ${name}`);
  let n;
  try {
    n = BigInt(raw);
  } catch {
    throw new Error(`${name} must be a u64 decimal string`);
  }
  if (n < 0n || n > 18446744073709551615n) throw new Error(`${name} out of range for u64`);
  return n.toString();
}

// ----------------------------
// App setup
// ----------------------------

const qs = new URLSearchParams(window.location.search);
const DEFAULT_NODE_URL = String(qs.get("nodeUrl") || "https://testnet.nodes.dusk.network");
const DEFAULT_CHAIN_ID = "dusk:2";

// Cache-busting helps during local dev when browsers cache WASM aggressively.
const DRIVER_URL = "./data_driver.wasm?v=" + Date.now();

const dusk = createDuskApp({
  nodeUrl: DEFAULT_NODE_URL,
});

const wallet = dusk.wallet;

const connectBtn = $("connectBtn");
if (connectBtn) connectBtn.wallet = wallet;

// ----------------------------
// Wallet status
// ----------------------------

function renderStatus() {
  const st = wallet.state;
  const installed = st.providers.length > 0;
  const connected = st.session.status === "connected";
  const net = st.session.status !== "disconnected" ? st.session.network : null;
  setText("status", installed ? (connected ? "Connected" : "Installed") : "Not installed");
  setText("account", connected ? st.session.profile.account : "—");
  setText("chainId", net?.chainId || "—");
  setText("nodeUrl", net?.nodeUrl || DEFAULT_NODE_URL);
}

wallet.subscribe(() => renderStatus());
renderStatus();

// ----------------------------
// Token helpers
// ----------------------------

let token = null;
let tokenContractId = "";

function requireToken() {
  if (!token || !tokenContractId) throw new Error("Load a contract first");
  return token;
}

async function loadToken() {
  const cid = normalizeContractIdInput($("contractId")?.value);
  tokenContractId = cid;

  token = dusk.contract({
    contractId: cid,
    driverUrl: DRIVER_URL,
    chain: { chainId: DEFAULT_CHAIN_ID },
    defaultWrite: { autoConnect: true },
  });

  log(`Loaded contract: ${cid}`);
}

// ----------------------------
// UI actions
// ----------------------------

$("btnLoad")?.addEventListener("click", async () => {
  try {
    await loadToken();
  } catch (e) {
    log(`Error: ${e?.message ?? String(e)}`);
  }
});

$("btnWatch")?.addEventListener("click", async () => {
  try {
    await loadToken();
    const ok = await wallet.watchAsset({
      type: "DRC20",
      options: { contractId: tokenContractId },
    });
    log(`watchAsset: ${String(ok)}`);
  } catch (e) {
    log(`Error: ${e?.message ?? String(e)}`);
  }
});

$("btnMeta")?.addEventListener("click", async () => {
  try {
    await loadToken();
    const t = requireToken();
    const [name, symbol, decimals] = await Promise.all([
      t.read("name"),
      t.read("symbol"),
      t.read("decimals"),
    ]);
    log(`metadata: name=${name} symbol=${symbol} decimals=${decimals}`);
  } catch (e) {
    log(`Error: ${e?.message ?? String(e)}`);
  }
});

$("btnTransfer")?.addEventListener("click", async () => {
  try {
    await loadToken();
    const t = requireToken();
    const to = parseDrcPrincipal($("to")?.value);
    const amount = parseU64($("amount")?.value, { name: "amount" });

    const tx = await t.write("transfer", { to, amount });
    log(`transfer submitted: ${tx.hash}`);

    // Best-effort wait helper (doesn't throw on timeout).
    const receipt = await tx.wait({ timeoutMs: 90_000 }).catch(() => null);
    if (receipt) {
      log(`transfer receipt: status=${receipt.status}`);
      if (receipt.status === "failed") log(`transfer error: ${receipt.error}`);
    }
  } catch (e) {
    log(`Error: ${e?.message ?? String(e)}`);
  }
});

$("btnApprove")?.addEventListener("click", async () => {
  try {
    await loadToken();
    const t = requireToken();
    const spender = parseDrcPrincipal($("spender")?.value);
    const amount = parseU64($("approveAmount")?.value, { name: "allowance" });

    const tx = await t.write("approve", { spender, amount });
    log(`approve submitted: ${tx.hash}`);
  } catch (e) {
    log(`Error: ${e?.message ?? String(e)}`);
  }
});

$("btnApproveMax")?.addEventListener("click", async () => {
  try {
    await loadToken();
    const t = requireToken();
    const spender = parseDrcPrincipal($("spender")?.value);
    const tx = await t.write("approve", { spender, amount: "18446744073709551615" });
    log(`approve MAX submitted: ${tx.hash}`);
  } catch (e) {
    log(`Error: ${e?.message ?? String(e)}`);
  }
});
