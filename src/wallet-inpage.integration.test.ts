// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { createDuskWallet } from "./wallet.js";
import { hexToAccount } from "./values.js";
import { SAMPLE_ACCOUNT_HEX, SAMPLE_CONTRACT_ID } from "./test/fixture.js";

const INPAGE_PATH = resolve(import.meta.dirname, "../../wallet/src/inpage.js");
const HAS_SIBLING_WALLET = existsSync(INPAGE_PATH);
const ACCT_0 = hexToAccount(SAMPLE_ACCOUNT_HEX);

function loadRealInpageIntoWindow() {
  const source = readFileSync(INPAGE_PATH, "utf8");
  const posted: any[] = [];
  const listeners = new Map<string, Set<(ev: any) => void>>();
  let announcedDetail: any = null;

  const fakeWin = {
    location: { origin: "https://dapp.example" },
    addEventListener(type: string, fn: (ev: any) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (ev: any) => void) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event: any) {
      if (event?.type === "dusk:announceProvider") announcedDetail = event.detail;
      for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event);
      return true;
    },
    postMessage(data: any) {
      posted.push(data);
    },
  };

  vm.runInNewContext(source, {
    window: fakeWin,
    CustomEvent: class {
      type: string;
      detail: any;
      constructor(type: string, init: any = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    },
    crypto: globalThis.crypto,
    console,
    Date,
    Math,
    Promise,
    Set,
    Map,
    Array,
    ArrayBuffer,
    Uint8Array,
    Object,
    Reflect,
    Error,
    String,
    Boolean,
    Number,
  });

  const deliver = (data: any) => {
    for (const fn of [...(listeners.get("message") ?? [])]) {
      fn({ source: fakeWin, data });
    }
  };

  return { provider: announcedDetail.provider, info: announcedDetail.info, posted, deliver };
}

describe.skipIf(!HAS_SIBLING_WALLET)("real wallet/src/inpage.js end-to-end integration", () => {
  it("hydrates DuskWallet atomically on DUSK_PROVIDER_STATE, forwards expected, and honors disconnect=false", async () => {
    const { provider, posted, deliver } = loadRealInpageIntoWindow();
    const wallet = createDuskWallet({ provider, autoRefresh: false });

    const seenStatuses: string[] = [];
    wallet.subscribe((st) => seenStatuses.push(st.session.status));

    // 1. Port push DUSK_PROVIDER_STATE hydrates DuskWallet atomically in ONE transition (no locked flash or dupes) with zero RPCs!
    const p0 = { profileId: `account:0:${ACCT_0}`, account: ACCT_0, name: "alice.dusk" };
    deliver({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_PROVIDER_STATE",
      state: {
        isConnected: true,
        chainId: "dusk:2",
        nodeUrl: "https://testnet.nodes.dusk.network",
        networkName: "Testnet",
        profiles: [p0],
      },
    });

    expect(seenStatuses).toEqual(["disconnected", "connected"]);
    expect(wallet.state.session).toEqual({
      status: "connected",
      profile: p0,
      profiles: [p0],
      network: {
        chainId: "dusk:2",
        nodeUrl: "https://testnet.nodes.dusk.network",
        networkName: "Testnet",
      },
    });
    expect(posted.filter((m) => m.type === "DUSK_RPC_REQUEST")).toHaveLength(0);

    // 1b. Delayed dusk_chainId and dusk_profiles (carrying old dusk:2 response.state) arriving
    // AFTER a live switch to dusk:1 must NOT revert inpage.js OR DuskWallet back to dusk:2!
    const refreshPromise = wallet.refresh();
    const refreshReqs = posted.filter((m) => m.type === "DUSK_RPC_REQUEST");
    const capsReq = refreshReqs.find((m) => m.request.method === "dusk_getCapabilities")!;
    const profReq = refreshReqs.find((m) => m.request.method === "dusk_profiles")!;
    const chainReq = refreshReqs.find((m) => m.request.method === "dusk_chainId")!;

    // Real network switch to dusk:1 arrives FIRST, while all three refresh RPCs are still in flight.
    deliver({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_PROVIDER_EVENT",
      name: "chainChanged",
      data: "dusk:1",
    });
    deliver({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_PROVIDER_EVENT",
      name: "duskNodeChanged",
      data: { chainId: "dusk:1", nodeUrl: "https://nodes.dusk.network", networkName: "Mainnet" },
    });
    // Now delayed dusk_chainId, dusk_profiles (with old dusk:2 response.state), and capabilities arrive.
    deliver({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_RPC_RESPONSE",
      id: chainReq.id,
      response: { result: "dusk:2" },
    });
    deliver({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_RPC_RESPONSE",
      id: profReq.id,
      response: {
        result: [p0],
        state: {
          isConnected: true,
          chainId: "dusk:2",
          nodeUrl: "https://testnet.nodes.dusk.network",
          networkName: "Testnet",
          profiles: [p0],
        },
      },
    });
    deliver({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_RPC_RESPONSE",
      id: capsReq.id,
      response: { result: { provider: "dusk-wallet", chainId: "dusk:2", nodeUrl: "https://testnet.nodes.dusk.network" } },
    });
    await refreshPromise;
    expect(provider.chainId).toBe("dusk:1");
    expect(provider.node?.chainId).toBe("dusk:1");
    expect(wallet.state.session.status === "connected" && wallet.state.session.network?.chainId).toBe("dusk:1");
    expect(wallet.state.capabilities?.chainId).toBe("dusk:1");

    // 1c. A single DUSK_PROVIDER_STATE updating BOTH profile and network emits ONE atomic step.
    const ACCT_1 = hexToAccount(`0x${"22".repeat(96)}`);
    const p1 = { profileId: `account:1:${ACCT_1}`, account: ACCT_1 };
    const dualTransitions: Array<[string | null, string | null]> = [];
    const unsubDual = wallet.subscribe((st) =>
      dualTransitions.push([
        st.session.status === "connected" ? st.session.profile.account : null,
        st.session.status !== "disconnected" ? (st.session.network?.chainId ?? null) : null,
      ])
    );
    dualTransitions.length = 0;
    deliver({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_PROVIDER_STATE",
      state: {
        isConnected: true,
        chainId: "dusk:2",
        nodeUrl: "https://testnet.nodes.dusk.network",
        networkName: "Testnet",
        profiles: [p1],
      },
    });
    expect(dualTransitions).toEqual([[ACCT_1, "dusk:2"]]);
    unsubDual();

    // Restore p0 on dusk:2 for the sendTransaction assertion below
    deliver({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_PROVIDER_STATE",
      state: {
        isConnected: true,
        chainId: "dusk:2",
        nodeUrl: "https://testnet.nodes.dusk.network",
        networkName: "Testnet",
        profiles: [p0],
      },
    });

    // 2. sendTransaction forwards `expected` through real inpage.js onto the bridge message!
    const txPromise = wallet.sendTransaction({
      kind: "contract_call",
      privacy: "public",
      contractId: SAMPLE_CONTRACT_ID,
      fnName: "ping",
      expected: { chainId: "dusk:2", account: ACCT_0 },
    });
    const txReq = posted.filter((m) => m.type === "DUSK_RPC_REQUEST").at(-1);
    expect(txReq.request.expected).toEqual({ chainId: "dusk:2", account: ACCT_0 });
    deliver({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_RPC_RESPONSE",
      id: txReq.id,
      response: { result: { hash: "ab".repeat(32), nonce: "4" } },
    });
    await expect(txPromise).resolves.toEqual({ hash: "ab".repeat(32), nonce: "4" });

    // 3. disconnect returning false preserves session across both inpage.js and DuskWallet!
    const discPromise = wallet.disconnect();
    const discReq = posted.filter((m) => m.type === "DUSK_RPC_REQUEST").at(-1);
    deliver({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_RPC_RESPONSE",
      id: discReq.id,
      response: { result: false },
    });
    await expect(discPromise).resolves.toBe(false);
    expect(wallet.state.session.status).toBe("connected");

    // 4. connect() returning obsolete [p0] when response.state is newer ([p1] or unauthorized) honors response.state.
    deliver({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_PROVIDER_EVENT",
      name: "disconnect",
      data: { code: 4900, message: "Disconnected" },
    });
    const connUnauth = wallet.connect();
    const connReq1 = posted.filter((m) => m.type === "DUSK_RPC_REQUEST").at(-1);
    deliver({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_RPC_RESPONSE",
      id: connReq1.id,
      response: {
        result: [p0],
        state: { isConnected: false, chainId: null, nodeUrl: null, networkName: "", profiles: [] },
      },
    });
    await expect(connUnauth).resolves.toEqual([]);
    expect(wallet.state.session).toEqual({ status: "disconnected" });

    const connSwitched = wallet.connect();
    const connReq2 = posted.filter((m) => m.type === "DUSK_RPC_REQUEST").at(-1);
    deliver({
      target: "DUSK_WALLET_EXTENSION",
      walletId: "wallet.dusk.extension",
      type: "DUSK_RPC_RESPONSE",
      id: connReq2.id,
      response: {
        result: [p0],
        state: {
          isConnected: true,
          chainId: "dusk:2",
          nodeUrl: "https://testnet.nodes.dusk.network",
          networkName: "Testnet",
          profiles: [p1],
        },
      },
    });
    await expect(connSwitched).resolves.toEqual([p1]);
    expect(wallet.state.session.status === "connected" && wallet.state.session.profile.account).toBe(ACCT_1);
    wallet.destroy();
  });
});
