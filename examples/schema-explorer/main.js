import { defineDuskConnectButton } from "../../dist/ui.js";
import { createDuskApp, encodeDriverJson } from "../../dist/index.js";

defineDuskConnectButton();
const $ = id => document.getElementById(id);
const chains = { mainnet: "dusk:1", testnet: "dusk:2", devnet: "dusk:3" };
const BUNDLED_DRIVER_SHA256 = "8e414705a13359da1954533dffdacfbb481f6119bc1089c8827f088d386bb3a0";
const defaults = {
  network: "testnet",
  nodeUrl: "https://testnet.nodes.dusk.network",
  driverUrl: "./data_driver.wasm",
  contractId: "0x" + "0".repeat(64),
};
const query = new URLSearchParams(location.search);
const fields = {
  network: $("input-network"),
  nodeUrl: $("input-node"),
  driverUrl: $("input-driver"),
  contractId: $("input-contract"),
};
for (const [key, field] of Object.entries(fields)) {
  field.value = query.get(key) || defaults[key];
  if (!field.value) field.value = defaults[key];
}

function log(message) {
  const output = $("schemaLog");
  output.textContent = `[${new Date().toLocaleTimeString()}] ${message}\n` + output.textContent;
}

// Schema strings are untrusted. Only insert text nodes, including method names.
function element(tag, className, ...children) {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...children);
  return node;
}

function parameters(method) {
  const input = method?.input ?? method?.inputs ?? method?.args ?? method?.parameters;
  if (!input || ["()", "null", "unit"].includes(input)) return [];
  if (Array.isArray(input)) return input.map((p, i) => [p.name || `arg${i}`, p.type || p]);
  if (typeof input === "string" || input.type) return [["value", input.type || input]];
  return Object.entries(input);
}

function field(card, [name, type]) {
  const hint = typeof type === "string" ? type : JSON.stringify(type);
  const input = document.createElement("input");
  card.append(element("label", "inputRow", name, input, element("small", "", hint)));
  if (/[ui](8|16|32|64|128|size)/i.test(hint)) {
    input.type = "number";
    input.placeholder = "e.g. 42";
    return () => input.value ? BigInt(input.value) : null;
  }
  if (/bool/i.test(hint)) {
    input.type = "checkbox";
    return () => input.checked;
  }
  if (/str|address|hex|0x/i.test(hint)) {
    input.placeholder = /str/i.test(hint) ? "e.g. hello" : "0x...";
    return () => input.value;
  }
  input.placeholder = "JSON value";
  return () => {
    try {
      return JSON.parse(input.value || "null");
    } catch {
      return input.value;
    }
  };
}

function methodCard(name, method, contract) {
  // The bundled driver has no mutability flag. Let the caller choose the operation explicitly.
  const header = element("div", "methodHeader", element("span", "methodName", name));
  const card = element("div", "methodCard", header);
  const inputs = parameters(method).map(pair => [pair[0], field(card, pair)]);
  const call = element("button", "", "Call (read)");
  const send = element("button", "secondary", "Send (write)");
  card.append(element("div", "actions", call, send));
  call.onclick = () => run(true);
  send.onclick = () => run(false);

  async function run(read) {
    call.disabled = send.disabled = true;
    try {
      const values = inputs.map(([key, get]) => [key, get()]);
      const args = values.length > 1 ? Object.fromEntries(values) : values[0]?.[1] ?? null;
      log(`Calling ${name}(${encodeDriverJson(args)})`);
      if (read) {
        log(`✓ ${name} → ${encodeDriverJson(await contract.read(name, args))}`);
        return;
      }
      const tx = await contract.write(name, args, { amount: "0", deposit: "0", autoConnect: true });
      log(`${name} submitted · ${tx.hash}`);
      const receipt = await tx.wait({ timeoutMs: 60_000 });
      log(`${name} · ${receipt.status} ${receipt.error ?? receipt.reason ?? ""}`);
    } catch (error) {
      log(`✗ ${name} · ${error.message || error}`);
    } finally {
      call.disabled = send.disabled = false;
    }
  }
  return card;
}

function methods(schema) {
  if (schema.methods && typeof schema.methods === "object") return Object.entries(schema.methods);
  if (Array.isArray(schema.functions)) {
    return schema.functions.map(fn => [fn.name || fn.fn_name, fn]).filter(([name]) => name);
  }
  return Object.entries(schema).filter(([, value]) => value && typeof value === "object" && !Array.isArray(value));
}

let app;
async function loadSchema() {
  const { network, nodeUrl, driverUrl, contractId } = Object.fromEntries(
    Object.entries(fields).map(([key, input]) => [key, input.value.trim() || defaults[key]])
  );
  $("btn-apply").disabled = true;
  $("status").textContent = "Loading schema…";
  for (const id of ["contractInfo", "dynamicMethods", "rawSchema"]) $(id).replaceChildren();
  app?.destroy();
  try {
    app = createDuskApp({ nodeUrl });
    $("connectBtn").wallet = app.wallet;
    const contract = app.contract({
      contractId,
      driverUrl,
      ...(driverUrl === defaults.driverUrl ? { driverSha256: BUNDLED_DRIVER_SHA256 } : {}),
      chain: { chainId: chains[network] },
    });
    const schema = await contract.schema();
    const version = await contract.version();
    $("contractInfo").textContent = `${contractId} · ${version || "unknown version"}`;
    $("rawSchema").textContent = JSON.stringify(schema, null, 2);
    const cards = methods(schema).map(([name, method]) => methodCard(name, method, contract));
    if (cards.length) $("dynamicMethods").replaceChildren(...cards);
    else $("dynamicMethods").textContent = "No methods detected. Check the raw schema below.";
    $("status").textContent = "Schema loaded.";
    log("Schema explorer initialized");
  } catch (error) {
    $("status").textContent = "Failed to load schema.";
    log(`✗ ${error.message || error}`);
  } finally {
    $("btn-apply").disabled = false;
  }
}

$("btn-apply").onclick = loadSchema;
await loadSchema();
