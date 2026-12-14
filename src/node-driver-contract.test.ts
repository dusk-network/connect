/// <reference types="vite/client" />
import vm from "node:vm";
import driverUrl from "../examples/schema-explorer/data_driver.wasm?url&inline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDuskApp, createDuskContract } from "./contract.js";
import { createDriverCache, encodeDriverJson, fetchWasmDataDriver, loadWasmDataDriver, type DuskDataDriver } from "./driver.js";
import { createDuskNodeClient } from "./node.js";
import { createDuskWallet } from "./wallet.js";
import { hexToAccount } from "./values.js";
import {
  SAMPLE_ACCOUNT_HEX,
  SAMPLE_CONTRACT_ID,
  SAMPLE_TX_HASH,
  createMockProvider,
} from "./test/fixture.js";

const ACCT_0 = hexToAccount(SAMPLE_ACCOUNT_HEX);

function makeFakeRuesFrame(headers: [string, string][], bodyObj: unknown): ArrayBuffer {
  const enc = new TextEncoder();
  const hBytes = enc.encode(JSON.stringify(headers));
  const bBytes = enc.encode(JSON.stringify(bodyObj));
  const buf = new ArrayBuffer(4 + hBytes.length + bBytes.length);
  new DataView(buf).setUint32(0, hBytes.length, true);
  new Uint8Array(buf, 4, hBytes.length).set(hBytes);
  new Uint8Array(buf, 4 + hBytes.length).set(bBytes);
  return buf;
}

describe("node, driver cache, and contract/app architecture", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("node client validates immutable baseUrl, retries feeder, and parses lossless u64 balances & gas", async () => {
    expect(() => createDuskNodeClient({ baseUrl: "http://evil.com" })).toThrow(TypeError);

    let callCount = 0;
    const fetchMock = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/on/contracts:")) {
        callCount++;
        const headers = new Headers(init?.headers);
        if (callCount === 1) return new Response("missing feed", { status: 500 });
        expect(headers.get("Rusk-feeder")).toBe("true");
        return new Response(new Uint8Array([9, 8, 7]), { status: 200 });
      }
      if (url.endsWith("/status")) {
        return new Response('{"balance":18446744073709551615,"nonce":99}', { status: 200 });
      }
      if (url.endsWith("/on/blocks/gas-price")) {
        return new Response('{"average":1,"max":10,"median":2,"min":1}', { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const node = createDuskNodeClient({
      baseUrl: "https://testnet.nodes.dusk.network/",
      fetch: fetchMock as typeof fetch,
    });
    expect(node.baseUrl).toBe("https://testnet.nodes.dusk.network");

    const out = await node.contractCall(SAMPLE_CONTRACT_ID, "balance", new Uint8Array([1]));
    expect([...out]).toEqual([9, 8, 7]);

    const bal = await node.getPublicBalance(ACCT_0);
    expect(bal).toEqual({ value: "18446744073709551615", nonce: "99" });

    const gas = await node.getGasPrice({ maxTransactions: 50 });
    expect(gas).toEqual({ average: "1", max: "10", median: "2", min: "1" });

    for (const malformed of [
      '{"balance":1e9,"nonce":1}',
      '{"balance":12.5,"nonce":1}',
      '{"balance":1,"balance":2}',
      '{"balance":18446744073709551616}',
    ]) {
      const badNode = createDuskNodeClient({
        baseUrl: "https://testnet.nodes.dusk.network",
        fetch: vi.fn(async () => new Response(malformed, { status: 200 })) as typeof fetch,
      });
      await expect(badNode.getPublicBalance(ACCT_0)).rejects.toThrow();
    }
  });

  it("node.waitForTx returns discriminated receipts (executed, failed, timeout, unavailable) and respects AbortSignal", async () => {
    const node = createDuskNodeClient({
      baseUrl: "https://testnet.nodes.dusk.network",
      fetch: vi.fn(async () => new Response("", { status: 200 })) as typeof fetch,
    });

    // Unavailable when WebSocket missing
    vi.stubGlobal("WebSocket", undefined);
    await expect(node.waitForTx(SAMPLE_TX_HASH)).resolves.toMatchObject({
      status: "unavailable",
      hash: SAMPLE_TX_HASH,
    });

    // AbortSignal rejects immediately
    const ac = new AbortController();
    ac.abort(new Error("user-cancel"));
    await expect(node.waitForTx(SAMPLE_TX_HASH, { signal: ac.signal })).rejects.toThrow("user-cancel");

    // Mock WebSocket for executed & failed events
    class FakeWebSocket {
      static OPEN = 1;
      readyState = 1;
      binaryType = "arraybuffer";
      listeners = new Map<string, ((ev: any) => void)[]>();
      constructor(public url: string) {
        queueMicrotask(() => this.emit("message", { data: "session-123" }));
      }
      addEventListener(type: string, fn: (ev: any) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      emit(type: string, ev: any) {
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
      }
      send() {}
      close() {}
    }

    let lastWs: FakeWebSocket | null = null;
    vi.stubGlobal(
      "WebSocket",
      class extends FakeWebSocket {
        constructor(url: string) {
          super(url);
          lastWs = this;
        }
      }
    );

    const pExec = node.waitForTx(SAMPLE_TX_HASH, { timeoutMs: 5_000 });
    await new Promise((r) => setTimeout(r, 10));
    lastWs!.emit("message", {
      data: makeFakeRuesFrame(
        [
          ["content-location", `/on/transactions:${SAMPLE_TX_HASH}/Executed`],
          ["content-type", "application/json"],
        ],
        { err: null }
      ),
    });
    await expect(pExec).resolves.toMatchObject({ status: "executed", hash: SAMPLE_TX_HASH });

    const pFail = node.waitForTx(SAMPLE_TX_HASH, { timeoutMs: 5_000 });
    await new Promise((r) => setTimeout(r, 10));
    lastWs!.emit("message", {
      data: makeFakeRuesFrame(
        [
          ["content-location", `/on/transactions:${SAMPLE_TX_HASH}/Executed`],
          ["content-type", "application/json"],
        ],
        { err: "Out of gas" }
      ),
    });
    await expect(pFail).resolves.toMatchObject({
      status: "failed",
      hash: SAMPLE_TX_HASH,
      error: "Out of gas",
    });
  });

  it("verifies the actual driver before instantiation and isolates cache entries by pin", async () => {
    const url = "driver.wasm";
    const bytes = await (await globalThis.fetch(driverUrl)).arrayBuffer();
    const sha256 = "8e414705a13359da1954533dffdacfbb481f6119bc1089c8827f088d386bb3a0";
    const fetch = vi.fn(async () => new Response(bytes));
    const cache = createDriverCache();
    const instantiate = vi.spyOn(WebAssembly, "instantiate");
    const unpinned = await cache.get(url, { fetch });
    const correct = cache.get(url, { fetch, sha256 });
    expect(cache.get(url, { fetch, sha256: sha256.toUpperCase() })).toBe(correct);
    const pinned = await correct;
    expect(pinned).not.toBe(unpinned);
    expect(pinned.getVersion()).toBe(unpinned.getVersion());
    expect(pinned.getSchema()).toBeInstanceOf(Object);
    const input = pinned.encodeInputFn("past_total_supply", "42");
    expect([...input]).toEqual([42, 0, 0, 0, 0, 0, 0, 0]);
    expect(pinned.decodeInputFn("past_total_supply", input)).toBe(42);
    expect(pinned.decodeOutputFn("past_total_supply", input)).toBe("42");
    expect(() => pinned.encodeInputFn("no_fn", "null")).toThrow(/unknown fn/);
    for (const bad of [null, "", false, "f".repeat(63)]) {
      await expect(cache.get(url, { fetch, sha256: bad as string })).rejects.toThrow(TypeError);
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    for (let retry = 0; retry < 2; retry++) {
      await expect(cache.get(url, { fetch, sha256: "0".repeat(64) })).rejects.toThrow("SHA-256 mismatch");
    }
    expect(fetch).toHaveBeenCalledTimes(4);
    const invalid = { sha256: "f".repeat(64) };
    await expect(loadWasmDataDriver(bytes, invalid)).rejects.toThrow("SHA-256 mismatch");
    await expect(fetchWasmDataDriver(url, { ...invalid, fetch })).rejects.toThrow("SHA-256 mismatch");

    // Verify private copy TOCTOU safety and cross-realm ArrayBuffer digest handling (e.g. jsdom).
    const mutable = new Uint8Array(bytes.slice(0));
    const realDigest = crypto.subtle.digest.bind(crypto.subtle);
    const digestSpy = vi.spyOn(crypto.subtle, "digest").mockImplementationOnce(async (alg, data) => {
      mutable.fill(0);
      const raw = new Uint8Array(await realDigest(alg, data));
      return vm.runInNewContext(`new Uint8Array([${[...raw].join(",")}]).buffer`);
    });
    const isolated = await loadWasmDataDriver(mutable, { sha256 });
    isolated.init?.();
    expect(isolated.getVersion()).toBe(pinned.getVersion());
    digestSpy.mockRestore();

    expect(() =>
      createDuskContract({ contractId: SAMPLE_CONTRACT_ID, driver: pinned, driverSha256: sha256 })
    ).toThrow(TypeError);

    // Verify createDuskContract and createDuskApp.preloadDrivers enforce and reuse driverSha256.
    const app = createDuskApp({
      nodeUrl: "https://testnet.nodes.dusk.network",
      fetch,
      contracts: {
        pinned: { contractId: SAMPLE_CONTRACT_ID, driverUrl: url, driverSha256: sha256 },
      },
    });
    await app.preloadDrivers();
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(await app.contract("pinned").version()).toBe(pinned.getVersion());
    expect(await app.drivers.get(url, { fetch, sha256 })).toBeDefined();
    expect(fetch).toHaveBeenCalledTimes(6);
    await expect(
      createDuskContract({
        contractId: SAMPLE_CONTRACT_ID,
        driverUrl: url,
        driverSha256: "0".repeat(64),
        fetch,
      }).version()
    ).rejects.toThrow("SHA-256 mismatch");
    app.destroy();

    vi.stubGlobal("crypto", undefined);
    await expect(cache.get("other.wasm", { fetch, sha256 })).rejects.toThrow();
    expect(instantiate).toHaveBeenCalledTimes(4);
    expect(await cache.get(url, { fetch })).toBe(unpinned);
    expect(await cache.get(url, { fetch, sha256 })).toBe(pinned);
  });

  it("pins Bug #1 & Bug #2: driver cache evicts transient 503 failures and encodeDriverJson writes bare bigints", async () => {
    expect(encodeDriverJson({ amount: 18446744073709551615n, label: "123", items: [1n, 2] })).toBe(
      '{"amount":18446744073709551615,"label":"123","items":[1,2]}'
    );

    let attempts = 0;
    const fetchMock = vi.fn(async () => {
      attempts++;
      return new Response("gateway unavailable", { status: 503 });
    });
    const cache = createDriverCache();
    await expect(cache.get("https://example.com/d.wasm", { fetch: fetchMock as typeof fetch })).rejects.toThrow(
      "503"
    );
    // Retry MUST re-fetch (never pinned in cache after 503)!
    await expect(cache.get("https://example.com/d.wasm", { fetch: fetchMock as typeof fetch })).rejects.toThrow(
      "503"
    );
    expect(attempts).toBe(2);
  });

  it("createDuskApp keeps read node immutable across wallet switches and pins expected context on write", async () => {
    const fakeDriver: DuskDataDriver = {
      encodeInputFn: (_fn, json) => new TextEncoder().encode(json),
      decodeInputFn: () => null,
      decodeOutputFn: (_fn, bytes) => JSON.parse(new TextDecoder().decode(bytes)),
      decodeEvent: () => null,
      getSchema: () => ({ ok: true }),
      getVersion: () => "1.0.0",
    };

    const readUrls: string[] = [];
    const fetchMock = vi.fn(async (input: URL | RequestInfo) => {
      readUrls.push(String(input));
      return new Response(new TextEncoder().encode('{"ok":true}'), { status: 200 });
    });

    const ext = createMockProvider({
      uuid: "ext-1",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: { chainId: "dusk:2", nodeUrl: "https://testnet.nodes.dusk.network" },
      initialProfiles: [{ profileId: `account:0:${ACCT_0}`, account: ACCT_0 }],
      handler: (req) => {
        if (req.method === "dusk_sendTransaction") return { hash: SAMPLE_TX_HASH, nonce: "3" };
        return null;
      },
    });
    const wallet = createDuskWallet({ provider: ext.provider, autoRefresh: false });

    const app = createDuskApp({
      nodeUrl: "https://app-pinned.nodes.dusk.network",
      wallet,
      fetch: fetchMock as typeof fetch,
      contracts: {
        demo: {
          contractId: "AB".repeat(32), // Uppercase hex works!
          driver: fakeDriver,
        },
      },
    });

    // Wallet switches to Mainnet, but app.node MUST remain pinned to app-pinned.nodes.dusk.network!
    ext.setState({
      chainId: "dusk:1",
      node: { chainId: "dusk:1", nodeUrl: "https://nodes.dusk.network" },
    });
    ext.emit("chainChanged", "dusk:1");

    const demo = app.contract("demo");
    expect(demo.contractId).toBe(SAMPLE_CONTRACT_ID);
    await expect(demo.read("status", { amount: 5n })).resolves.toEqual({ ok: true });
    expect(readUrls[0]).toContain("https://app-pinned.nodes.dusk.network/on/contracts:");

    const handle = await demo.write("ping", { n: 1n });
    expect(handle.hash).toBe(SAMPLE_TX_HASH);
    expect(ext.calls.at(-1)?.expected).toEqual({ chainId: "dusk:1", account: ACCT_0 });

    // Partial or empty explicit expected merges with captured defaults (never wipes chainId or account!)
    await demo.write("ping", { n: 2n }, { expected: { account: ACCT_0 } });
    expect(ext.calls.at(-1)?.expected).toEqual({ chainId: "dusk:1", account: ACCT_0 });
    await demo.write("ping", { n: 3n }, { expected: {} });
    expect(ext.calls.at(-1)?.expected).toEqual({ chainId: "dusk:1", account: ACCT_0 });

    // Direct createDuskContract works standalone too
    const standalone = createDuskContract({ contractId: SAMPLE_CONTRACT_ID, driver: fakeDriver });
    expect(await standalone.version()).toBe("1.0.0");
    app.destroy();
    wallet.destroy();
  });

  it("blocks contract.write() dispatch if provider switches, disconnects, or autoConnect fails during prepare()", async () => {
    const ACCT_1 = hexToAccount(`0x${"22".repeat(96)}`);
    const profileA = { profileId: `account:0:${ACCT_0}`, account: ACCT_0 };
    const profileB = { profileId: `account:1:${ACCT_1}`, account: ACCT_1 };
    const net = { chainId: "dusk:2", nodeUrl: "https://testnet.nodes.dusk.network", networkName: "Testnet" };

    // Controlled async driver loader so we can mutate wallet state mid-prepare().
    let releaseDriver!: (d: DuskDataDriver) => void;
    const baseDriver: DuskDataDriver = {
      encodeInputFn: (_fn, json) => new TextEncoder().encode(json),
      decodeInputFn: () => null,
      decodeOutputFn: () => null,
      decodeEvent: () => null,
      getSchema: () => ({}),
      getVersion: () => "1.0.0",
    };
    const driverCache = {
      get: () =>
        new Promise<DuskDataDriver>((resolve) => {
          releaseDriver = resolve;
        }),
      clear: () => {},
    };

    // 1. Provider switches A -> B during prepare(), even when BOTH expose identical account & chain.
    const provA = createMockProvider({
      uuid: "prov-a",
      rdns: "wallet.a",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: net,
      initialProfiles: [profileA],
      handler: (req) => (req.method === "dusk_sendTransaction" ? { hash: SAMPLE_TX_HASH } : null),
    });
    const provB = createMockProvider({
      uuid: "prov-b",
      rdns: "wallet.b",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: net,
      initialProfiles: [profileA],
      handler: (req) => (req.method === "dusk_sendTransaction" ? { hash: SAMPLE_TX_HASH } : null),
    });
    const w1 = createDuskWallet({ providers: [provA.detail, provB.detail], autoRefresh: false, storageKey: null });
    w1.selectProvider("prov-a");
    const c1 = createDuskContract({
      contractId: SAMPLE_CONTRACT_ID,
      driverUrl: "https://example.com/driver.wasm",
      driverCache,
      wallet: w1,
    });
    const pSwitch = c1.write("ping");
    await Promise.resolve();
    w1.selectProvider("prov-b");
    releaseDriver(baseDriver);
    await expect(pSwitch).rejects.toMatchObject({ reason: "provider_changed", submission: "not_sent" });
    expect(provA.calls.filter((c) => c.method === "dusk_sendTransaction")).toHaveLength(0);
    expect(provB.calls.filter((c) => c.method === "dusk_sendTransaction")).toHaveLength(0);

    // 2. Wallet disconnects during prepare() -> never dispatches.
    const pDisc = c1.write("ping");
    await Promise.resolve();
    provB.setState({ isAuthorized: false, profiles: [] });
    provB.emit("disconnect");
    releaseDriver(baseDriver);
    await expect(pDisc).rejects.toMatchObject({ reason: "session_changed", submission: "not_sent" });
    expect(provB.calls.filter((c) => c.method === "dusk_sendTransaction")).toHaveLength(0);

    // 3. Account or chain changes during prepare() -> never dispatches.
    provB.setState({ isAuthorized: true, chainId: "dusk:2", node: net, profiles: [profileA] });
    provB.emit("profilesChanged", [profileA]);
    const pAcct = c1.write("ping");
    await Promise.resolve();
    provB.setState({ isAuthorized: true, chainId: "dusk:2", node: net, profiles: [profileB] });
    provB.emit("profilesChanged", [profileB]);
    releaseDriver(baseDriver);
    await expect(pAcct).rejects.toMatchObject({ reason: "context_changed", submission: "not_sent" });
    expect(provB.calls.filter((c) => c.method === "dusk_sendTransaction")).toHaveLength(0);

    const pChain = c1.write("ping");
    await Promise.resolve();
    provB.setState({
      isAuthorized: true,
      chainId: "dusk:1",
      node: { chainId: "dusk:1", nodeUrl: "https://nodes.dusk.network", networkName: "Mainnet" },
      profiles: [profileB],
    });
    provB.emit("chainChanged", "dusk:1");
    releaseDriver(baseDriver);
    await expect(pChain).rejects.toMatchObject({ reason: "context_changed", submission: "not_sent" });
    expect(provB.calls.filter((c) => c.method === "dusk_sendTransaction")).toHaveLength(0);

    // 3b. Continuity checks after ensureChain() catch provider switch, disconnect, and account switch!
    const mainnet = { chainId: "dusk:1", nodeUrl: "https://nodes.dusk.network", networkName: "Mainnet" };
    for (const mode of ["provider", "disconnect", "account"] as const) {
      const p1 = createMockProvider({
        uuid: "ens-a",
        rdns: "wallet.ensa",
        initialAuthorized: true,
        initialChainId: "dusk:2",
        initialNode: net,
        initialProfiles: [profileA],
        handler: (req) => {
          if (req.method === "dusk_switchNetwork") {
            if (mode === "account") {
              p1.setState({ isAuthorized: true, chainId: "dusk:1", node: mainnet, profiles: [profileB] });
              p1.emit("profilesChanged", [profileB]);
            }
            return mainnet;
          }
          if (req.method === "dusk_sendTransaction") return { hash: SAMPLE_TX_HASH };
          return null;
        },
      });
      const p2 = createMockProvider({
        uuid: "ens-b",
        rdns: "wallet.ensb",
        initialAuthorized: true,
        initialChainId: "dusk:1",
        initialNode: mainnet,
        initialProfiles: [profileA],
        handler: (req) => (req.method === "dusk_sendTransaction" ? { hash: SAMPLE_TX_HASH } : null),
      });
      const wEns = createDuskWallet({ providers: [p1.detail, p2.detail], autoRefresh: false, storageKey: null });
      wEns.selectProvider("ens-a");
      const cEns = createDuskContract({
        contractId: SAMPLE_CONTRACT_ID,
        driver: baseDriver,
        wallet: wEns,
        chain: { chainId: "dusk:1" },
      });
      if (mode === "provider") {
        const origEnsure = wEns.ensureChain.bind(wEns);
        const spy = vi.spyOn(wEns, "ensureChain").mockImplementationOnce(async (target) => {
          const res = await origEnsure(target);
          wEns.selectProvider("ens-b");
          return res;
        });
        await expect(cEns.write("ping")).rejects.toMatchObject({
          reason: "provider_changed",
          message: "Wallet provider changed while switching network",
        });
        spy.mockRestore();
      } else if (mode === "disconnect") {
        const origEnsure = wEns.ensureChain.bind(wEns);
        const spy = vi.spyOn(wEns, "ensureChain").mockImplementationOnce(async (target) => {
          const res = await origEnsure(target);
          p1.setState({ isAuthorized: false, profiles: [] });
          p1.emit("disconnect");
          return res;
        });
        await expect(cEns.write("ping")).rejects.toMatchObject({
          reason: "session_changed",
          message: "Wallet disconnected or locked while switching network",
        });
        spy.mockRestore();
      } else {
        await expect(cEns.write("ping")).rejects.toMatchObject({
          reason: "context_changed",
          message: "Connected wallet account changed while switching network",
        });
      }
      expect(p1.calls.filter((c) => c.method === "dusk_sendTransaction")).toHaveLength(0);
      expect(p2.calls.filter((c) => c.method === "dusk_sendTransaction")).toHaveLength(0);
      wEns.destroy();
    }

    // 4. autoConnect: true followed by unauthorized empty connect() -> rejects unauthorized, never dispatches.
    const unauth = createMockProvider({
      uuid: "prov-unauth",
      rdns: "wallet.unauth",
      handler: (req) => {
        if (req.method === "dusk_requestProfiles") return [];
        if (req.method === "dusk_sendTransaction") return { hash: SAMPLE_TX_HASH };
        return null;
      },
    });
    const w2 = createDuskWallet({ provider: unauth.provider, autoRefresh: false, storageKey: null });
    const c2 = createDuskContract({ contractId: SAMPLE_CONTRACT_ID, driver: baseDriver, wallet: w2 });
    await expect(c2.write("ping", undefined, { autoConnect: true })).rejects.toMatchObject({
      reason: "unauthorized",
      submission: "not_sent",
    });
    expect(unauth.calls.filter((c) => c.method === "dusk_sendTransaction")).toHaveLength(0);

    // 4b. Rejected ensureChain, invalid expected, and driver encoding failures ALL carry submission: "not_sent"
    const pSwitchReject = createMockProvider({
      uuid: "prov-sw-rej",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: net,
      initialProfiles: [profileA],
      handler: (req) => {
        if (req.method === "dusk_switchNetwork") throw { code: 4001, message: "User rejected switch" };
        if (req.method === "dusk_sendTransaction") return { hash: SAMPLE_TX_HASH };
        return null;
      },
    });
    const wPre = createDuskWallet({ provider: pSwitchReject.provider, autoRefresh: false, storageKey: null });
    const cSwitchFail = createDuskContract({
      contractId: SAMPLE_CONTRACT_ID,
      driver: {
        ...baseDriver,
        encodeInputFn: () => {
          throw new Error("bad driver encoding");
        },
      },
      wallet: wPre,
    });
    await expect(cSwitchFail.write("ping", undefined, { chain: { chainId: "dusk:1" } })).rejects.toMatchObject({
      reason: "user_rejected",
      submission: "not_sent",
    });
    for (const badExpected of [{ chainId: "invalid" }, null, false, 0, ""] as unknown[]) {
      await expect(
        cSwitchFail.write("ping", undefined, { expected: badExpected as never })
      ).rejects.toMatchObject({
        reason: "invalid_params",
        submission: "not_sent",
      });
    }
    await expect(cSwitchFail.write("ping")).rejects.toMatchObject({
      reason: "internal",
      submission: "not_sent",
    });
    expect(pSwitchReject.calls.filter((c) => c.method === "dusk_sendTransaction")).toHaveLength(0);
    wPre.destroy();

    // 5. Post-dispatch H1 continuity still preserves completed hash if provider switches after dispatch!
    let finishSend!: (v: unknown) => void;
    provA.setHandler((req) =>
      req.method === "dusk_sendTransaction"
        ? new Promise((r) => {
            finishSend = r;
          })
        : null
    );
    w1.selectProvider("prov-a");
    const cFast = createDuskContract({ contractId: SAMPLE_CONTRACT_ID, driver: baseDriver, wallet: w1 });
    const pSent = cFast.write("ping");
    await new Promise((r) => setTimeout(r, 0));
    w1.selectProvider("prov-b");
    finishSend({ hash: SAMPLE_TX_HASH, nonce: "7" });
    await expect(pSent).resolves.toMatchObject({ hash: SAMPLE_TX_HASH, nonce: "7" });

    w1.destroy();
    w2.destroy();
  });
});
