// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DUSK_SELECTED_PROVIDER_STORAGE_KEY,
  announceDuskProvider,
} from "./discovery.js";
import { DuskError, ERROR_CODES, isDuskError } from "./errors.js";
import type { DuskProvider, DuskNetwork, DuskProfile } from "./types.js";
import { createWebPopupProviderDetail } from "./popup/provider.js";
import { createDuskWallet } from "./wallet.js";
import { hexToAccount } from "./values.js";
import { SAMPLE_ACCOUNT_HEX, SAMPLE_CONTRACT_ID, createMockProvider } from "./test/fixture.js";

const ACCT_0 = hexToAccount(SAMPLE_ACCOUNT_HEX);
const ACCT_1 = hexToAccount(`0x${"22".repeat(96)}`);
const PROFILE_0 = { profileId: `account:0:${ACCT_0}`, account: ACCT_0, name: "alice.dusk" };
const PROFILE_1 = { profileId: `account:1:${ACCT_1}`, account: ACCT_1 };
const MAINNET = {
  chainId: "dusk:1",
  nodeUrl: "https://nodes.dusk.network",
  networkName: "Mainnet",
};
const TESTNET = {
  chainId: "dusk:2",
  nodeUrl: "https://testnet.nodes.dusk.network",
  networkName: "Testnet",
};

const PIN = { chainId: TESTNET.chainId, account: ACCT_0 };
const TRANSFER = { kind: "transfer", privacy: "public", to: ACCT_1, amount: "1" } as const;
const CALL = { kind: "contract_call", privacy: "public", contractId: SAMPLE_CONTRACT_ID, fnName: "ping" } as const;
const HASH = "ab".repeat(32);
const LOCAL = { chainId: "dusk:0", nodeUrl: "http://127.0.0.1:18181" };
const OLD = { ...LOCAL, nodeUrl: "http://127.0.0.1:8080", networkName: "Localnet" };
const DISCONNECTED = { status: "disconnected" };
const LOCKED = { status: "locked", network: TESTNET };
const connected = (profile: DuskProfile = PROFILE_0, network: DuskNetwork | null = TESTNET) =>
  ({ status: "connected", profiles: [profile], profile, network });
const webWallet = () => createMockProvider({ uuid: "web", transport: "web" });
const extension = (uuid = "ext") => createMockProvider({
  uuid, initialAuthorized: true, initialProfiles: [PROFILE_0],
  initialChainId: TESTNET.chainId, initialNode: TESTNET,
});
type Mock = ReturnType<typeof extension>;
const reason = (name: DuskError["reason"]) => (err: unknown) => isDuskError(err, name);
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function setup(ext = extension(), options: Parameters<typeof createDuskWallet>[0] = {}) {
  const wallet = createDuskWallet({ provider: ext.provider, autoRefresh: false, ...options });
  return { wallet, ext };
}

function reply(ext: Mock, responses: Record<string, unknown>) {
  ext.setHandler(({ method }) => responses[method] ?? null);
}

function publish(ext: Mock, node = TESTNET, profile: DuskProfile = PROFILE_0) {
  ext.setState({ isAuthorized: true, chainId: node.chainId, node, profiles: [profile] });
  ext.emit("chainChanged", node.chainId);
  ext.emit("duskNodeChanged", node);
  ext.emit("profilesChanged", [profile]);
}

function changeProfile(ext: Mock, profile: typeof PROFILE_1) {
  ext.setState({ isAuthorized: true, profiles: [profile] });
  ext.emit("profilesChanged", [profile]);
}

function remember(ext: Mock) {
  localStorage.setItem(DUSK_SELECTED_PROVIDER_STORAGE_KEY, JSON.stringify({ v: 1, rdns: ext.info.rdns }));
}

describe("provider selection and atomic snapshots", () => {
  beforeEach(() => localStorage.clear());

  it("hydrates an announced provider and publishes each atomic change once without polling", () => {
    const ext = createMockProvider({ uuid: "ext" });
    const wallet = createDuskWallet({ autoRefresh: false });
    announceDuskProvider(ext.detail);
    expect(wallet.state.selectedProvider?.uuid).toBe("ext");
    expect(wallet.state.session).toEqual(DISCONNECTED);
    const seen: unknown[] = [];
    wallet.subscribe(({ session }) => seen.push(session));
    publish(ext);
    ext.emit("connect", { chainId: TESTNET.chainId });
    expect(wallet.state.session).toEqual(connected());
    expect(ext.calls).toEqual([]);
    publish(ext, MAINNET, PROFILE_1);
    expect(seen).toEqual([DISCONNECTED, connected(), connected(PROFILE_1, MAINNET)]);
    ext.setState({ isAuthorized: false, profiles: [] });
    ext.emit("profilesChanged", [PROFILE_0]);
    expect(wallet.state.session).toEqual(DISCONNECTED);
    wallet.destroy();
  });

  it("deep freezes snapshots and skips listeners removed during notification", () => {
    const { ext, wallet } = setup();
    const snap = wallet.state;
    const s = snap.session;
    if (s.status !== "connected") throw Error("expected connected");
    for (const value of [snap, s, s.profile, s.profiles, s.network]) expect(Object.isFrozen(value)).toBe(true);
    const listener = vi.fn();
    wallet.subscribe(({ session }) => {
      if (session.status === "disconnected") unsubscribe();
    });
    const unsubscribe = wallet.subscribe(listener);
    expect(listener).toHaveBeenCalledTimes(1);
    ext.setState({ isAuthorized: false, profiles: [], chainId: null, node: null });
    ext.emit("disconnect");
    expect(listener).toHaveBeenCalledTimes(1);
    wallet.destroy();
  });

  it("prevents a reentrant update from delivering older snapshots", () => {
    const { ext, wallet } = setup(webWallet());
    const seen: unknown[] = [];
    wallet.subscribe(({ session }) => {
      if (session.status === "connected" && session.profile.account === ACCT_0) changeProfile(ext, PROFILE_1);
    });
    wallet.subscribe(({ session }) => seen.push(session));
    changeProfile(ext, PROFILE_0);
    expect(seen).toEqual([DISCONNECTED, connected(PROFILE_1, null)]);
    wallet.destroy();
  });

  it("defers discovery until requested and unregisters on destroy", () => {
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    const registrations = () => add.mock.calls.filter(([name]) => name === "dusk:announceProvider");
    const wallet = createDuskWallet({ autoDiscover: false, autoRefresh: false });
    expect(registrations()).toHaveLength(0);
    wallet.discoverProviders();
    expect(registrations()).toHaveLength(1);
    wallet.destroy();
    expect(remove).toHaveBeenCalledWith(...registrations()[0]!);
  });

  it("promotes a late extension, leaves ties unresolved and honors stored preferences", () => {
    const web = webWallet();
    const ext = createMockProvider({ uuid: "ext" });
    const opts = { providers: [web.detail], autoRefresh: false };
    const first = createDuskWallet(opts);
    expect(first.provider).toBe(web.provider);
    announceDuskProvider(ext.detail);
    expect(first.provider).toBe(ext.provider);
    announceDuskProvider(extension("other").detail);
    expect(first.state.selectedProvider).toBeNull();
    first.destroy();
    remember(ext);
    const next = createDuskWallet(opts);
    expect(next.state).toMatchObject({ selectedProvider: null, preferredProviderMissing: true });
    announceDuskProvider(ext.detail);
    expect(next.state).toMatchObject({ selectedProvider: ext.info, preferredProviderMissing: false });
    next.destroy();
  });

  it.each(["success", "rejected", "shielded", "preferred", "empty", "revoked"])(
    "holds selection until an interactive request settles (%s)", async mode => {
      const ext = extension();
      const web = webWallet();
      const saved = ["preferred", "empty", "revoked"].includes(mode);
      if (saved) remember(ext);
      const wallet = createDuskWallet({ providers: [web.detail], autoRefresh: false });
      const gate = Promise.withResolvers<unknown>();
      reply(web, { dusk_requestProfiles: gate.promise, dusk_requestShieldedAddress: gate.promise });
      const held = { preferredProviderMissing: saved, selectedProvider: saved ? null : web.info };
      expect(wallet.state).toMatchObject(held);
      const pending = mode === "shielded" ? wallet.requestShieldedAddress()
        : wallet.connect(saved ? { providerId: "web" } : {});
      announceDuskProvider(ext.detail);
      expect(wallet.state).toMatchObject(held);
      if (mode === "success") {
        web.setState({ isAuthorized: true, profiles: [PROFILE_0], chainId: TESTNET.chainId });
        gate.resolve([PROFILE_0]);
        await expect(pending).resolves.toEqual([PROFILE_0]);
      } else if (mode === "empty") {
        gate.resolve([]);
        await expect(pending).resolves.toEqual([]);
      } else if (mode === "revoked") {
        web.emit("disconnect");
        gate.resolve([PROFILE_0]);
        await expect(pending).rejects.toSatisfy(reason("session_changed"));
      } else {
        gate.reject({ code: 4001 });
        await expect(pending).rejects.toSatisfy(reason("user_rejected"));
      }
      expect(wallet.provider).toBe(mode === "success" ? web.provider : ext.provider);
      expect(wallet.state.preferredProviderMissing).toBe(false);
      expect(wallet.state.session.status).toBe("connected");
      wallet.destroy();
    }
  );

  it.each([true, false])("provisional rejection preserves selection and storage (connected %s)", async active => {
    const ext = active ? extension() : createMockProvider({ uuid: "ext" });
    const web = webWallet();
    const wallet = createDuskWallet({ providers: [web.detail], autoRefresh: false });
    announceDuskProvider(ext.detail);
    if (active) wallet.selectProvider("ext");
    const session = active ? connected() : DISCONNECTED;
    expect(wallet.provider).toBe(ext.provider);
    expect(wallet.state.session).toEqual(session);
    web.setHandler(() => { throw new DuskError("user_rejected", "cancelled"); });
    const connect = () => wallet.connect({ providerId: "web" });
    await expect(connect()).rejects.toSatisfy(reason("user_rejected"));
    expect(wallet.provider).toBe(ext.provider);
    expect(wallet.state.session).toEqual(session);
    const stored = localStorage.getItem(DUSK_SELECTED_PROVIDER_STORAGE_KEY);
    if (active) expect(stored).toContain(ext.info.rdns);
    else expect(stored).toBeNull();

    for (const change of ["session_changed", "provider_changed"] as const) {
      const gate = Promise.withResolvers<unknown>();
      reply(web, { dusk_requestProfiles: gate.promise });
      const pending = connect();
      if (change === "session_changed") web.emit("disconnect");
      else {
        wallet.selectProvider("web");
        wallet.selectProvider("ext");
      }
      gate.resolve([PROFILE_0]);
      await expect(pending).rejects.toSatisfy(reason(change));
      expect(wallet.state).toMatchObject({ selectedProvider: ext.info, session });
    }
    wallet.destroy();
  });

  it("never persists the synthetic direct provider or unmasks an unauthorized session", async () => {
    const { wallet, ext } = setup(webWallet());
    ext.setHandler(({ method, params }) => {
      if (method === "dusk_requestProfiles") {
        ext.setState({ isAuthorized: true, profiles: [PROFILE_0] });
        return [PROFILE_0];
      }
      if (method === "dusk_getPublicBalance") return { value: (params as any).account === ACCT_1 ? "999" : "111" };
    });
    await wallet.connect();
    expect(wallet.state.session.status).toBe("connected");
    expect(localStorage.getItem(DUSK_SELECTED_PROVIDER_STORAGE_KEY)).toBeNull();
    for (const arg of [[ACCT_1], ACCT_1, { account: ACCT_1 }]) {
      await expect(wallet.request("dusk_getPublicBalance", arg)).resolves.toEqual({ value: "999" });
    }
    ext.setState({ isAuthorized: false, profiles: [] });
    reply(ext, { dusk_requestProfiles: [] });
    await expect(wallet.connect()).resolves.toEqual([]);
    expect(wallet.state.session).toEqual(DISCONNECTED);
    wallet.destroy();
  });

  it("connect prefers live authorization, lock and profile changes but respects an explicit empty reply", async () => {
    const { wallet, ext } = setup(webWallet());
    reply(ext, { dusk_requestProfiles: [PROFILE_0] });
    await expect(wallet.connect()).resolves.toEqual([]);
    expect(wallet.state.session).toEqual(DISCONNECTED);
    const lock = wallet.connect();
    ext.setState({ isAuthorized: true, node: TESTNET, chainId: TESTNET.chainId, profiles: [] });
    ext.emit("connect", TESTNET);
    await expect(lock).resolves.toEqual([]);
    expect(wallet.state.session).toEqual(LOCKED);
    const seen: unknown[] = [];
    wallet.subscribe(({ session }) => seen.push(session));
    const updated = wallet.connect();
    changeProfile(ext, PROFILE_1);
    await expect(updated).resolves.toEqual([PROFILE_1]);
    expect(seen).toEqual([LOCKED, connected(PROFILE_1)]);
    reply(ext, { dusk_requestProfiles: [] });
    await expect(wallet.connect()).resolves.toEqual([]);
    expect(wallet.state.session).toEqual(LOCKED);
    wallet.destroy();
  });
});

describe("session and network races", () => {
  it.each([1, 2])("holds profile updates until all %i disconnects are declined", async count => {
    const { ext, wallet } = setup();
    expect(wallet.state.session).toEqual(connected());
    reply(ext, { dusk_disconnect: false });
    await expect(wallet.disconnect()).resolves.toBe(false);
    expect(wallet.state.session).toEqual(connected());

    const first = Promise.withResolvers<boolean>();
    const last = Promise.withResolvers<boolean>();
    reply(ext, { dusk_disconnect: first.promise });
    const pending = wallet.disconnect();
    changeProfile(ext, PROFILE_1);
    expect(wallet.state.session).toEqual(connected());
    reply(ext, { dusk_disconnect: last.promise });
    const overlap = count === 2 ? wallet.disconnect() : null;
    first.resolve(false);
    await expect(pending).resolves.toBe(false);
    if (overlap) {
      expect(wallet.state.session).toEqual(connected());
      last.resolve(false);
      await expect(overlap).resolves.toBe(false);
    }
    expect(wallet.state.session).toEqual(connected(PROFILE_1));
    wallet.destroy();
  });

  it.each(["event", "confirmed", "revoked"])("blocks stale shielded disclosure after %s", async mode => {
    const ext = webWallet();
    const { on, off, request } = ext.provider;
    const minimal: DuskProvider = { isDusk: true, request, on, off };
    const { wallet } = setup(ext, { provider: mode === "confirmed" ? minimal : ext.provider });
    const disclosed = { address: "3vShielded", account: ACCT_0, profileId: PROFILE_0.profileId };
    if (mode === "confirmed") {
      reply(ext, { dusk_requestProfiles: [PROFILE_0] });
      await wallet.connect();
    } else {
      // v0.4.1 allows first-time disclosure before the provider reports authorization.
      reply(ext, { dusk_requestShieldedAddress: disclosed });
      await expect(wallet.requestShieldedAddress()).resolves.toMatchObject(disclosed);
      expect(wallet.state.session.status).toBe("connected");
      ext.setState({ isAuthorized: true, profiles: [PROFILE_0] });
    }
    const gate = Promise.withResolvers<unknown>();
    reply(ext, { dusk_requestShieldedAddress: gate.promise, dusk_disconnect: true });
    const pending = wallet.requestShieldedAddress();
    if (mode === "confirmed") await expect(wallet.disconnect()).resolves.toBe(true);
    else {
      ext.setState({ isAuthorized: false, profiles: [] });
      if (mode === "event") ext.emit("disconnect");
    }
    gate.resolve(disclosed);
    await expect(pending).rejects.toSatisfy(reason("session_changed"));
    if (mode !== "revoked") expect(wallet.state.session).toEqual(DISCONNECTED);
    wallet.destroy();
  });

  it("discards queued events after a real disconnect without a synchronous auth property", async () => {
    const ext = webWallet();
    const { on, off, request } = ext.provider;
    const { wallet } = setup(ext, { provider: { isDusk: true, request, on, off } });
    reply(ext, { dusk_requestProfiles: [PROFILE_0], dusk_disconnect: false });
    await wallet.connect();
    const pending = wallet.disconnect();
    ext.emit("profilesChanged", [PROFILE_1]);
    ext.emit("disconnect");
    await expect(pending).resolves.toBe(false);
    expect(wallet.state.session).toEqual(DISCONNECTED);
    await expect(wallet.sendTransaction({ ...TRANSFER, expected: PIN })).rejects.toMatchObject({
      reason: "context_changed", submission: "not_sent",
    });
    wallet.destroy();
  });

  it.each([false, true])("protects fresh profiles during a stale refresh (network changed %s)", async both => {
    const { ext, wallet } = setup();
    const gate = Promise.withResolvers<unknown>();
    reply(ext, {
      dusk_profiles: gate.promise, dusk_chainId: TESTNET.chainId,
      dusk_getCapabilities: { provider: "dusk", ...TESTNET },
    });
    const pending = wallet.refresh();
    if (both) publish(ext, MAINNET, PROFILE_1);
    else changeProfile(ext, PROFILE_1);
    const network = both ? MAINNET : TESTNET;
    expect(wallet.state.session).toEqual(connected(PROFILE_1, network));
    gate.resolve([PROFILE_0]);
    expect((await pending).session).toEqual(connected(PROFILE_1, network));
    expect(wallet.state.session).toEqual(connected(PROFILE_1, network));
    expect(wallet.state.capabilities).toMatchObject(network);
    wallet.destroy();
  });

  it("keeps an eventless network switch over a delayed startup refresh", async () => {
    const ext = extension();
    ext.setState({ node: null });
    const gate = Promise.withResolvers<unknown>();
    ext.setHandler(({ method }) => {
      if (method === "dusk_chainId") return gate.promise;
      if (method === "dusk_profiles") return [PROFILE_0];
      if (method === "dusk_switchNetwork") {
        ext.setState({ chainId: MAINNET.chainId });
        return MAINNET;
      }
    });
    const { wallet } = setup(ext, { autoRefresh: true });
    await wallet.ensureChain({ chainId: MAINNET.chainId });
    gate.resolve(TESTNET.chainId);
    await tick();
    expect(wallet.state.session).toEqual(connected(PROFILE_0, MAINNET));
    wallet.destroy();
  });

  it.each(["refresh", "getCapabilities", "connect"] as const)("reconciles delayed %s capabilities", async action => {
    const { ext, wallet } = setup(action === "connect" ? webWallet() : extension());
    if (action !== "connect") {
      await wallet.refresh();
      expect(wallet.state.capabilities).toMatchObject(TESTNET);
    }
    const gate = Promise.withResolvers<unknown>();
    reply(ext, {
      dusk_getCapabilities: gate.promise, dusk_profiles: [PROFILE_0],
      dusk_chainId: TESTNET.chainId, dusk_requestProfiles: [PROFILE_0],
    });
    const pending = wallet[action]();
    if (action === "connect") {
      ext.setState({ isAuthorized: true, chainId: TESTNET.chainId, node: TESTNET, profiles: [PROFILE_0] });
      await pending;
    }
    publish(ext, MAINNET);
    if (action !== "connect") expect(wallet.state.capabilities).toMatchObject(MAINNET);
    gate.resolve({ provider: "dusk", ...TESTNET });
    const result = await pending;
    if (action === "getCapabilities") expect(result).toMatchObject(MAINNET);
    if (action === "connect") await tick();
    expect(wallet.state.capabilities).toMatchObject(MAINNET);
    wallet.destroy();
  });

  it("rejects unconfirmed and stale switches, accepts verified changes and updates node/profile atomically", async () => {
    const { ext, wallet } = setup();
    const switchChain = () => wallet.ensureChain({ chainId: MAINNET.chainId });
    reply(ext, { dusk_switchNetwork: true, dusk_chainId: TESTNET.chainId });
    await expect(switchChain()).rejects.toSatisfy(reason("network_changed"));
    const truthful = switchChain();
    ext.setState({ chainId: MAINNET.chainId, node: MAINNET });
    await expect(truthful).resolves.toEqual(MAINNET);
    publish(ext);
    const gate = Promise.withResolvers<unknown>();
    reply(ext, { dusk_switchNetwork: gate.promise, dusk_chainId: TESTNET.chainId });
    const stale = switchChain();
    publish(ext, MAINNET);
    publish(ext);
    gate.resolve(MAINNET);
    await expect(stale).rejects.toSatisfy(reason("network_changed"));
    expect(wallet.state.session).toEqual(connected());

    const node = { ...TESTNET, nodeUrl: LOCAL.nodeUrl };
    const seen: unknown[] = [];
    wallet.subscribe(({ session }) => seen.push(session));
    ext.setState({ node, profiles: [PROFILE_1] });
    ext.emit("duskNodeChanged", node);
    ext.emit("profilesChanged", [PROFILE_1]);
    expect(seen).toEqual([connected(), connected(PROFILE_1, node)]);
    wallet.destroy();
  });

  it.each(["legacy", "live", "switch", "missing"])("retains a same-chain node across reads (%s)", async mode => {
    const ext = extension();
    ext.setState({ chainId: LOCAL.chainId, node: ["live", "switch"].includes(mode) ? OLD : null });
    const { wallet } = setup(ext);
    ext.setHandler(({ method }) => {
      if (method === "dusk_switchNetwork") {
        if (mode === "legacy") return true;
        ext.emit("duskNodeChanged", LOCAL);
      }
      if (method === "dusk_getCapabilities" && mode === "legacy") return { provider: "dusk", ...LOCAL };
      if (method === "dusk_profiles") return [PROFILE_1];
      if (method === "dusk_chainId") return LOCAL.chainId;
      return null;
    });
    if (mode === "legacy" || mode === "switch") {
      await expect(wallet.ensureChain({ nodeUrl: LOCAL.nodeUrl + "/" })).resolves.toEqual(LOCAL);
      ext.emit("profilesChanged", [PROFILE_1]);
      expect(wallet.state.session).toMatchObject({ network: LOCAL });
    } else ext.emit("duskNodeChanged", { ...LOCAL, nodeUrl: LOCAL.nodeUrl + "/" });
    await wallet.refresh();
    expect(wallet.state.session).toEqual(connected(PROFILE_1, LOCAL));
    reply(ext, { dusk_profiles: [], dusk_chainId: LOCAL.chainId });
    await wallet.refresh();
    expect(wallet.state.session).toEqual({ status: "locked", network: LOCAL });
    wallet.destroy();
  });
});

describe("wallet RPCs", () => {
  it.each([true, false])("normalizes node fallbacks through both APIs (HTTP success %s)", async ok => {
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (!ok) return new Response("boom", { status: 500 });
      if (url.endsWith("/status")) return new Response('{"balance":18446744073709551615,"nonce":7}');
      if (url.endsWith("/on/blocks/gas-price")) return Response.json({ average: 1, max: 5, median: 2, min: 1 });
      throw Error("unexpected request");
    });
    const { ext, wallet } = setup(extension(), {
      nodeUrl: TESTNET.nodeUrl,
      expectedChainId: TESTNET.chainId,
      fetch,
    });
    ext.setHandler(() => {
      throw new DuskError("unsupported", "unsupported", { code: ERROR_CODES.UNSUPPORTED });
    });
    for (const raw of [false, true]) {
      const balance = raw ? wallet.request("dusk_getPublicBalance") : wallet.getPublicBalance();
      const gas = raw ? wallet.request("dusk_estimateGas") : wallet.estimateGas();
      if (ok) {
        await expect(balance).resolves.toEqual({ value: "18446744073709551615", nonce: "7" });
        await expect(gas).resolves.toEqual({ average: "1", max: "5", median: "2", min: "1" });
      } else {
        await expect(balance).rejects.toSatisfy(reason("internal"));
        await expect(gas).rejects.toSatisfy(reason("internal"));
      }
    }
    publish(ext, MAINNET);
    await expect(wallet.getPublicBalance()).rejects.toSatisfy(reason("disconnected"));
    expect(fetch).toHaveBeenCalledTimes(4);
    wallet.destroy();
  });

  it("filters and freezes advertised methods, limits and features", async () => {
    const { ext, wallet } = setup();
    reply(ext, {
      dusk_getCapabilities: {
        provider: "test",
        walletVersion: " 1 ",
        methods: [123, "dusk_signAuth"],
        txKinds: ["transfer", "unknown", "contract_call"],
        limits: { maxMemoBytes: 512, maxFnNameChars: "64" },
        features: { signMessage: false, signAuth: 1, signTypedDataVersions: [1, "2"] },
      },
    });
    const caps = await wallet.getCapabilities();
    expect(caps).toEqual({
      provider: "test",
      walletVersion: "1",
      methods: ["dusk_signAuth"],
      txKinds: ["transfer", "contract_call"],
      limits: { maxMemoBytes: 512 },
      features: { signMessage: false, signTypedDataVersions: [1] },
    });
    expect(wallet.state.capabilities).toBe(caps);
    for (const value of [
      caps,
      caps.methods,
      caps.txKinds,
      caps.limits,
      caps.features,
      caps.features?.signTypedDataVersions,
    ]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    wallet.destroy();
  });

  it("fails closed on unreadable balance and gas fields", async () => {
    const { ext, wallet } = setup();
    for (const value of [
      null,
      {},
      { value: undefined },
      { value: "bad" },
      { value: "-1" },
      { value: "1.5" },
    ]) {
      reply(ext, { dusk_getPublicBalance: value });
      await expect(wallet.getPublicBalance()).rejects.toSatisfy(reason("internal"));
    }
    for (const gas of [
      null,
      {},
      { average: "1", max: "bad", median: "1", min: "1" },
      { average: -1 },
    ]) {
      reply(ext, { dusk_estimateGas: gas });
      await expect(wallet.estimateGas()).rejects.toSatisfy(reason("internal"));
    }
    wallet.destroy();
  });

  it("coalesces reads, discloses shielded addresses, and normalizes typed parameters", async () => {
    const { ext, wallet } = setup(extension(), { providerReadTimeoutMs: 30 });
    const signature = (signature: string) => ({ signature, account: ACCT_0 });
    const address = "shielded-addr-0";
    reply(ext, {
      dusk_profiles: [PROFILE_0],
      dusk_chainId: TESTNET.chainId,
      dusk_getCapabilities: { provider: "dusk" },
      dusk_requestShieldedAddress: { address, ...PIN, profileId: PROFILE_0.profileId },
      dusk_signMessage: signature("0xsig"),
      dusk_signTypedData: signature("0xtdsig"),
      dusk_signAuth: signature("0xauthsig"),
      dusk_watchAsset: true,
      dusk_openPaymentLink: true,
    });
    await Promise.all([wallet.refresh(), wallet.refresh()]);
    expect(ext.calls.filter(c => c.method === "dusk_profiles")).toHaveLength(1);
    expect((await wallet.requestShieldedAddress()).address).toBe(address);
    expect(wallet.state.session).toMatchObject({ profile: { shieldedAddress: address } });
    const mail = {
      domain: { name: "Demo" },
      primaryType: "Mail",
      message: { body: "hi" },
      types: { Mail: [{ name: "body", type: "string" }] },
    };
    for (const pin of [{ expected: PIN }, {}]) {
      const message = new Uint8Array([0x68, 0x69]);
      await expect(wallet.signMessage({ message, ...pin })).resolves.toEqual(signature("0xsig"));
      await expect(wallet.signTypedData({ ...mail, ...pin })).resolves.toEqual(signature("0xtdsig"));
      await expect(wallet.signAuth({ nonce: "n1", ...pin })).resolves.toEqual(signature("0xauthsig"));
      expect(ext.calls.slice(-3)).toEqual([
        { method: "dusk_signMessage", params: { message: "0x6869" }, expected: PIN },
        { method: "dusk_signTypedData", params: mail, expected: PIN },
        { method: "dusk_signAuth", params: { nonce: "n1" }, expected: PIN },
      ]);
    }
    const asset = { contractId: "AB".repeat(32), symbol: "TKN", tokenId: 7n };
    await expect(wallet.watchAsset({ type: "DRC20", options: asset })).resolves.toBe(true);
    expect(ext.calls.at(-1)?.params).toMatchObject({
      type: "DRC20", options: { contractId: SAMPLE_CONTRACT_ID, tokenId: "7" },
    });
    await expect(wallet.openPaymentLink({ link: "https://wallet.dusk.network/send" })).resolves.toBe(true);
    ext.setHandler(() => {
      throw new Error("wrapped", { cause: new DuskError("user_rejected", "denied") });
    });
    await expect(wallet.signAuth({ nonce: "n1" })).rejects.toSatisfy(reason("user_rejected"));
    ext.setHandler(() => new Promise(() => {}));
    await expect(wallet.getCapabilities()).rejects.toSatisfy(reason("timeout"));
    await expect(wallet.disconnect()).rejects.toSatisfy(reason("timeout"));
    wallet.destroy();
  });

  it.each(["dusk_signMessage", "dusk_signAuth", "dusk_signTypedData"])(
    "enforces and strips nested wire pins on %s", async method => {
      const { ext, wallet } = setup();
      const params = { payload: "opaque" };
      for (const expected of [false, null, 0, ""]) {
        await expect(wallet.request(method, { ...params, expected })).rejects.toSatisfy(reason("invalid_params"));
      }
      await expect(wallet.request(method, { ...params, expected: { account: ACCT_1 } }, PIN))
        .rejects.toSatisfy(reason("invalid_params"));
      expect(ext.calls).toEqual([]);
      await wallet.request(method, { ...params, expected: { account: ACCT_0 } }, { chainId: PIN.chainId });
      expect(ext.calls).toEqual([{ method, params, expected: PIN }]);
      wallet.destroy();
    }
  );

  it("allows only matching chain-only pins while locked and rejects all pins while disconnected", async () => {
    const { ext, wallet } = setup(webWallet());
    reply(ext, { dusk_signMessage: { signature: "0xaa", account: ACCT_0 } });
    const sign = (expected: Partial<typeof PIN>) => wallet.signMessage({ message: "hi", expected });
    for (const chainId of [TESTNET.chainId, MAINNET.chainId]) {
      await expect(sign({ chainId })).rejects.toSatisfy(reason("context_changed"));
      await expect(sign({ account: ACCT_0 })).rejects.toSatisfy(reason("context_changed"));
      expect(ext.calls).toHaveLength(0);
      ext.setState({ isAuthorized: true, node: TESTNET, chainId: TESTNET.chainId });
      ext.emit("connect", TESTNET);
      expect(wallet.state.session).toEqual(LOCKED);
    }
    await expect(sign({ chainId: TESTNET.chainId })).resolves.toMatchObject({ signature: "0xaa" });
    wallet.destroy();
  });
});

describe("send safety", () => {
  it.each(["typed", "request"])("exhaustive pre/post-dispatch send errors (%s)", async api => {
    const { ext, wallet } = setup();
    const proven = new Set(["user_rejected", "unauthorized", "unsupported", "invalid_params",
      "request_pending", "context_changed", "popup_blocked", "popup_blocked_cancelled", "not_installed"]);
    const reasons = [...proven, "internal", "timeout", "session_changed", "provider_changed",
      "network_changed", "disconnected", "outcome_unknown"] as DuskError["reason"][];
    const safeCodes = [4001, 4100, 4200, -32601, -32602, -32002];
    const codes = [...safeCodes, 4900, 4901, -32603, undefined];
    const sentValues = [false, true, undefined, "unknown"];
    const markers = {
      none: {}, notSent: { submission: "not_sent" }, unknown: { submission: "unknown" },
      nested: { cause: { reason: "outcome_unknown" } },
      wire: { cause: { data: { reason: "outcome_unknown" } } },
      engine: { cause: { data: { sent: "unknown", hash: HASH } } },
      wrapped: { cause: { submission: "unknown" } },
    } as const;
    let failure: DuskError;
    ext.setHandler(() => { throw failure; });
    for (const dispatched of [false, true]) {
      // A throwing input accessor exercises the public pre-dispatch path with the same error.
      const params = dispatched ? TRANSFER : {
        ...TRANSFER,
        get expected(): never { throw failure; },
      };
      for (const reason of reasons) {
        for (const code of codes) {
          for (const sent of sentValues) {
            for (const [marker, options] of Object.entries(markers)) {
              failure = new DuskError(reason, "failure", { ...options, data: { sent }, ...(code && { code }) });
              const uncertain = reason === "outcome_unknown" || sent === "unknown" ||
                (marker !== "none" && marker !== "notSent");
              const safe = !uncertain && (!dispatched || marker === "notSent" || sent === false ||
                proven.has(reason) || (code !== undefined && safeCodes.includes(code)));
              const pending = api === "typed" ? wallet.sendTransaction(params) : wallet.request("dusk_sendTransaction", params);
              const error = await pending.catch(err => err) as DuskError;
              const label = JSON.stringify({ dispatched, reason, code, sent, marker });
              expect(isDuskError(error, safe ? reason : "outcome_unknown"), label).toBe(true);
              expect(error.submission, label).toBe(safe ? "not_sent" : "unknown");
              expect(error.code, label).toBe(safe ? code : 4900);
              if (marker === "engine") expect(error.data, label).toMatchObject({ hash: HASH });
            }
          }
        }
      }
      expect(ext.calls).toHaveLength(dispatched ? reasons.length * codes.length * sentValues.length * Object.keys(markers).length : 0);
    }
    wallet.destroy();
  });

  it.each(["typed", "request"])("preserves wire errors and hashes only from uncertain hops (%s)", async api => {
    const { ext, wallet } = setup();
    const send = () => api === "typed" ? wallet.sendTransaction(TRANSFER) : wallet.request("dusk_sendTransaction", TRANSFER);
    for (const [err, expected] of [
      [{ code: 4001 }, "user_rejected"], [{ code: 4100 }, "unauthorized"],
      [{ code: -32603, data: { sent: false } }, "internal"],
      [new Error("wrapper", { cause: new DuskError("context_changed", "shifted", { code: 4900 }) }), "context_changed"],
    ] as const) {
      ext.setHandler(() => { throw err; });
      await expect(send()).rejects.toSatisfy(e => isDuskError(e, expected) && e.submission === "not_sent");
    }
    const outer = { code: 4100, data: { hash: "ee".repeat(32) } };
    const engine = { code: -32603, data: { sent: "unknown", hash: HASH } };
    for (const [err, hash] of [
      [{ code: 4900 }, undefined], [engine, HASH], [{ ...outer, cause: engine }, HASH],
      [{ ...outer, cause: { data: { sent: "unknown" } } }, undefined],
      [{ name: "DuskError", code: 4100, reason: "unauthorized", submission: "unknown" }, undefined],
      [{ code: 4900, data: { reason: "outcome_unknown", sent: "unknown", hash: HASH },
        cause: new DuskError("user_rejected", "denied", { code: 4001 }) }, HASH],
    ]) {
      ext.setHandler(() => { throw err; });
      await expect(send()).rejects.toSatisfy(e =>
        isDuskError(e, "outcome_unknown") && e.submission === "unknown" && (e.data as any).hash === hash);
    }
    expect(ext.calls.every(call => call.expected?.chainId === PIN.chainId && call.expected.account === PIN.account)).toBe(true);
    for (const hash of ["invalid", "", undefined]) {
      ext.setHandler(() => ({ hash }));
      await expect(send()).rejects.toSatisfy(e => isDuskError(e, "outcome_unknown") && e.submission === "unknown");
    }
    ext.setHandler(() => ({ hash: HASH, nonce: { toString: null }, nullifiers: ["ok", { toString: null }] }));
    await expect(send()).resolves.toStrictEqual({ hash: HASH });
    ext.setHandler(() => ({ hash: HASH, get nonce() { throw Error("unavailable"); } }));
    await expect(send()).resolves.toStrictEqual({ hash: HASH });
    wallet.destroy();
  });

  it("merges context pins and rejects malformed, mismatched and conflicting pins with zero sends", async () => {
    const { ext, wallet } = setup();
    reply(ext, { dusk_sendTransaction: { hash: HASH } });
    const raw = (expected: unknown, arg?: Partial<typeof PIN>) =>
      wallet.request("dusk_sendTransaction", { ...TRANSFER, expected }, arg);
    const invalid = { reason: "invalid_params", submission: "not_sent" };
    const changed = { reason: "context_changed", submission: "not_sent" };
    await expect(wallet.sendTransaction({ ...CALL, expected: { ...PIN, chainId: "dusk:1" } })).rejects.toMatchObject(changed);
    await expect(raw({ chainId: "dusk:1" })).rejects.toMatchObject(changed);
    await expect(raw({ account: ACCT_1 })).rejects.toMatchObject(changed);
    await expect(raw({ account: ACCT_1 }, PIN)).rejects.toMatchObject(invalid);
    await expect(raw({ chainId: "dusk:1" }, PIN)).rejects.toMatchObject(invalid);
    for (const value of [{ chainId: "bad" }, { account: "" }, [], null, false, 0, ""]) {
      const expected = value as never;
      await expect(wallet.sendTransaction({ ...TRANSFER, expected })).rejects.toMatchObject(invalid);
      await expect(raw(expected)).rejects.toMatchObject(invalid);
      await expect(wallet.request("dusk_sendTransaction", TRANSFER, expected)).rejects.toMatchObject(invalid);
    }
    await expect(wallet.sendTransaction({ ...TRANSFER, amount: "-1" })).rejects.toMatchObject(invalid);
    expect(ext.calls).toHaveLength(0);
    await expect(wallet.sendTransaction({ ...CALL, expected: PIN })).resolves.toEqual({ hash: HASH });
    await raw(PIN);
    await raw({ chainId: "DUSK:2" }, { account: ACCT_0 });
    expect(ext.calls).toEqual([CALL, TRANSFER, TRANSFER].map(params => ({
      method: "dusk_sendTransaction", expected: PIN, params,
    })));
    wallet.destroy();
  });

  it("checks transaction fields before dispatch and preserves the raw extension wire format", async () => {
    const { wallet, ext } = setup();
    reply(ext, { dusk_sendTransaction: { hash: HASH } });
    for (const input of [
      null,
      { ...TRANSFER, kind: "unknown" },
      { ...TRANSFER, to: " " },
      { ...TRANSFER, gas: { price: -1 } },
      { ...CALL, contractId: "bad" },
      { ...CALL, fnName: "" },
      { ...CALL, fnArgs: [256] },
    ]) {
      await expect(wallet.sendTransaction(input as never)).rejects.toMatchObject({
        reason: "invalid_params", submission: "not_sent",
      });
    }
    expect(ext.calls).toEqual([]);
    const custom = { ...TRANSFER, tag: "extension" };
    await wallet.request("dusk_sendTransaction", custom);
    await wallet.sendTransaction({ ...TRANSFER, gas: { price: 2n, limit: 3 }, memo: "memo" });
    await wallet.sendTransaction({ ...CALL, deposit: 4n, gas: {} });
    expect(ext.calls.map(call => call.params)).toEqual([
      custom,
      { ...TRANSFER, gas: { price: "2", limit: "3" }, memo: "memo" },
      { ...CALL, deposit: "4" },
    ]);

    // Non-pinnable calls never get auto-pinned, and null params reject with DuskError("invalid_params").
    ext.calls.length = 0;
    reply(ext, { dusk_watchAsset: true, dusk_openPaymentLink: true, dusk_custom: "ok" });
    await expect(wallet.signMessage(null as never)).rejects.toSatisfy(reason("invalid_params"));
    await expect(wallet.watchAsset(null as never)).rejects.toSatisfy(reason("invalid_params"));
    await expect(wallet.openPaymentLink(null as never)).rejects.toSatisfy(reason("invalid_params"));
    await wallet.watchAsset({ type: "DRC-20", options: { contractId: SAMPLE_CONTRACT_ID } });
    await wallet.openPaymentLink({ link: "dusk:pay?to=alice.dusk" });
    await wallet.request("dusk_custom", { ok: true });
    for (const call of ext.calls) expect(call.expected).toBeUndefined();

    // Hostile throwing error accessors (data/cause) after dispatch fail closed as outcome_unknown.
    for (const key of ["data", "cause"] as const) {
      const hostile = Object.defineProperty(new Error("boom"), key, { get() { throw new Error("trap"); } });
      ext.setHandler(() => Promise.reject(hostile));
      await expect(wallet.sendTransaction(TRANSFER)).rejects.toMatchObject({
        reason: "outcome_unknown", submission: "unknown",
      });
    }
    wallet.destroy();
  });

  it("keeps a completed hash after reselection and destruction", async () => {
    const ext = extension();
    const gate = Promise.withResolvers<unknown>();
    reply(ext, { dusk_sendTransaction: gate.promise });
    const wallet = createDuskWallet({ providers: [ext.detail, webWallet().detail], storageKey: null, autoRefresh: false });
    wallet.selectProvider("ext");
    const pending = wallet.sendTransaction(CALL);
    wallet.selectProvider("web");
    wallet.destroy();
    const result = { hash: HASH, nonce: "9" };
    gate.resolve(result);
    await expect(pending).resolves.toEqual(result);
  });
});

describe("terminal destroy", () => {
  it("closes configured popups and stops connect and ensureChain", async () => {
    const fakePopup = { closed: false, focus: vi.fn(), close: vi.fn(() => { fakePopup.closed = true; }), postMessage: vi.fn() };
    const fakeHost = {
      location: { origin: "https://bridge.dusk.network" },
      open: vi.fn(() => fakePopup as unknown as Window),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as Window;
    const popupDetail = createWebPopupProviderDetail({
      connectUrl: "https://wallet.dusk.network/connect.html",
      windowRef: fakeHost,
    });
    const wOwn = createDuskWallet({ providers: [popupDetail], autoRefresh: false, storageKey: null });
    expect(wOwn.prepareProviderGesture()).toBe(true);
    expect(fakePopup.closed).toBe(false);
    wOwn.destroy();
    // Popup opened by configured provider was closed when wallet.destroy() ran!
    expect(fakePopup.close).toHaveBeenCalledTimes(1);
    await expect(wOwn.connect({ providerId: popupDetail.info.uuid })).rejects.toSatisfy((e: unknown) =>
      isDuskError(e, "disconnected")
    );
    await expect(wOwn.ensureChain({ chainId: "dusk:2" })).rejects.toSatisfy((e: unknown) =>
      isDuskError(e, "disconnected")
    );
    expect(fakeHost.open).toHaveBeenCalledTimes(1);
  });

  it("halts connect continuations and pending node fallbacks", async () => {
    const { ext, wallet } = setup(webWallet());
    reply(ext, { dusk_requestProfiles: [PROFILE_0] });
    wallet.subscribe(({ session }) => {
      if (session.status === "connected") wallet.destroy();
    });
    const pending = wallet.connect();
    ext.setState({ isAuthorized: true, chainId: TESTNET.chainId, node: TESTNET, profiles: [PROFILE_0] });
    await pending;
    await tick();
    expect(ext.calls.map(c => c.method)).toEqual(["dusk_requestProfiles"]);

    const fetch = vi.fn();
    const next = setup(extension(), { nodeUrl: TESTNET.nodeUrl, fetch });
    const gate = Promise.withResolvers<unknown>();
    next.ext.setHandler(() => gate.promise);
    const reads = [next.wallet.getPublicBalance(), next.wallet.estimateGas()];
    next.wallet.destroy();
    gate.reject({ code: 4200 });
    for (const read of reads) await expect(read).rejects.toSatisfy(reason("disconnected"));
    expect(fetch).not.toHaveBeenCalled();
  });
});
