// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DUSK_SELECTED_PROVIDER_STORAGE_KEY,
  announceDuskProvider,
} from "./discovery.js";
import { DuskError, ERROR_CODES, isDuskError } from "./errors.js";
import type { DuskProvider } from "./types.js";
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

describe("DuskWallet Parnas 0.5.0 session, multi-transport, and bug regressions", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("hydrates atomic provider state on connect without polling or double-refresh RPC storms", async () => {
    const ext = createMockProvider({ uuid: "ext-1", rdns: "network.dusk.extension" });
    const wallet = createDuskWallet({ autoRefresh: false, storageKey: null });
    announceDuskProvider(ext.detail);
    expect(wallet.state.selectedProvider?.uuid).toBe("ext-1");
    expect(wallet.state.session).toEqual({ status: "disconnected" });

    // Simulate updated wallet/src/inpage.js pushing DUSK_PROVIDER_STATE atomically:
    ext.setState({ isAuthorized: true, chainId: "dusk:2", node: TESTNET, profiles: [PROFILE_0] });
    ext.emit("chainChanged", "dusk:2");
    ext.emit("duskNodeChanged", TESTNET);
    ext.emit("profilesChanged", [PROFILE_0]);
    ext.emit("connect", { chainId: "dusk:2" });

    expect(wallet.state.session).toEqual({
      status: "connected",
      profile: PROFILE_0,
      profiles: [PROFILE_0],
      network: TESTNET,
    });
    // Zero redundant dusk_profiles / dusk_chainId RPC calls needed!
    expect(ext.calls).toEqual([]);
    wallet.destroy();
  });

  it("pins Bug #3: disconnect() returning false keeps session intact", async () => {
    const ext = createMockProvider({
      uuid: "ext-1",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: TESTNET,
      initialProfiles: [PROFILE_0],
      handler: (req) => {
        if (req.method === "dusk_disconnect") return false;
        if (req.method === "dusk_profiles") return [PROFILE_0];
        if (req.method === "dusk_chainId") return "dusk:2";
        return null;
      },
    });
    const wallet = createDuskWallet({ provider: ext.provider, autoRefresh: false });
    expect(wallet.state.session.status).toBe("connected");

    await expect(wallet.disconnect()).resolves.toBe(false);
    expect(wallet.state.session.status).toBe("connected");
    if (wallet.state.session.status === "connected") {
      expect(wallet.state.session.profile.account).toBe(ACCT_0);
    }
    wallet.destroy();
  });

  it("pins Bug #4: stale refresh() does not overwrite newer profilesChanged event", async () => {
    let resolveStale!: (v: unknown) => void;
    const ext = createMockProvider({
      uuid: "ext-1",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialProfiles: [PROFILE_0],
      handler: (req) => {
        if (req.method === "dusk_profiles") {
          return new Promise((r) => {
            resolveStale = r;
          });
        }
        if (req.method === "dusk_chainId") return "dusk:2";
        return null;
      },
    });
    const wallet = createDuskWallet({ provider: ext.provider, autoRefresh: false });
    const pending = wallet.refresh();

    // Newer live event arrives while refresh() is still in flight.
    ext.setState({ isAuthorized: true, profiles: [PROFILE_1] });
    ext.emit("profilesChanged", [PROFILE_1]);
    expect(wallet.state.session.status === "connected" && wallet.state.session.profile.account).toBe(ACCT_1);

    // Stale RPC now resolves with old PROFILE_0 -> must NOT overwrite PROFILE_1!
    resolveStale([PROFILE_0]);
    const returned = await pending;
    expect(returned.session.status === "connected" && returned.session.profile.account).toBe(ACCT_1);
    expect(wallet.state.session.status === "connected" && wallet.state.session.profile.account).toBe(ACCT_1);
    wallet.destroy();
  });

  it("pins Bug #5: deeply frozen state snapshots and safe subscriber unsubscription mid-notify", () => {
    const ext = createMockProvider({
      uuid: "ext-1",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: TESTNET,
      initialProfiles: [PROFILE_0],
    });
    const wallet = createDuskWallet({ provider: ext.provider, autoRefresh: false });

    const snap = wallet.state;
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.session)).toBe(true);
    if (snap.session.status === "connected") {
      expect(Object.isFrozen(snap.session.profile)).toBe(true);
      expect(Object.isFrozen(snap.session.profiles)).toBe(true);
      expect(Object.isFrozen(snap.session.network)).toBe(true);
    }

    let bCalls = 0;
    let unsubB: () => void = () => {};
    wallet.subscribe((s) => {
      if (s.session.status === "disconnected") unsubB();
    });
    unsubB = wallet.subscribe(() => {
      bCalls++;
    });
    expect(bCalls).toBe(1); // initial subscribe call

    // Subscriber A unsubscribes B during disconnect notification -> B must NOT receive it.
    ext.setState({ isAuthorized: false, profiles: [], chainId: null, node: null });
    ext.emit("disconnect");
    expect(bCalls).toBe(1);
    wallet.destroy();
  });

  it("handles multi-transport promotion, saved preference protection, active connect protection, and ambiguity", async () => {
    const web = createMockProvider({
      uuid: "web-1",
      rdns: "network.dusk.web-wallet",
      transport: "web",
    });
    const ext1 = createMockProvider({
      uuid: "ext-1",
      rdns: "network.dusk.extension",
      transport: "extension",
    });
    const ext2 = createMockProvider({
      uuid: "ext-2",
      rdns: "io.other.wallet",
      transport: "extension",
    });

    // Case A: Idle auto-selected web wallet promotes to late-announced extension, then 2nd extension -> ambiguous.
    const w1 = createDuskWallet({ providers: [web.detail], autoRefresh: false, storageKey: null });
    expect(w1.state.selectedProvider?.uuid).toBe("web-1");
    announceDuskProvider(ext1.detail);
    expect(w1.state.selectedProvider?.uuid).toBe("ext-1");
    announceDuskProvider(ext2.detail);
    expect(w1.state.selectedProvider).toBeNull();
    w1.destroy();

    // Case B: Returning user with saved extension RDNS sees preferredProviderMissing until extension announces.
    window.localStorage.setItem(
      DUSK_SELECTED_PROVIDER_STORAGE_KEY,
      JSON.stringify({ v: 1, rdns: "network.dusk.extension" })
    );
    const w2 = createDuskWallet({ providers: [web.detail], autoRefresh: false });
    expect(w2.state.selectedProvider).toBeNull();
    expect(w2.state.preferredProviderMissing).toBe(true);
    announceDuskProvider(ext1.detail);
    expect(w2.state.selectedProvider?.uuid).toBe("ext-1");
    expect(w2.state.preferredProviderMissing).toBe(false);
    w2.destroy();

    // Case C: Active in-flight connect() on auto-selected web wallet is NOT hijacked by late extension!
    window.localStorage.clear();
    let finishConnect!: (v: unknown) => void;
    web.setHandler((req) => {
      if (req.method === "dusk_requestProfiles") {
        return new Promise((r) => {
          finishConnect = r;
        });
      }
      return null;
    });
    const w3 = createDuskWallet({ providers: [web.detail], autoRefresh: false, storageKey: null });
    const connectPromise = w3.connect();
    announceDuskProvider(ext1.detail);
    expect(w3.state.selectedProvider?.uuid).toBe("web-1");
    web.setState({ isAuthorized: true, chainId: "dusk:2", profiles: [PROFILE_0] });
    finishConnect([PROFILE_0]);
    const connected = await connectPromise;
    expect(connected[0]?.account).toBe(ACCT_0);
    expect(w3.state.selectedProvider?.uuid).toBe("web-1");
    w3.destroy();
  });

  it("verifies ensureChain confirms switch and throws network_changed when provider stays on old chain", async () => {
    const ext = createMockProvider({
      uuid: "ext-1",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: TESTNET,
      initialProfiles: [PROFILE_0],
      handler: (req) => {
        // Provider resolves switchNetwork without actually changing chainId!
        if (req.method === "dusk_switchNetwork") return true;
        if (req.method === "dusk_chainId") return "dusk:2";
        return null;
      },
    });
    const wallet = createDuskWallet({ provider: ext.provider, autoRefresh: false });
    await expect(wallet.ensureChain({ chainId: "dusk:1" })).rejects.toSatisfy((err: unknown) =>
      isDuskError(err, "network_changed")
    );

    // Now simulate a truthful switch to dusk:1:
    ext.setHandler((req) => {
      if (req.method === "dusk_switchNetwork") {
        ext.setState({
          chainId: "dusk:1",
          node: { chainId: "dusk:1", nodeUrl: "https://nodes.dusk.network", networkName: "Mainnet" },
        });
        return true;
      }
      return null;
    });
    const switched = await wallet.ensureChain({ chainId: "dusk:1" });
    expect(switched.chainId).toBe("dusk:1");
    wallet.destroy();
  });

  it("enforces expected context locally before dispatch and forwards expected to provider", async () => {
    const ext = createMockProvider({
      uuid: "ext-1",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: TESTNET,
      initialProfiles: [PROFILE_0],
      handler: (req) => {
        if (req.method === "dusk_sendTransaction") return { hash: "aa".repeat(32), nonce: "1" };
        return null;
      },
    });
    const wallet = createDuskWallet({ provider: ext.provider, autoRefresh: false });

    // Local mismatch fails before reaching provider
    await expect(
      wallet.sendTransaction({
        kind: "contract_call",
        privacy: "public",
        contractId: SAMPLE_CONTRACT_ID,
        fnName: "ping",
        expected: { chainId: "dusk:1", account: ACCT_0 },
      })
    ).rejects.toSatisfy((e: unknown) => isDuskError(e, "context_changed"));
    expect(ext.calls).toHaveLength(0);

    // Matching expected context passes and forwards `expected` on the RPC request
    const res = await wallet.sendTransaction({
      kind: "contract_call",
      privacy: "public",
      contractId: SAMPLE_CONTRACT_ID,
      fnName: "ping",
      expected: { chainId: "dusk:2", account: ACCT_0 },
    });
    expect(res.hash).toBe("aa".repeat(32));
    expect(ext.calls[0]?.expected).toEqual({ chainId: "dusk:2", account: ACCT_0 });
    wallet.destroy();
  });

  it("falls back to direct Dusk node reads for getPublicBalance & estimateGas when transport omits them", async () => {
    const fetchMock = vi.fn(async (input: URL | RequestInfo) => {
      const url = String(input);
      if (url.endsWith("/status")) {
        return new Response('{"balance":18446744073709551615,"nonce":7}', { status: 200 });
      }
      if (url.endsWith("/on/blocks/gas-price")) {
        return new Response('{"average":1,"max":5,"median":2,"min":1}', { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    const popupLike = createMockProvider({
      uuid: "web-1",
      rdns: "network.dusk.web-wallet",
      transport: "web",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: TESTNET,
      initialProfiles: [PROFILE_0],
      handler: (req) => {
        if (req.method === "dusk_getPublicBalance" || req.method === "dusk_estimateGas") {
          throw new DuskError("unsupported", "unsupported", { code: ERROR_CODES.UNSUPPORTED });
        }
        return null;
      },
    });

    const wallet = createDuskWallet({
      provider: popupLike.provider,
      nodeUrl: "https://testnet.nodes.dusk.network",
      expectedChainId: "dusk:2",
      fetch: fetchMock as typeof fetch,
      autoRefresh: false,
    });

    // Works via both typed methods AND low-level wallet.request(...) (used by @duskdomains/sdk)
    const bal = await wallet.request<{ value: string; nonce?: string }>("dusk_getPublicBalance");
    expect(bal).toEqual({ value: "18446744073709551615", nonce: "7" });
    const gas = await wallet.request<{ average: string }>("dusk_estimateGas");
    expect(gas).toEqual({ average: "1", max: "5", median: "2", min: "1" });

    // Fails closed when wallet is on wrong chain
    popupLike.setState({ chainId: "dusk:1", node: { chainId: "dusk:1", nodeUrl: "https://nodes.dusk.network" } });
    popupLike.emit("chainChanged", "dusk:1");
    await expect(wallet.getPublicBalance()).rejects.toSatisfy((e: unknown) =>
      isDuskError(e, "disconnected")
    );
    wallet.destroy();
  });

  it("supports requestShieldedAddress, signing RPCs with expected pinning, watchAsset, openPaymentLink, and refresh coalescing", async () => {
    let profileCalls = 0;
    const ext = createMockProvider({
      uuid: "ext-1",
      rdns: "network.dusk.extension",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: TESTNET,
      initialProfiles: [PROFILE_0],
      handler: async (req) => {
        if (req.method === "dusk_profiles") {
          profileCalls++;
          await new Promise((r) => setTimeout(r, 10));
          return [PROFILE_0];
        }
        if (req.method === "dusk_chainId") return "dusk:2";
        if (req.method === "dusk_getCapabilities") return { provider: "dusk-wallet" };
        if (req.method === "dusk_requestShieldedAddress") {
          return { address: "shielded-addr-0", account: ACCT_0, profileId: PROFILE_0.profileId, chainId: "dusk:2" };
        }
        if (req.method === "dusk_signMessage") return { account: ACCT_0, signature: "0xsig" };
        if (req.method === "dusk_signTypedData") return { account: ACCT_0, signature: "0xtdsig" };
        if (req.method === "dusk_signAuth") return { account: ACCT_0, signature: "0xauthsig" };
        if (req.method === "dusk_watchAsset") return true;
        if (req.method === "dusk_openPaymentLink") return true;
        return null;
      },
    });
    const wallet = createDuskWallet({ provider: ext.provider, autoRefresh: false });

    // Coalesces concurrent refresh() calls into 1 RPC round-trip
    await Promise.all([wallet.refresh(), wallet.refresh()]);
    expect(profileCalls).toBe(1);

    // requestShieldedAddress updates connected profile cleanly
    const sh = await wallet.requestShieldedAddress();
    expect(sh.address).toBe("shielded-addr-0");
    expect(wallet.state.session.status === "connected" && wallet.state.session.profile.shieldedAddress).toBe(
      "shielded-addr-0"
    );

    // Signing methods forward expected context and normalize message bytes
    await expect(
      wallet.signMessage({ message: new Uint8Array([0x68, 0x69]), expected: { chainId: "dusk:2", account: ACCT_0 } })
    ).resolves.toEqual({ account: ACCT_0, signature: "0xsig" });
    expect(ext.calls.at(-1)).toMatchObject({
      method: "dusk_signMessage",
      params: { message: "0x6869" },
      expected: { chainId: "dusk:2", account: ACCT_0 },
    });

    await expect(
      wallet.signTypedData({
        domain: { name: "Demo" },
        types: { Mail: [{ name: "body", type: "string" }] },
        primaryType: "Mail",
        message: { body: "hi" },
        expected: { chainId: "dusk:2", account: ACCT_0 },
      })
    ).resolves.toEqual({ account: ACCT_0, signature: "0xtdsig" });

    await expect(
      wallet.signAuth({ nonce: "n1", expected: { chainId: "dusk:2", account: ACCT_0 } })
    ).resolves.toEqual({ account: ACCT_0, signature: "0xauthsig" });

    await expect(
      wallet.watchAsset({ type: "DRC20", options: { contractId: "AB".repeat(32), symbol: "TKN", tokenId: 7n } })
    ).resolves.toBe(true);
    expect(ext.calls.at(-1)?.params).toMatchObject({
      type: "DRC20",
      options: { contractId: SAMPLE_CONTRACT_ID, tokenId: "7" },
    });

    await expect(wallet.openPaymentLink({ link: "https://wallet.dusk.network/send" })).resolves.toBe(true);

    // Read timeout produces DuskError("timeout")
    ext.setHandler(() => new Promise(() => {}));
    const slowWallet = createDuskWallet({
      provider: ext.provider,
      autoRefresh: false,
      providerReadTimeoutMs: 20,
    });
    await expect(slowWallet.getCapabilities()).rejects.toSatisfy((e: unknown) => isDuskError(e, "timeout"));
    slowWallet.destroy();
    wallet.destroy();
  });

  it("fails closed on unreadable public balance and gas responses, and normalizes node fallback errors to DuskError", async () => {
    for (const bad of [null, {}, { value: undefined }, { value: "bad" }, { value: "-1" }, { value: "1.5" }]) {
      const ext = createMockProvider({
        uuid: "ext-1",
        initialAuthorized: true,
        initialChainId: "dusk:2",
        initialProfiles: [PROFILE_0],
        handler: (req) => (req.method === "dusk_getPublicBalance" ? bad : null),
      });
      const wallet = createDuskWallet({ provider: ext.provider, autoRefresh: false });
      await expect(wallet.getPublicBalance()).rejects.toSatisfy((e: unknown) =>
        isDuskError(e, "internal")
      );
      wallet.destroy();
    }

    for (const badGas of [null, {}, { average: "1", max: "bad", median: "1", min: "1" }, { average: -1 }]) {
      const ext = createMockProvider({
        uuid: "ext-gas",
        initialAuthorized: true,
        initialChainId: "dusk:2",
        initialProfiles: [PROFILE_0],
        handler: (req) => (req.method === "dusk_estimateGas" ? badGas : null),
      });
      const wallet = createDuskWallet({ provider: ext.provider, autoRefresh: false });
      await expect(wallet.estimateGas()).rejects.toSatisfy((e: unknown) => isDuskError(e, "internal"));
      wallet.destroy();
    }

    // Node HTTP failure on fallback normalizes to DuskError (never raw Error)
    const unsupportedExt = createMockProvider({
      uuid: "ext-node-err",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: TESTNET,
      initialProfiles: [PROFILE_0],
      handler: () => {
        throw new DuskError("unsupported", "nope", { code: ERROR_CODES.UNSUPPORTED });
      },
    });
    const nodeErrWallet = createDuskWallet({
      provider: unsupportedExt.provider,
      nodeUrl: "https://testnet.nodes.dusk.network",
      fetch: vi.fn(async () => new Response("boom", { status: 500 })) as typeof fetch,
      autoRefresh: false,
    });
    await expect(nodeErrWallet.getPublicBalance()).rejects.toSatisfy((e: unknown) => isDuskError(e, "internal"));
    await expect(nodeErrWallet.estimateGas()).rejects.toSatisfy((e: unknown) => isDuskError(e, "internal"));
    nodeErrWallet.destroy();
  });

  it("keeps connect({ providerId }) provisional on rejection and rejects mid-connect disconnect with session_changed", async () => {
    const ext = createMockProvider({
      uuid: "ext-1",
      rdns: "network.dusk.extension",
      transport: "extension",
    });
    const web = createMockProvider({
      uuid: "web-1",
      rdns: "network.dusk.web-wallet",
      transport: "web",
      handler: (req) => {
        if (req.method === "dusk_requestProfiles") {
          throw new DuskError("user_rejected", "User rejected", { code: ERROR_CODES.USER_REJECTED });
        }
        return null;
      },
    });

    const wallet = createDuskWallet({ providers: [web.detail], autoRefresh: false });
    announceDuskProvider(ext.detail);
    expect(wallet.state.selectedProvider?.uuid).toBe("ext-1");

    // Rejecting a provisional connect({ providerId: "web-1" }) must NOT persist web-1 to localStorage!
    await expect(wallet.connect({ providerId: "web-1" })).rejects.toSatisfy((e: unknown) =>
      isDuskError(e, "user_rejected")
    );
    expect(window.localStorage.getItem(DUSK_SELECTED_PROVIDER_STORAGE_KEY)).toBeNull();

    // Mid-connect disconnect event must surface DuskError("session_changed") instead of silently connecting.
    let resolveConnect!: (v: unknown) => void;
    web.setHandler((req) => {
      if (req.method === "dusk_requestProfiles") {
        return new Promise((r) => {
          resolveConnect = r;
        });
      }
      return null;
    });
    const pending = wallet.connect({ providerId: "web-1" });
    web.emit("disconnect");
    resolveConnect([PROFILE_0]);
    await expect(pending).rejects.toSatisfy((e: unknown) => isDuskError(e, "session_changed"));
    expect(wallet.state.session).toEqual({ status: "disconnected" });

    // Re-selecting a wallet mid-connect supersedes the request, so its late reply must not bind web-1.
    const superseded = wallet.connect({ providerId: "web-1" });
    wallet.selectProvider("web-1");
    wallet.selectProvider("ext-1");
    resolveConnect([PROFILE_0]);
    await expect(superseded).rejects.toSatisfy((e: unknown) => isDuskError(e, "provider_changed"));
    expect(wallet.state).toMatchObject({
      selectedProvider: { uuid: "ext-1" },
      session: { status: "disconnected" },
    });
    wallet.destroy();
  });

  it("prefers fresh RPC profiles over stale provider properties on refresh and preserves duskNodeChanged nodeUrl", async () => {
    const ext = createMockProvider({
      uuid: "ext-1",
      initialAuthorized: true,
      initialChainId: "dusk:0",
      initialProfiles: [PROFILE_0],
      handler: (req) => {
        if (req.method === "dusk_profiles") return [PROFILE_1];
        if (req.method === "dusk_chainId") return "dusk:0";
        return null;
      },
    });
    const wallet = createDuskWallet({ provider: ext.provider, autoRefresh: false, storageKey: null });
    ext.emit("duskNodeChanged", { chainId: "dusk:0", nodeUrl: "http://127.0.0.1:18181/" });

    await wallet.refresh();
    expect(wallet.state.session).toEqual({
      status: "connected",
      profile: PROFILE_1,
      profiles: [PROFILE_1],
      network: { chainId: "dusk:0", nodeUrl: "http://127.0.0.1:18181" },
    });

    // Empty RPC dusk_profiles transitions to locked even if provider.profiles still holds stale PROFILE_0
    ext.setHandler((req) => {
      if (req.method === "dusk_profiles") return [];
      if (req.method === "dusk_chainId") return "dusk:0";
      return null;
    });
    await wallet.refresh();
    expect(wallet.state.session).toEqual({
      status: "locked",
      network: { chainId: "dusk:0", nodeUrl: "http://127.0.0.1:18181" },
    });
    wallet.destroy();
  });

  it("preserves completed sendTransaction hash when selection changes or wallet destroys mid-send", async () => {
    let resolveTx!: (v: unknown) => void;
    const extA = createMockProvider({
      uuid: "ext-a",
      rdns: "network.dusk.a",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialProfiles: [PROFILE_0],
      handler: (req) => {
        if (req.method === "dusk_sendTransaction") {
          return new Promise((r) => {
            resolveTx = r;
          });
        }
        return null;
      },
    });
    const extB = createMockProvider({ uuid: "ext-b", rdns: "network.dusk.b" });
    const wallet = createDuskWallet({ providers: [extA.detail, extB.detail], autoRefresh: false, storageKey: null });
    wallet.selectProvider("ext-a");

    const pending = wallet.sendTransaction({
      kind: "contract_call",
      privacy: "public",
      contractId: SAMPLE_CONTRACT_ID,
      fnName: "ping",
    });
    wallet.selectProvider("ext-b");
    wallet.destroy();
    resolveTx({ hash: "cd".repeat(32), nonce: "9" });
    await expect(pending).resolves.toEqual({ hash: "cd".repeat(32), nonce: "9" });
  });

  it("cancelling provisional connect({ providerId }) keeps connected wallet A intact", async () => {
    const extA = createMockProvider({
      uuid: "ext-a",
      rdns: "network.dusk.a",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialProfiles: [PROFILE_0],
    });
    const extB = createMockProvider({
      uuid: "ext-b",
      rdns: "network.dusk.b",
      transport: "web",
      handler: (req) => {
        if (req.method === "dusk_requestProfiles") {
          throw new DuskError("user_rejected", "Cancelled", { code: ERROR_CODES.USER_REJECTED });
        }
        return null;
      },
    });
    const wallet = createDuskWallet({ providers: [extA.detail, extB.detail], autoRefresh: false });
    wallet.selectProvider("ext-a");
    expect(wallet.state.selectedProvider?.uuid).toBe("ext-a");
    expect(wallet.state.session.status).toBe("connected");

    await expect(wallet.connect({ providerId: "ext-b" })).rejects.toSatisfy((e: unknown) =>
      isDuskError(e, "user_rejected")
    );
    expect(wallet.state.selectedProvider?.uuid).toBe("ext-a");
    expect(wallet.state.session.status).toBe("connected");
    expect(window.localStorage.getItem(DUSK_SELECTED_PROVIDER_STORAGE_KEY)).toContain("network.dusk.a");
    wallet.destroy();
  });

  it("does not persist synthetic RDNS on fixed provider override, keeps empty unauthorized connect disconnected, and supports [account] balance params", async () => {
    const ext = createMockProvider({
      uuid: "direct-1",
      handler: (req) => {
        if (req.method === "dusk_requestProfiles") {
          ext.setState({ isAuthorized: true, profiles: [PROFILE_0] });
          return [PROFILE_0];
        }
        if (req.method === "dusk_getPublicBalance") {
          const p = req.params as { account?: string } | undefined;
          return { value: p?.account === ACCT_1 ? "999" : "111" };
        }
        return null;
      },
    });
    const direct = createDuskWallet({ provider: ext.provider, autoRefresh: false });
    await direct.connect();
    expect(direct.state.session.status).toBe("connected");
    expect(window.localStorage.getItem(DUSK_SELECTED_PROVIDER_STORAGE_KEY)).toBeNull();

    // request("dusk_getPublicBalance", [account]) forwards array element 0
    await expect(direct.request("dusk_getPublicBalance", [ACCT_1])).resolves.toEqual({ value: "999" });

    // connect() returning [] with isAuthorized === false stays disconnected
    ext.setState({ isAuthorized: false, profiles: [] });
    ext.setHandler((req) => (req.method === "dusk_requestProfiles" ? [] : null));
    await expect(direct.connect()).resolves.toEqual([]);
    expect(direct.state.session).toEqual({ status: "disconnected" });
    direct.destroy();
  });

  it("replays mid-disconnect events when dusk_disconnect resolves false, times out hanging disconnects, blocks revived shielded requests, and keeps _notify() ordered", async () => {
    let resolveDisc!: (v: unknown) => void;
    let resolveShielded!: (v: unknown) => void;
    const ext = createMockProvider({
      uuid: "ext-1",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialProfiles: [PROFILE_0],
      handler: (req) => {
        if (req.method === "dusk_disconnect") {
          return new Promise((r) => {
            resolveDisc = r;
          });
        }
        if (req.method === "dusk_requestShieldedAddress") {
          return new Promise((r) => {
            resolveShielded = r;
          });
        }
        return null;
      },
    });
    const wallet = createDuskWallet({
      provider: ext.provider,
      autoRefresh: false,
      providerReadTimeoutMs: 30,
    });

    // Mid-disconnect profilesChanged replayed when dusk_disconnect resolves false
    const discP = wallet.disconnect();
    ext.setState({ isAuthorized: true, profiles: [PROFILE_1] });
    ext.emit("profilesChanged", [PROFILE_1]);
    // Held while disconnect is pending
    expect(wallet.state.session.status === "connected" && wallet.state.session.profile.account).toBe(ACCT_0);
    resolveDisc(false);
    await expect(discP).resolves.toBe(false);
    expect(wallet.state.session.status === "connected" && wallet.state.session.profile.account).toBe(ACCT_1);

    // Mid-request disconnect prevents requestShieldedAddress from reviving session
    const shieldedP = wallet.requestShieldedAddress();
    ext.setState({ isAuthorized: false, profiles: [] });
    ext.emit("disconnect");
    resolveShielded({ address: "3vRevived", account: ACCT_1, profileId: PROFILE_1.profileId });
    await expect(shieldedP).rejects.toSatisfy((e: unknown) => isDuskError(e, "session_changed"));
    expect(wallet.state.session).toEqual({ status: "disconnected" });

    // Re-entrant _notify() never delivers an older snapshot after a newer one
    const bSeen: string[] = [];
    let triggered = false;
    wallet.subscribe((st) => {
      if (!triggered && st.session.status === "connected" && st.session.profile.account === ACCT_0) {
        triggered = true;
        ext.setState({ isAuthorized: true, profiles: [PROFILE_1] });
        ext.emit("profilesChanged", [PROFILE_1]);
      }
    });
    wallet.subscribe((st) => {
      bSeen.push(st.session.status === "connected" ? st.session.profile.account : st.session.status);
    });
    bSeen.length = 0;
    ext.setState({ isAuthorized: true, profiles: [PROFILE_0] });
    ext.emit("profilesChanged", [PROFILE_0]);
    expect(bSeen).toEqual([ACCT_1]);

    // Hanging extension dusk_disconnect times out cleanly instead of freezing session
    ext.setHandler((req) => (req.method === "dusk_disconnect" ? new Promise(() => {}) : null));
    await expect(wallet.disconnect()).rejects.toSatisfy((e: unknown) => isDuskError(e, "timeout"));
    wallet.destroy();
  });

  it("preserves same-chain duskNodeChanged URL across refresh, hydrates ensureChain({ nodeUrl }) on legacy providers, and defers discovery under autoDiscover:false", async () => {
    // 1. Same-chain duskNodeChanged URL survives refresh() even when provider.node holds old URL
    const ext = createMockProvider({
      uuid: "ext-1",
      initialAuthorized: true,
      initialChainId: "dusk:0",
      initialNode: { chainId: "dusk:0", nodeUrl: "http://127.0.0.1:8080", networkName: "Localnet" },
      initialProfiles: [PROFILE_0],
      handler: (req) => {
        if (req.method === "dusk_profiles") return [PROFILE_0];
        if (req.method === "dusk_chainId") return "dusk:0";
        return null;
      },
    });
    const w1 = createDuskWallet({ provider: ext.provider, autoRefresh: false, storageKey: null });
    ext.emit("duskNodeChanged", { chainId: "dusk:0", nodeUrl: "http://127.0.0.1:18181" });
    await w1.refresh();
    expect(w1.state.session.status === "connected" && w1.state.session.network?.nodeUrl).toBe(
      "http://127.0.0.1:18181"
    );
    w1.destroy();

    // 2. Legacy provider without .node getter still satisfies ensureChain({ nodeUrl }) via dusk_getCapabilities
    const legacy = createMockProvider({
      uuid: "legacy-1",
      initialAuthorized: true,
      initialChainId: "dusk:0",
      initialProfiles: [PROFILE_0],
      handler: (req) => {
        if (req.method === "dusk_switchNetwork") return true;
        if (req.method === "dusk_chainId") return "dusk:0";
        if (req.method === "dusk_getCapabilities") {
          return { provider: "dusk-wallet", chainId: "dusk:0", nodeUrl: "http://127.0.0.1:18181" };
        }
        return null;
      },
    });
    const w2 = createDuskWallet({ provider: legacy.provider, autoRefresh: false, storageKey: null });
    const switched = await w2.ensureChain({ nodeUrl: "http://127.0.0.1:18181/" });
    expect(switched.nodeUrl).toBe("http://127.0.0.1:18181");
    w2.destroy();

    // 3. autoDiscover:false registers zero dusk:announceProvider listeners until discoverProviders(), and cleans up on destroy()
    const announceListeners = new Set<unknown>();
    const origAdd = window.addEventListener.bind(window);
    const origRemove = window.removeEventListener.bind(window);
    const addSpy = vi.spyOn(window, "addEventListener").mockImplementation((type, fn, opts) => {
      if (type === "dusk:announceProvider") announceListeners.add(fn);
      return origAdd(type, fn, opts);
    });
    const removeSpy = vi.spyOn(window, "removeEventListener").mockImplementation((type, fn, opts) => {
      if (type === "dusk:announceProvider") announceListeners.delete(fn);
      return origRemove(type, fn, opts);
    });
    try {
      const w3 = createDuskWallet({ autoDiscover: false, autoRefresh: false, storageKey: null });
      expect(announceListeners.size).toBe(0);
      w3.discoverProviders();
      expect(announceListeners.size).toBe(1);
      w3.destroy();
      expect(announceListeners.size).toBe(0);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
    }
  });

  it("protects both profile and network halves of refresh(), reconciles capabilities, and preserves atomic hydration standalone", async () => {
    // 1. Stale refresh() profiles AND chainId/capabilities cannot overwrite live events or event-less switchNetwork().
    let resolveProfiles!: (v: unknown) => void;
    let resolveChain!: (v: unknown) => void;
    let resolveCaps!: (v: unknown) => void;
    const ext = createMockProvider({
      uuid: "ext-refresh",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: TESTNET,
      initialProfiles: [PROFILE_0],
      handler: (req) => {
        if (req.method === "dusk_profiles") return new Promise((r) => (resolveProfiles = r));
        if (req.method === "dusk_chainId") return new Promise((r) => (resolveChain = r));
        if (req.method === "dusk_getCapabilities") return new Promise((r) => (resolveCaps = r));
        return null;
      },
    });
    const w1 = createDuskWallet({ provider: ext.provider, autoRefresh: false, storageKey: null });
    const refreshP = w1.refresh();
    // Live profile AND network events arrive while refresh is in flight.
    ext.setState({ isAuthorized: true, chainId: "dusk:1", node: MAINNET, profiles: [PROFILE_1] });
    ext.emit("chainChanged", "dusk:1");
    ext.emit("duskNodeChanged", MAINNET);
    ext.emit("profilesChanged", [PROFILE_1]);
    // Delayed refresh replies with stale dusk:2 and PROFILE_0.
    resolveProfiles([PROFILE_0]);
    resolveChain("dusk:2");
    resolveCaps({ provider: "dusk-wallet", chainId: "dusk:2", nodeUrl: TESTNET.nodeUrl, networkName: "Testnet" });
    await refreshP;
    expect(w1.state.session).toEqual({
      status: "connected",
      profile: PROFILE_1,
      profiles: [PROFILE_1],
      network: MAINNET,
    });
    expect(w1.state.capabilities?.chainId).toBe("dusk:1");
    expect(w1.state.capabilities?.nodeUrl).toBe(MAINNET.nodeUrl);

    // 2. Event-less ensureChain() cannot be undone by an older in-flight refresh().
    let resolveChain2!: (v: unknown) => void;
    let liveChain = "dusk:2";
    const eventless: DuskProvider = {
      isDusk: true,
      isAuthorized: true,
      profiles: [PROFILE_0],
      get chainId() {
        return liveChain;
      },
      request: async (req) => {
        if (req.method === "dusk_chainId") return new Promise((r) => (resolveChain2 = r));
        if (req.method === "dusk_switchNetwork") {
          liveChain = "dusk:1";
          return MAINNET;
        }
        if (req.method === "dusk_profiles") return [PROFILE_0];
        return null;
      },
      on() {},
      off() {},
    };
    const w2 = createDuskWallet({ provider: eventless, storageKey: null });
    await w2.ensureChain({ chainId: "dusk:1" });
    resolveChain2("dusk:2");
    await new Promise((r) => setTimeout(r, 0));
    expect(w2.state.session.status === "connected" && w2.state.session.network).toMatchObject({
      chainId: "dusk:1",
      nodeUrl: MAINNET.nodeUrl,
    });

    // 3. Atomic provider state snapshot transitions disconnected -> connected in ONE step and
    // dual (profile + network) changes emit ONE transition without torn intermediate state.
    const atomic = createMockProvider({ uuid: "ext-atomic" });
    const w3 = createDuskWallet({ provider: atomic.provider, autoRefresh: false, storageKey: null });
    const seen: Array<[string, string | null, string | null]> = [];
    w3.subscribe((st) =>
      seen.push([
        st.session.status,
        st.session.status === "connected" ? st.session.profile.account : null,
        st.session.status !== "disconnected" ? (st.session.network?.chainId ?? null) : null,
      ])
    );
    // Simulate inpage.js applyProviderState: mutate all fields atomically, then emit in order.
    atomic.setState({ isAuthorized: true, chainId: "dusk:2", node: TESTNET, profiles: [PROFILE_0] });
    atomic.emit("chainChanged", "dusk:2");
    atomic.emit("duskNodeChanged", TESTNET);
    atomic.emit("profilesChanged", [PROFILE_0]);
    atomic.emit("connect", { chainId: "dusk:2" });
    // Now change BOTH profile and network in a single atomic snapshot.
    atomic.setState({ isAuthorized: true, chainId: "dusk:1", node: MAINNET, profiles: [PROFILE_1] });
    atomic.emit("chainChanged", "dusk:1");
    atomic.emit("duskNodeChanged", MAINNET);
    atomic.emit("profilesChanged", [PROFILE_1]);
    expect(seen).toEqual([
      ["disconnected", null, null],
      ["connected", ACCT_0, "dusk:2"],
      ["connected", ACCT_1, "dusk:1"],
    ]);
    // Unauthorized profilesChanged must stay disconnected.
    atomic.setState({ isAuthorized: false, profiles: [] });
    atomic.emit("profilesChanged", [PROFILE_0]);
    expect(w3.state.session).toEqual({ status: "disconnected" });

    w1.destroy();
    w2.destroy();
    w3.destroy();
  });

  it("honors newer authoritative provider state in connect(), keeps v0.4.1 compatibility, and handles disconnect edge cases", async () => {
    // 1. connect() never resurrects obsolete returned profile [PROFILE_0] over newer provider state.
    const ext = createMockProvider({ uuid: "ext-race" });
    const w1 = createDuskWallet({ provider: ext.provider, autoRefresh: false, storageKey: null });

    // (a) Newer state is unauthorized, no profiles.
    ext.setHandler((req) => {
      if (req.method === "dusk_requestProfiles") {
        ext.setState({ isAuthorized: false, profiles: [] });
        return [PROFILE_0];
      }
      return null;
    });
    await expect(w1.connect()).resolves.toEqual([]);
    expect(w1.state.session).toEqual({ status: "disconnected" });

    // (b) Newer state is authorized, locked (profiles: []).
    ext.setHandler((req) => {
      if (req.method === "dusk_requestProfiles") {
        ext.setState({ isAuthorized: true, chainId: "dusk:2", node: TESTNET, profiles: [] });
        ext.emit("connect", { chainId: "dusk:2" });
        return [PROFILE_0];
      }
      return null;
    });
    await expect(w1.connect()).resolves.toEqual([]);
    expect(w1.state.session).toEqual({ status: "locked", network: TESTNET });

    // (c) Newer state is authorized as PROFILE_1 (never emits disconnected -> B -> A).
    const accountsSeen: Array<string | null> = [];
    const unsub = w1.subscribe((st) =>
      accountsSeen.push(st.session.status === "connected" ? st.session.profile.account : null)
    );
    accountsSeen.length = 0;
    ext.setHandler((req) => {
      if (req.method === "dusk_requestProfiles") {
        ext.setState({ isAuthorized: true, chainId: "dusk:2", node: TESTNET, profiles: [PROFILE_1] });
        ext.emit("profilesChanged", [PROFILE_1]);
        return [PROFILE_0];
      }
      return null;
    });
    await expect(w1.connect()).resolves.toEqual([PROFILE_1]);
    expect(accountsSeen).toEqual([ACCT_1]);
    unsub();

    // (c2) Explicit empty [] from dusk_requestProfiles must NOT unmask a stale retained provider.profiles!
    ext.setState({ isAuthorized: true, chainId: "dusk:2", node: TESTNET, profiles: [PROFILE_1] });
    ext.setHandler((req) => (req.method === "dusk_requestProfiles" ? [] : null));
    await expect(w1.connect()).resolves.toEqual([]);
    expect(w1.state.session).toEqual({ status: "locked", network: TESTNET });

    // (d) v0.4.1 inpage.js pattern: first-time requestShieldedAddress where isAuthorized stays false
    // before the connect event still succeeds, while already-authorized -> false throws session_changed.
    const v041 = createMockProvider({
      uuid: "v041",
      initialAuthorized: false,
      initialChainId: "dusk:2",
      handler: (req) => {
        if (req.method === "dusk_requestShieldedAddress") {
          return { address: "3vV041Shielded", account: ACCT_0, profileId: PROFILE_0.profileId };
        }
        return null;
      },
    });
    const wV041 = createDuskWallet({ provider: v041.provider, autoRefresh: false, storageKey: null });
    await expect(wV041.requestShieldedAddress()).resolves.toMatchObject({ address: "3vV041Shielded" });
    expect(wV041.state.session.status).toBe("connected");
    // Now mark provider authorized, then flip to false mid-request without emitting disconnect.
    v041.setState({ isAuthorized: true, profiles: [PROFILE_0] });
    v041.setHandler((req) => {
      if (req.method === "dusk_requestShieldedAddress") {
        v041.setState({ isAuthorized: false, profiles: [] });
        return { address: "3vStale", account: ACCT_0, profileId: PROFILE_0.profileId };
      }
      return null;
    });
    await expect(wV041.requestShieldedAddress()).rejects.toMatchObject({ reason: "session_changed" });
    wV041.destroy();

    // 2. Confirmed disconnect() without an event still invalidates pending requestShieldedAddress().
    let resolveShieldedMin!: (v: unknown) => void;
    const minimal: DuskProvider = {
      isDusk: true,
      request: async (req) => {
        if (req.method === "dusk_requestProfiles") return [PROFILE_0];
        if (req.method === "dusk_requestShieldedAddress") {
          return new Promise((r) => {
            resolveShieldedMin = r;
          });
        }
        if (req.method === "dusk_disconnect") return true;
        return null;
      },
      on() {},
      off() {},
    };
    const wMin = createDuskWallet({ provider: minimal, autoRefresh: false, storageKey: null });
    await wMin.connect();
    const pMinShield = wMin.requestShieldedAddress();
    await expect(wMin.disconnect()).resolves.toBe(true);
    resolveShieldedMin({ address: "3vRevived", account: ACCT_0, profileId: PROFILE_0.profileId });
    await expect(pMinShield).rejects.toMatchObject({ reason: "session_changed" });
    expect(wMin.state.session).toEqual({ status: "disconnected" });
    wMin.destroy();

    // 3. Overlapping declined disconnects keep queued profilesChanged, and a real disconnect event
    // during pending disconnect clears prior queued events even when dusk_disconnect returns false.
    const discResolvers: Array<(v: boolean) => void> = [];
    const extOverlap = createMockProvider({
      uuid: "ext-overlap",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialProfiles: [PROFILE_0],
      handler: (req) =>
        req.method === "dusk_disconnect"
          ? new Promise((r) => discResolvers.push(r))
          : null,
    });
    const wOverlap = createDuskWallet({ provider: extOverlap.provider, autoRefresh: false, storageKey: null });
    const d1 = wOverlap.disconnect();
    extOverlap.setState({ isAuthorized: true, profiles: [PROFILE_1] });
    extOverlap.emit("profilesChanged", [PROFILE_1]);
    const d2 = wOverlap.disconnect();
    discResolvers[0]!(false);
    discResolvers[1]!(false);
    await expect(d1).resolves.toBe(false);
    await expect(d2).resolves.toBe(false);
    expect(wOverlap.state.session.status === "connected" && wOverlap.state.session.profile.account).toBe(ACCT_1);
    wOverlap.destroy();

    let resolveMinDisc!: (v: boolean) => void;
    const minListeners: Record<string, Array<(v?: unknown) => void>> = {};
    const minimalNoAuth: DuskProvider = {
      isDusk: true,
      request: async (req) => {
        if (req.method === "dusk_requestProfiles") return [PROFILE_0];
        if (req.method === "dusk_disconnect") return new Promise((r) => (resolveMinDisc = r));
        return null;
      },
      on(ev, fn) {
        (minListeners[ev] ??= []).push(fn);
      },
      off() {},
    };
    const wMinDisc = createDuskWallet({ provider: minimalNoAuth, autoRefresh: false, storageKey: null });
    await wMinDisc.connect();
    const dReal = wMinDisc.disconnect();
    for (const fn of minListeners.profilesChanged ?? []) fn([PROFILE_1]);
    for (const fn of minListeners.disconnect ?? []) fn({});
    resolveMinDisc(false);
    await expect(dReal).resolves.toBe(false);
    expect(wMinDisc.state.session).toEqual({ status: "disconnected" });

    // Direct sendTransaction with expected fails closed when disconnected.
    await expect(
      wMinDisc.sendTransaction({
        kind: "transfer",
        privacy: "public",
        to: ACCT_1,
        amount: "1",
        expected: { chainId: "dusk:2", account: ACCT_0 },
      })
    ).rejects.toMatchObject({ reason: "context_changed" });
    wMinDisc.destroy();
    w1.destroy();
  });

  it("keeps same-chain duskNodeChanged across profilesChanged/ensureChain and reconciles discovery after cancelled connect/shielded requests", async () => {
    // 1. Same-chain duskNodeChanged survives refresh -> profilesChanged -> refresh AND ensureChain({ nodeUrl }).
    const oldNode = { chainId: "dusk:0", nodeUrl: "http://127.0.0.1:8080", networkName: "Localnet" };
    const extNode = createMockProvider({
      uuid: "ext-node",
      initialAuthorized: true,
      initialChainId: "dusk:0",
      initialNode: oldNode,
      initialProfiles: [PROFILE_0],
      handler: (req) => {
        if (req.method === "dusk_switchNetwork") {
          extNode.emit("duskNodeChanged", { chainId: "dusk:0", nodeUrl: "http://127.0.0.1:18181" });
          return null;
        }
        if (req.method === "dusk_profiles") return [PROFILE_1];
        if (req.method === "dusk_chainId") return "dusk:0";
        if (req.method === "dusk_getCapabilities") {
          return { provider: "dusk", chainId: "dusk:0", nodeUrl: "http://127.0.0.1:18181" };
        }
        return null;
      },
    });
    const wNode = createDuskWallet({ provider: extNode.provider, autoRefresh: false, storageKey: null });
    await expect(wNode.ensureChain({ nodeUrl: "http://127.0.0.1:18181" })).resolves.toMatchObject({
      nodeUrl: "http://127.0.0.1:18181",
    });
    extNode.emit("profilesChanged", [PROFILE_1]);
    expect(wNode.state.session.status === "connected" && wNode.state.session.network?.nodeUrl).toBe(
      "http://127.0.0.1:18181"
    );
    await wNode.refresh();
    expect(wNode.state.session.status === "connected" && wNode.state.session.network?.nodeUrl).toBe(
      "http://127.0.0.1:18181"
    );
    wNode.destroy();

    // 2. Extension announced during a cancelled auto-selected web connect is adopted immediately.
    let rejectWeb!: (e: unknown) => void;
    const web = createMockProvider({
      uuid: "web-cancel",
      rdns: "network.dusk.web",
      transport: "web",
      handler: (req) => {
        if (req.method === "dusk_requestProfiles" || req.method === "dusk_requestShieldedAddress") {
          return new Promise((_r, rej) => {
            rejectWeb = rej;
          });
        }
        return null;
      },
    });
    const extLate = createMockProvider({
      uuid: "ext-late",
      rdns: "network.dusk.ext",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialProfiles: [PROFILE_0],
    });
    const wAuto = createDuskWallet({ providers: [web.detail], autoRefresh: false, storageKey: null });
    expect(wAuto.state.selectedProvider?.uuid).toBe("web-cancel");
    const pAuto = wAuto.connect();
    announceDuskProvider(extLate.detail);
    expect(wAuto.state.selectedProvider?.uuid).toBe("web-cancel");
    rejectWeb(Object.assign(new Error("Rejected"), { code: 4001 }));
    await expect(pAuto).rejects.toMatchObject({ reason: "user_rejected" });
    expect(wAuto.state.selectedProvider?.uuid).toBe("ext-late");
    wAuto.destroy();

    // 3. Saved missing extension announced during cancelled provisional connect
    // is adopted immediately without remaining preferredProviderMissing.
    {
      window.localStorage.setItem(
        DUSK_SELECTED_PROVIDER_STORAGE_KEY,
        JSON.stringify({ v: 1, rdns: "network.dusk.ext" })
      );
      const wPref = createDuskWallet({ providers: [web.detail], autoRefresh: false });
      expect(wPref.state.preferredProviderMissing).toBe(true);
      const p = wPref.connect({ providerId: "web-cancel" });
      announceDuskProvider(extLate.detail);
      expect(wPref.state.preferredProviderMissing).toBe(true);
      rejectWeb(Object.assign(new Error("Rejected"), { code: 4001 }));
      await expect(p).rejects.toMatchObject({ reason: "user_rejected" });
      expect(wPref.state.selectedProvider?.uuid).toBe("ext-late");
      expect(wPref.state.preferredProviderMissing).toBe(false);
      expect(wPref.state.session.status).toBe("connected");
      wPref.destroy();
    }

    // 4. Deferred discovery reconciles after empty unauthorized connect() AND session_changed too!
    for (const reason of ["empty", "session_changed"] as const) {
      let resolveWeb!: (v: unknown) => void;
      const web2 = createMockProvider({
        uuid: "web-rec",
        rdns: "network.dusk.web2",
        transport: "web",
        handler: (req) =>
          req.method === "dusk_requestProfiles" ? new Promise((r) => (resolveWeb = r)) : null,
      });
      window.localStorage.setItem(
        DUSK_SELECTED_PROVIDER_STORAGE_KEY,
        JSON.stringify({ v: 1, rdns: "network.dusk.ext" })
      );
      const wRec = createDuskWallet({ providers: [web2.detail], autoRefresh: false });
      const p = wRec.connect({ providerId: "web-rec" });
      announceDuskProvider(extLate.detail);
      expect(wRec.state.preferredProviderMissing).toBe(true);
      if (reason === "empty") {
        resolveWeb([]);
        await expect(p).resolves.toEqual([]);
      } else {
        web2.emit("disconnect");
        resolveWeb([PROFILE_0]);
        await expect(p).rejects.toMatchObject({ reason: "session_changed" });
      }
      expect(wRec.state.selectedProvider?.uuid).toBe("ext-late");
      expect(wRec.state.preferredProviderMissing).toBe(false);
      wRec.destroy();
    }
  });

  it("keeps cached capabilities consistent across live switches, blocks stale switchNetwork replies, updates simultaneous node+profile atomically, and pins _assertExpectedLocally", async () => {
    // 1. Already-cached testnet capabilities + delayed refresh() + live switch to mainnet -> mainnet caps!
    let resolveCaps!: (v: unknown) => void;
    const ext = createMockProvider({
      uuid: "ext-caps",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: TESTNET,
      initialProfiles: [PROFILE_0],
      handler: (req) => {
        if (req.method === "dusk_getCapabilities") {
          return { provider: "dusk", chainId: "dusk:2", nodeUrl: TESTNET.nodeUrl, networkName: "Testnet" };
        }
        if (req.method === "dusk_profiles") return [PROFILE_0];
        if (req.method === "dusk_chainId") return "dusk:2";
        return null;
      },
    });
    const w1 = createDuskWallet({ provider: ext.provider, autoRefresh: false, storageKey: null });
    await w1.refresh();
    expect(w1.state.capabilities?.chainId).toBe("dusk:2");

    ext.setHandler((req) => {
      if (req.method === "dusk_getCapabilities") return new Promise((r) => (resolveCaps = r));
      if (req.method === "dusk_profiles") return [PROFILE_0];
      if (req.method === "dusk_chainId") return "dusk:2";
      return null;
    });
    const ref2 = w1.refresh();
    ext.setState({ isAuthorized: true, chainId: "dusk:1", node: MAINNET, profiles: [PROFILE_0] });
    ext.emit("chainChanged", "dusk:1");
    ext.emit("duskNodeChanged", MAINNET);
    expect(w1.state.capabilities?.chainId).toBe("dusk:1");
    resolveCaps({ provider: "dusk", chainId: "dusk:2", nodeUrl: TESTNET.nodeUrl, networkName: "Testnet" });
    await ref2;
    expect(w1.state.capabilities?.chainId).toBe("dusk:1");
    expect(w1.state.capabilities?.nodeUrl).toBe(MAINNET.nodeUrl);

    // 1b. getCapabilities() resolving after live switch keeps newer network!
    const getCapsP = w1.getCapabilities();
    ext.setState({ isAuthorized: true, chainId: "dusk:2", node: TESTNET, profiles: [PROFILE_0] });
    ext.emit("chainChanged", "dusk:2");
    ext.emit("duskNodeChanged", TESTNET);
    resolveCaps({ provider: "dusk", chainId: "dusk:1", nodeUrl: MAINNET.nodeUrl, networkName: "Mainnet" });
    const returnedCaps = await getCapsP;
    expect(returnedCaps.chainId).toBe("dusk:2");
    expect(w1.state.capabilities?.chainId).toBe("dusk:2");
    w1.destroy();

    // 2. connect() background capabilities fetch resolving after switch to mainnet keeps mainnet caps!
    let resolveBgCaps!: (v: unknown) => void;
    const ext2 = createMockProvider({
      uuid: "ext-bg-caps",
      handler: (req) => {
        if (req.method === "dusk_requestProfiles") {
          ext2.setState({ isAuthorized: true, chainId: "dusk:2", node: TESTNET, profiles: [PROFILE_0] });
          return [PROFILE_0];
        }
        if (req.method === "dusk_getCapabilities") return new Promise((r) => (resolveBgCaps = r));
        return null;
      },
    });
    const w2 = createDuskWallet({ provider: ext2.provider, autoRefresh: false, storageKey: null });
    await w2.connect();
    ext2.setState({ isAuthorized: true, chainId: "dusk:1", node: MAINNET, profiles: [PROFILE_0] });
    ext2.emit("chainChanged", "dusk:1");
    ext2.emit("duskNodeChanged", MAINNET);
    resolveBgCaps({ provider: "dusk", chainId: "dusk:2", nodeUrl: TESTNET.nodeUrl, networkName: "Testnet" });
    await new Promise((r) => setTimeout(r, 0));
    expect(w2.state.capabilities?.chainId).toBe("dusk:1");
    expect(w2.state.capabilities?.nodeUrl).toBe(MAINNET.nodeUrl);
    w2.destroy();

    // 3. Stale switchNetwork() reply (switched to dusk:1, then user switched back to dusk:2 before reply)
    // does NOT revert session to dusk:1, and ensureChain({ chainId: "dusk:1" }) throws network_changed!
    let resolveSwitch!: (v: unknown) => void;
    const extSw = createMockProvider({
      uuid: "ext-sw",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: TESTNET,
      initialProfiles: [PROFILE_0],
      handler: (req) => {
        if (req.method === "dusk_switchNetwork") return new Promise((r) => (resolveSwitch = r));
        if (req.method === "dusk_chainId") return extSw.provider.chainId;
        return null;
      },
    });
    const wSw = createDuskWallet({ provider: extSw.provider, autoRefresh: false, storageKey: null });
    const ensureP = wSw.ensureChain({ chainId: "dusk:1" });
    extSw.setState({ isAuthorized: true, chainId: "dusk:1", node: MAINNET, profiles: [PROFILE_0] });
    extSw.emit("chainChanged", "dusk:1");
    extSw.setState({ isAuthorized: true, chainId: "dusk:2", node: TESTNET, profiles: [PROFILE_0] });
    extSw.emit("chainChanged", "dusk:2");
    extSw.emit("duskNodeChanged", TESTNET);
    resolveSwitch(MAINNET);
    await expect(ensureP).rejects.toMatchObject({ reason: "network_changed" });
    expect(wSw.state.session.status === "connected" && wSw.state.session.network?.chainId).toBe("dusk:2");

    // 4. Simultaneous same-chain node URL + profile change emits ONE atomic transition without stale profile!
    const sameChainNewNode = { chainId: "dusk:2", nodeUrl: "http://127.0.0.1:18181", networkName: "Testnet" };
    const transitions: Array<[string | null, string | null]> = [];
    const unsub = wSw.subscribe((st) =>
      transitions.push([
        st.session.status === "connected" ? st.session.profile.account : null,
        st.session.status !== "disconnected" ? (st.session.network?.nodeUrl ?? null) : null,
      ])
    );
    transitions.length = 0;
    extSw.setState({ isAuthorized: true, chainId: "dusk:2", node: sameChainNewNode, profiles: [PROFILE_1] });
    extSw.emit("duskNodeChanged", sameChainNewNode);
    extSw.emit("profilesChanged", [PROFILE_1]);
    expect(transitions).toEqual([[ACCT_1, "http://127.0.0.1:18181"]]);
    unsub();
    wSw.destroy();

    // 5. _assertExpectedLocally: disconnected rejects both chain-only and account-pinned;
    // locked rejects account-pinned & mismatched chain, while allowing matching chain-only through to unlock.
    const extLock = createMockProvider({
      uuid: "ext-lock",
      initialAuthorized: false,
      handler: (req) => (req.method === "dusk_signMessage" ? { signature: "0xaa", account: ACCT_0 } : null),
    });
    const wLock = createDuskWallet({ provider: extLock.provider, autoRefresh: false, storageKey: null });
    await expect(
      wLock.signMessage({ message: "hi", expected: { chainId: "dusk:2" } })
    ).rejects.toMatchObject({ reason: "context_changed" });
    await expect(
      wLock.signMessage({ message: "hi", expected: { account: ACCT_0 } })
    ).rejects.toMatchObject({ reason: "context_changed" });
    expect(extLock.calls.filter((c) => c.method === "dusk_signMessage")).toHaveLength(0);

    // Move to locked state on dusk:2 (authorized with empty profiles)
    extLock.setState({ isAuthorized: true, chainId: "dusk:2", node: TESTNET, profiles: [] });
    extLock.emit("connect", { chainId: "dusk:2" });
    expect(wLock.state.session).toEqual({ status: "locked", network: TESTNET });
    await expect(
      wLock.signMessage({ message: "hi", expected: { account: ACCT_0 } })
    ).rejects.toMatchObject({ reason: "context_changed" });
    await expect(
      wLock.signMessage({ message: "hi", expected: { chainId: "dusk:1" } })
    ).rejects.toMatchObject({ reason: "context_changed" });
    expect(extLock.calls.filter((c) => c.method === "dusk_signMessage")).toHaveLength(0);
    // Matching chain-only expected while locked is allowed through to wallet unlock prompt.
    await expect(
      wLock.signMessage({ message: "hi", expected: { chainId: "dusk:2" } })
    ).resolves.toMatchObject({ signature: "0xaa" });
    wLock.destroy();
  });

  it("classifies extension & request() sendTransaction outcomes fail-closed, auto-pins expected uniformly, and makes destroy() terminal & popup-owning", async () => {
    const HASH = "ab".repeat(32);
    // 1. Fail-closed outcome_unknown on extension across sendTransaction AND wallet.request("dusk_sendTransaction")
    for (const viaRequest of [false, true]) {
      const dispatch = (w: ReturnType<typeof createDuskWallet>) =>
        viaRequest
          ? w.request("dusk_sendTransaction", {
              kind: "transfer",
              privacy: "public",
              to: ACCT_1,
              amount: "1",
            })
          : w.sendTransaction({
              kind: "transfer",
              privacy: "public",
              to: ACCT_1,
              amount: "1",
            });

      // (a) Extension contentScript dropped background response (bare 4900) -> outcome_unknown
      const extDrop = createMockProvider({
        uuid: "ext-drop",
        initialAuthorized: true,
        initialChainId: "dusk:2",
        initialNode: TESTNET,
        initialProfiles: [PROFILE_0],
        handler: () => {
          throw { code: 4900, message: "The wallet stopped before it answered. Check its Activity before you try again." };
        },
      });
      const wDrop = createDuskWallet({ provider: extDrop.provider, autoRefresh: false, storageKey: null });
      await expect(dispatch(wDrop)).rejects.toSatisfy((e: unknown) =>
        isDuskError(e, "outcome_unknown") && e.submission === "unknown"
      );
      // Auto-pinned expected context was sent on the wire even without explicit expected!
      expect(extDrop.calls[0]?.expected).toEqual({ chainId: "dusk:2", account: ACCT_0 });
      wDrop.destroy();

      // (b) Extension walletEngine handed to node then lost connection ({ sent: "unknown", hash }) -> outcome_unknown + preserves hash
      const extEngine = createMockProvider({
        uuid: "ext-eng",
        initialAuthorized: true,
        initialChainId: "dusk:2",
        initialNode: TESTNET,
        initialProfiles: [PROFILE_0],
        handler: () => {
          throw { code: -32603, message: "connection lost", data: { sent: "unknown", hash: HASH } };
        },
      });
      const wEng = createDuskWallet({ provider: extEngine.provider, autoRefresh: false, storageKey: null });
      await expect(dispatch(wEng)).rejects.toSatisfy((e: unknown) =>
        isDuskError(e, "outcome_unknown") &&
        e.submission === "unknown" &&
        (e.data as { hash?: string })?.hash === HASH
      );
      wEng.destroy();

      // (c) Malformed/empty hash after dispatch -> outcome_unknown (never "internal")
      const extBadHash = createMockProvider({
        uuid: "ext-bad-hash",
        initialAuthorized: true,
        initialChainId: "dusk:2",
        initialNode: TESTNET,
        initialProfiles: [PROFILE_0],
        handler: () => ({ hash: "not-a-64-hex-hash" }),
      });
      const wBad = createDuskWallet({ provider: extBadHash.provider, autoRefresh: false, storageKey: null });
      await expect(dispatch(wBad)).rejects.toSatisfy((e: unknown) =>
        isDuskError(e, "outcome_unknown") && e.submission === "unknown"
      );
      wBad.destroy();

      // (d) Proven not-sent errors (4001, 4100, data.sent===false, context_changed, wrapped DuskError) -> submission === "not_sent"
      for (const sample of [
        { err: { code: 4001, message: "User rejected" }, reason: "user_rejected" as const },
        { err: { code: 4100, message: "Unauthorized" }, reason: "unauthorized" as const },
        { err: { code: -32603, message: "Insufficient funds", data: { sent: false } }, reason: "internal" as const },
        { err: new Error("wrapped", { cause: new DuskError("context_changed", "shifted", { code: 4900 }) }), reason: "context_changed" as const },
      ]) {
        const extSafe = createMockProvider({
          uuid: "ext-safe",
          initialAuthorized: true,
          initialChainId: "dusk:2",
          initialNode: TESTNET,
          initialProfiles: [PROFILE_0],
          handler: () => {
            throw sample.err;
          },
        });
        const wSafe = createDuskWallet({ provider: extSafe.provider, autoRefresh: false, storageKey: null });
        await expect(dispatch(wSafe)).rejects.toSatisfy((e: unknown) =>
          isDuskError(e, sample.reason) && e.submission === "not_sent"
        );
        wSafe.destroy();
      }
    }

    // 2. All signing methods auto-pin session context on extension too (and normalize wrapped DuskErrors!)
    const extSign = createMockProvider({
      uuid: "ext-sign",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: TESTNET,
      initialProfiles: [PROFILE_0],
      handler: (req) => {
        if (req.method === "dusk_signAuth") {
          throw new Error("wrapper", { cause: new DuskError("user_rejected", "denied", { code: 4001 }) });
        }
        return { account: ACCT_0, signature: "0x11" };
      },
    });
    const wSign = createDuskWallet({ provider: extSign.provider, autoRefresh: false, storageKey: null });
    await wSign.signMessage({ message: "hi" });
    expect(extSign.calls.at(-1)?.expected).toEqual({ chainId: "dusk:2", account: ACCT_0 });
    await expect(wSign.signAuth({ nonce: "n1" })).rejects.toSatisfy((e: unknown) =>
      isDuskError(e, "user_rejected")
    );
    wSign.destroy();

    // 3. destroy() is terminal even for connect({ providerId }) and ensureChain(), and destroys configured popup providers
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

    // 4. Wrapped uncertainty, explicit submission: "unknown", malformed optional metadata,
    // params.expected on request("dusk_sendTransaction"), and destroy() halting background continuations
    for (const viaRequest of [false, true]) {
      const dispatch = (w: ReturnType<typeof createDuskWallet>) =>
        viaRequest
          ? w.request("dusk_sendTransaction", {
              kind: "transfer",
              privacy: "public",
              to: ACCT_1,
              amount: "1",
            })
          : w.sendTransaction({
              kind: "transfer",
              privacy: "public",
              to: ACCT_1,
              amount: "1",
            });

      for (const errPayload of [
        {
          code: 4100,
          message: "Unauthorized",
          data: { detail: "wrapper", hash: "ee".repeat(32) },
          cause: { code: -32603, data: { sent: "unknown", hash: HASH } },
        },
        new DuskError("unauthorized", "Unauthorized", { code: 4100, submission: "unknown" }),
        Object.assign(new Error("Cross-package unauthorized"), {
          name: "DuskError",
          reason: "unauthorized",
          code: 4100,
          submission: "unknown",
        }),
        {
          code: 4900,
          data: { reason: "outcome_unknown", sent: "unknown", hash: HASH },
          cause: new DuskError("user_rejected", "User rejected", { code: 4001 }),
        },
      ]) {
        const extUnc = createMockProvider({
          uuid: "ext-unc",
          initialAuthorized: true,
          initialChainId: "dusk:2",
          initialNode: TESTNET,
          initialProfiles: [PROFILE_0],
          handler: () => {
            throw errPayload;
          },
        });
        const wUnc = createDuskWallet({ provider: extUnc.provider, autoRefresh: false, storageKey: null });
        await expect(dispatch(wUnc)).rejects.toSatisfy((e: unknown) =>
          isDuskError(e, "outcome_unknown") && e.submission === "unknown"
        );
        wUnc.destroy();
      }

      // Malformed optional nonce / nullifiers must NEVER throw TypeError or discard a valid 64-hex hash!
      const extMeta = createMockProvider({
        uuid: "ext-meta",
        initialAuthorized: true,
        initialChainId: "dusk:2",
        initialNode: TESTNET,
        initialProfiles: [PROFILE_0],
        handler: () => ({
          hash: HASH,
          nonce: { toString: null },
          nullifiers: ["ok", { toString: null }],
        }),
      });
      const wMeta = createDuskWallet({ provider: extMeta.provider, autoRefresh: false, storageKey: null });
      const res = (await dispatch(wMeta)) as { hash: string; nonce?: string; nullifiers?: readonly string[] };
      expect(res.hash).toBe(HASH);
      expect(res.nonce).toBeUndefined();
      expect(res.nullifiers).toBeUndefined();
      wMeta.destroy();
    }

    // request("dusk_sendTransaction", { ..., expected }) honors and strips params.expected,
    // rejects conflicting params.expected vs 3rd-arg expected, and classifies invalid expected as not_sent!
    const extReqExp = createMockProvider({
      uuid: "ext-req-exp",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: TESTNET,
      initialProfiles: [PROFILE_0],
      handler: () => ({ hash: HASH }),
    });
    const wReqExp = createDuskWallet({ provider: extReqExp.provider, autoRefresh: false, storageKey: null });
    await expect(
      wReqExp.request("dusk_sendTransaction", {
        kind: "transfer",
        privacy: "public",
        to: ACCT_1,
        amount: "1",
        expected: { chainId: "dusk:1" },
      })
    ).rejects.toSatisfy((e: unknown) => isDuskError(e, "context_changed") && e.submission === "not_sent");
    await expect(
      wReqExp.request(
        "dusk_sendTransaction",
        {
          kind: "transfer",
          privacy: "public",
          to: ACCT_1,
          amount: "1",
          expected: { account: ACCT_1 },
        },
        { account: ACCT_0 }
      )
    ).rejects.toSatisfy((e: unknown) => isDuskError(e, "invalid_params") && e.submission === "not_sent");
    await expect(
      wReqExp.request(
        "dusk_sendTransaction",
        {
          kind: "transfer",
          privacy: "public",
          to: ACCT_1,
          amount: "1",
          expected: { chainId: "dusk:1" },
        },
        { chainId: "dusk:2" }
      )
    ).rejects.toSatisfy((e: unknown) => isDuskError(e, "invalid_params") && e.submission === "not_sent");
    for (const badExpected of [{ chainId: "invalid-chain" }, null, false, 0, ""] as unknown[]) {
      await expect(
        wReqExp.request("dusk_sendTransaction", {
          kind: "transfer",
          privacy: "public",
          to: ACCT_1,
          amount: "1",
          expected: badExpected,
        })
      ).rejects.toSatisfy((e: unknown) => isDuskError(e, "invalid_params") && e.submission === "not_sent");
      await expect(
        wReqExp.request(
          "dusk_sendTransaction",
          { kind: "transfer", privacy: "public", to: ACCT_1, amount: "1" },
          badExpected as never
        )
      ).rejects.toSatisfy((e: unknown) => isDuskError(e, "invalid_params") && e.submission === "not_sent");
    }
    expect(extReqExp.calls).toHaveLength(0);
    await wReqExp.request("dusk_sendTransaction", {
      kind: "transfer",
      privacy: "public",
      to: ACCT_1,
      amount: "1",
      expected: { chainId: "dusk:2", account: ACCT_0 },
    });
    expect(extReqExp.calls[0]?.expected).toEqual({ chainId: "dusk:2", account: ACCT_0 });
    expect("expected" in (extReqExp.calls[0]?.params as Record<string, unknown>)).toBe(false);
    wReqExp.destroy();

    // destroy() inside a connect() subscriber blocks background dusk_getCapabilities, and
    // destroy() during pending unsupported balance/gas calls blocks node fetch() fallback!
    const extBg = createMockProvider({
      uuid: "ext-bg",
      handler: (req) => {
        if (req.method === "dusk_requestProfiles") {
          extBg.setState({ isAuthorized: true, chainId: "dusk:2", node: TESTNET, profiles: [PROFILE_0] });
          return [PROFILE_0];
        }
        return null;
      },
    });
    const wBg = createDuskWallet({ provider: extBg.provider, autoRefresh: false, storageKey: null });
    wBg.subscribe((st) => {
      if (st.session.status === "connected") wBg.destroy();
    });
    await wBg.connect();
    await new Promise((r) => setTimeout(r, 0));
    expect(extBg.calls.filter((c) => c.method === "dusk_getCapabilities")).toHaveLength(0);

    let rejectBal!: (e: unknown) => void;
    let rejectGas!: (e: unknown) => void;
    const nodeFetch = vi.fn();
    const extNodeStop = createMockProvider({
      uuid: "ext-node-stop",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: TESTNET,
      initialProfiles: [PROFILE_0],
      handler: (req) => {
        if (req.method === "dusk_getPublicBalance") return new Promise((_r, rej) => (rejectBal = rej));
        if (req.method === "dusk_estimateGas") return new Promise((_r, rej) => (rejectGas = rej));
        return null;
      },
    });
    const wNodeStop = createDuskWallet({
      provider: extNodeStop.provider,
      nodeUrl: TESTNET.nodeUrl,
      fetch: nodeFetch as unknown as typeof fetch,
      autoRefresh: false,
      storageKey: null,
    });
    const pBal = wNodeStop.getPublicBalance();
    const pGas = wNodeStop.estimateGas();
    wNodeStop.destroy();
    rejectBal({ code: 4200, message: "Unsupported" });
    rejectGas({ code: 4200, message: "Unsupported" });
    await expect(pBal).rejects.toMatchObject({ reason: "disconnected" });
    await expect(pGas).rejects.toMatchObject({ reason: "disconnected" });
    expect(nodeFetch).not.toHaveBeenCalled();
  });
});
