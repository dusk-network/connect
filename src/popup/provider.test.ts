import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DuskWalletDisconnectedError,
  DuskWalletOutcomeUnknownError,
  DuskWalletUnauthorizedError,
  DuskWalletUnsupportedMethodError,
  DuskWalletUserRejectedError,
  ERROR_CODES,
} from "../errors.js";
import { DUSK_SELECTED_PROVIDER_STORAGE_KEY } from "../discovery.js";
import { createDuskWallet } from "../wallet.js";
import {
  POPUP_PROTOCOL_ID,
  POPUP_PROTOCOL_VERSION,
  encodePopupEnvelope,
  parsePopupEnvelope,
  randomHex16,
  type PopupEnvelope,
  type PopupReqMessage,
} from "./protocol.js";
import {
  createWebPopupProvider,
  createWebPopupProviderDetail,
  isWebPopupProvider,
} from "./provider.js";

const WALLET_ORIGIN = "https://wallet.dusk.network";
const CONNECT_URL = `${WALLET_ORIGIN}/connect.html`;
const DAPP_ORIGIN = "https://bridge.dusk.network";
const SAMPLE_ACCOUNT = "2Z8mTestAccount1111111111111111111111111111111111111111111111111";

type FakePopup = {
  closed: boolean;
  sent: Array<{ raw: unknown; targetOrigin: string }>;
  focused: number;
  postMessage: (data: unknown, targetOrigin: string) => void;
  close: () => void;
  focus: () => void;
};

function createFakeHostWindow(opts: { blockPopups?: boolean } = {}) {
  const listeners = new Map<string, Set<(event: any) => void>>();
  const popups: FakePopup[] = [];
  let blockPopups = opts.blockPopups === true;

  const hostWin: any = {
    location: { origin: DAPP_ORIGIN },
    addEventListener(type: string, fn: (event: any) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (event: any) => void) {
      listeners.get(type)?.delete(fn);
    },
    open() {
      if (blockPopups) return null;
      const popup: FakePopup = {
        closed: false,
        sent: [],
        focused: 0,
        postMessage(data: unknown, targetOrigin: string) {
          popup.sent.push({ raw: data, targetOrigin });
        },
        close() {
          popup.closed = true;
        },
        focus() {
          popup.focused++;
        },
      };
      popups.push(popup);
      return popup;
    },
  };

  function dispatchFromPopup(
    popup: FakePopup | object,
    data: unknown,
    overrides: { origin?: string; ports?: unknown[] } = {}
  ) {
    const event = {
      origin: overrides.origin ?? WALLET_ORIGIN,
      source: popup,
      data,
      ports: overrides.ports ?? [],
    };
    for (const fn of [...(listeners.get("message") ?? [])]) {
      fn(event);
    }
  }

  function sendEnvelopeFromPopup(popup: FakePopup, envelope: PopupEnvelope, origin = WALLET_ORIGIN) {
    dispatchFromPopup(popup, encodePopupEnvelope(envelope), { origin });
  }

  return {
    hostWin: hostWin as Window,
    popups,
    setBlockPopups(next: boolean) {
      blockPopups = next;
    },
    dispatchFromPopup,
    sendEnvelopeFromPopup,
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function lastReqSentTo(popup: FakePopup): PopupReqMessage {
  const last = popup.sent.at(-1);
  if (!last) throw new Error("No message sent to popup");
  expect(last.targetOrigin).toBe(WALLET_ORIGIN);
  const parsed = parsePopupEnvelope(last.raw);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok || parsed.msg.type !== "REQ") {
    throw new Error(`Expected REQ envelope, got ${JSON.stringify(parsed)}`);
  }
  return parsed.msg;
}

const flushMicrotasks = () => Promise.resolve().then(() => Promise.resolve());

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("createWebPopupProvider", () => {
  it("opens 0 popups for non-interactive reads, never invents walletVersion, and rejects unsupported node reads with 4200", async () => {
    const env = createFakeHostWindow();
    const provider = createWebPopupProvider({ connectUrl: CONNECT_URL, windowRef: env.hostWin });

    expect(isWebPopupProvider(provider)).toBe(true);
    expect(provider.isDusk).toBe(true);
    expect(provider.isConnected()).toBe(true);
    expect(provider.isAuthorized).toBe(false);
    expect(provider.chainId).toBeNull();
    expect(provider.profiles).toEqual([]);

    const caps = await provider.request<any>({ method: "dusk_getCapabilities" });
    expect(caps.provider).toBe("dusk-web-popup");
    expect(caps.chainId).toBeUndefined();
    expect(caps.nodeUrl).toBeUndefined();
    expect(caps.walletVersion).toBeUndefined();
    expect(caps.limits.maxFnNameChars).toBe(64);

    expect(await provider.request({ method: "dusk_chainId" })).toBeNull();
    expect(await provider.request({ method: "dusk_profiles" })).toEqual([]);
    expect(env.popups).toHaveLength(0);

    await expect(provider.request({ method: "dusk_getPublicBalance" })).rejects.toMatchObject({
      code: ERROR_CODES.UNSUPPORTED,
    });
    await expect(provider.request({ method: "dusk_estimateGas" })).rejects.toMatchObject({
      code: ERROR_CODES.UNSUPPORTED,
    });
    expect(env.popups).toHaveLength(0);

    provider.destroy();
  });

  it("blocks internal methods, custom nodeUrl, and out-of-range byte arrays without opening a popup", async () => {
    const env = createFakeHostWindow();
    const provider = createWebPopupProvider({ connectUrl: CONNECT_URL, windowRef: env.hostWin });

    for (const internal of ["DUSK_UI_RECOVERY_PHRASE", "DUSK_UI_UNLOCK", "DUSK_PENDING_DECISION", "eth_accounts"]) {
      await expect(provider.request({ method: internal })).rejects.toMatchObject({
        code: ERROR_CODES.METHOD_NOT_FOUND,
      });
    }

    await expect(
      provider.request({ method: "dusk_switchNetwork", params: [{ nodeUrl: "https://evil.example" }] })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });

    await expect(
      provider.request({ method: "dusk_switchNetwork", params: [{ chainId: "dusk:999" }] })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });

    // GPT P2#9: invalid numeric byte array [256] must NOT silently coerce to 0x00!
    await expect(
      provider.request({ method: "dusk_signMessage", params: { message: [0, 256] } })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });

    await expect(
      provider.request({ method: "dusk_signMessage", params: { message: [-1] } })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });

    expect(env.popups).toHaveLength(0);
    provider.destroy();
  });

  it("preserves expected across connect + switchNetwork + closed prepared popup, runs PING/PONG, and returns plain objects", async () => {
    const env = createFakeHostWindow();
    const provider = createWebPopupProvider({ connectUrl: CONNECT_URL, windowRef: env.hostWin });

    // Prepare flow with expected account/chain pinned for the transaction
    expect(
      provider.prepareFromGesture({
        keepOpenForFlow: true,
        expected: { chainId: "dusk:1", account: SAMPLE_ACCOUNT },
      })
    ).toBe(true);
    expect(env.popups).toHaveLength(1);
    const popup = env.popups[0]!;
    const boot = randomHex16();

    // 1. Connect MUST NOT consume `expected`!
    const connectP = provider.request<any[]>({ method: "dusk_requestProfiles" });
    env.sendEnvelopeFromPopup(popup, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "READY",
      boot,
    });
    await vi.waitFor(() => expect(popup.sent).toHaveLength(1));
    const req1 = lastReqSentTo(popup);
    expect(req1.method).toBe("dusk_requestProfiles");
    expect(req1.expected).toBeUndefined();
    expect("keepOpen" in req1).toBe(false);

    const profile = { profileId: "profile-0", account: SAMPLE_ACCOUNT };
    env.sendEnvelopeFromPopup(popup, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "RES",
      boot,
      sessionId: req1.sessionId,
      requestId: req1.requestId,
      ok: true,
      result: [profile],
      state: {
        authorized: true,
        walletVersion: "0.4.1",
        chainId: "dusk:2",
        nodeUrl: "https://testnet.nodes.dusk.network",
        networkName: "Testnet",
        profiles: [profile],
      },
    });
    const connectRes = await connectP;
    expect(connectRes).toEqual([profile]);
    // Plain prototype (not Object.create(null))
    expect(Object.getPrototypeOf(connectRes[0])).toBe(Object.prototype);
    expect(String(connectRes[0])).toBe("[object Object]");
    expect((await provider.request<any>({ method: "dusk_getCapabilities" })).walletVersion).toBe("0.4.1");

    // 2. Switch network MUST NOT consume `expected`!
    const switchP = provider.request({ method: "dusk_switchNetwork", params: [{ chainId: "dusk:1" }] });
    await vi.waitFor(() => expect(popup.sent).toHaveLength(2));
    const req2 = lastReqSentTo(popup);
    expect(req2.method).toBe("dusk_switchNetwork");
    expect(req2.expected).toBeUndefined();

    env.sendEnvelopeFromPopup(popup, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "RES",
      boot,
      sessionId: req2.sessionId,
      requestId: req2.requestId,
      ok: true,
      result: null,
      state: {
        authorized: true,
        chainId: "dusk:1",
        nodeUrl: "https://nodes.dusk.network",
        networkName: "Mainnet",
      },
    });
    expect(await switchP).toBeNull();

    // 3. Even if the prepared popup closes before sendTransaction, reopening STILL preserves `expected`!
    popup.close();
    const sendP = provider.request<any>({
      method: "dusk_sendTransaction",
      params: {
        kind: "contract_call",
        privacy: "public",
        contractId: new Uint8Array(32).fill(0xab),
        fnName: "deposit",
        fnArgs: new Uint8Array([1, 2, 3, 4]),
        deposit: "1000000000",
      },
    });
    expect(env.popups).toHaveLength(2);
    const popup2 = env.popups[1]!;
    const boot2 = randomHex16();
    env.sendEnvelopeFromPopup(popup2, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "READY",
      boot: boot2,
    });
    await vi.waitFor(() => expect(popup2.sent).toHaveLength(1));
    const req3 = lastReqSentTo(popup2);
    expect(req3.method).toBe("dusk_sendTransaction");
    expect(req3.expected).toEqual({ chainId: "dusk:1", account: SAMPLE_ACCOUNT });
    expect((req3.params as any).fnArgs).toBe("0x01020304");
    expect((req3.params as any).contractId).toBe("0x" + "ab".repeat(32));

    // Wallet issues pre-execution PING -> SDK replies with matching PONG strictly to walletOrigin
    const nonce = randomHex16();
    env.sendEnvelopeFromPopup(popup2, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "PING",
      boot: boot2,
      sessionId: req3.sessionId,
      requestId: req3.requestId,
      nonce,
    });
    expect(popup2.sent).toHaveLength(2);
    const pongParsed = parsePopupEnvelope(popup2.sent[1]!.raw);
    expect(pongParsed.ok && pongParsed.msg.type === "PONG" && pongParsed.msg.nonce === nonce).toBe(true);
    expect(popup2.sent[1]!.targetOrigin).toBe(WALLET_ORIGIN);

    env.sendEnvelopeFromPopup(popup2, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "RES",
      boot: boot2,
      sessionId: req3.sessionId,
      requestId: req3.requestId,
      ok: true,
      result: { hash: "0xdeadbeef", nonce: "7" },
    });
    const txRes = await sendP;
    expect(txRes).toEqual({ hash: "0xdeadbeef", nonce: "7" });
    expect(Object.getPrototypeOf(txRes)).toBe(Object.prototype);
    expect(popup2.closed).toBe(true);

    provider.destroy();
  });

  it("auto-pins cached chainId & account on dusk_sendTransaction and reuses non-terminal popup within flowGraceMs", async () => {
    vi.useFakeTimers();
    const env = createFakeHostWindow();
    const provider = createWebPopupProvider({
      connectUrl: CONNECT_URL,
      windowRef: env.hostWin,
      flowGraceMs: 2_000,
    });

    // Connect WITHOUT calling prepareFromGesture
    const connectP = provider.request({ method: "dusk_requestProfiles" });
    const popup = env.popups[0]!;
    const boot = randomHex16();
    env.sendEnvelopeFromPopup(popup, { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY", boot });
    await flushMicrotasks();
    const r1 = lastReqSentTo(popup);
    env.sendEnvelopeFromPopup(popup, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "RES",
      boot,
      sessionId: r1.sessionId,
      requestId: r1.requestId,
      ok: true,
      result: [{ profileId: "p0", account: SAMPLE_ACCOUNT }],
      state: { authorized: true, chainId: "dusk:2" },
    });
    await connectP;
    expect(popup.closed).toBe(false);

    // Immediately chained sendTransaction reuses the live popup & auto-pins cached chainId + account!
    const sendP = provider.request({
      method: "dusk_sendTransaction",
      params: { kind: "transfer", privacy: "public", to: SAMPLE_ACCOUNT, amount: "10" },
    });
    await flushMicrotasks();
    expect(env.popups).toHaveLength(1);
    const r2 = lastReqSentTo(popup);
    expect(r2.expected).toEqual({ chainId: "dusk:2", account: SAMPLE_ACCOUNT });
    env.sendEnvelopeFromPopup(popup, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "RES",
      boot,
      sessionId: r2.sessionId,
      requestId: r2.requestId,
      ok: true,
      result: { hash: "0x1", nonce: "0" },
    });
    await sendP;
    expect(popup.closed).toBe(true);

    // If a non-terminal popup stays idle past flowGraceMs, it auto-closes cleanly
    const connect2P = provider.request({ method: "dusk_requestProfiles" });
    const popup2 = env.popups[1]!;
    const boot2 = randomHex16();
    env.sendEnvelopeFromPopup(popup2, { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY", boot: boot2 });
    await flushMicrotasks();
    const r3 = lastReqSentTo(popup2);
    env.sendEnvelopeFromPopup(popup2, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "RES",
      boot: boot2,
      sessionId: r3.sessionId,
      requestId: r3.requestId,
      ok: true,
      result: [{ profileId: "p0", account: SAMPLE_ACCOUNT }],
    });
    await connect2P;
    expect(popup2.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(2_100);
    expect(popup2.closed).toBe(true);

    provider.destroy();
  });

  it("allows a connect event listener to immediately start the next RPC without hitting popup_closed", async () => {
    const env = createFakeHostWindow();
    const provider = createWebPopupProvider({
      connectUrl: CONNECT_URL,
      windowRef: env.hostWin,
      flowGraceMs: 0, // even with grace disabled, retiring BEFORE emitting listeners lets a new popup open cleanly
    });

    let followUpP: Promise<unknown> | null = null;
    provider.on("connect", () => {
      followUpP = provider.request({ method: "dusk_switchNetwork", params: [{ chainId: "dusk:1" }] });
    });

    const connectP = provider.request({ method: "dusk_requestProfiles" });
    const p1 = env.popups[0]!;
    const boot1 = randomHex16();
    env.sendEnvelopeFromPopup(p1, { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY", boot: boot1 });
    await vi.waitFor(() => expect(p1.sent).toHaveLength(1));
    const r1 = lastReqSentTo(p1);
    env.sendEnvelopeFromPopup(p1, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "RES",
      boot: boot1,
      sessionId: r1.sessionId,
      requestId: r1.requestId,
      ok: true,
      result: [{ profileId: "p0", account: SAMPLE_ACCOUNT }],
      state: { authorized: true, chainId: "dusk:2" },
    });
    await connectP;
    expect(p1.closed).toBe(true);
    expect(followUpP).not.toBeNull();
    expect(env.popups).toHaveLength(2);

    const p2 = env.popups[1]!;
    const boot2 = randomHex16();
    env.sendEnvelopeFromPopup(p2, { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY", boot: boot2 });
    await vi.waitFor(() => expect(p2.sent).toHaveLength(1));
    const r2 = lastReqSentTo(p2);
    env.sendEnvelopeFromPopup(p2, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "RES",
      boot: boot2,
      sessionId: r2.sessionId,
      requestId: r2.requestId,
      ok: true,
      result: null,
    });
    expect(await followUpP).toBeNull();
    provider.destroy();
  });

  it("genuinely rejects spoofed READY, PING, and RES envelopes (distinct boots/sessions/ids) and fails closed on reload", async () => {
    const env = createFakeHostWindow();
    const provider = createWebPopupProvider({ connectUrl: CONNECT_URL, windowRef: env.hostWin });

    const reqP = provider.request({
      method: "dusk_sendTransaction",
      params: { kind: "transfer", privacy: "public", to: SAMPLE_ACCOUNT, amount: "100" },
    });
    const popup = env.popups[0]!;
    const realBoot = randomHex16();

    // Every spoof uses a DISTINCT boot; wait microtasks so any broken check would visibly dispatch REQ!
    env.sendEnvelopeFromPopup(
      popup,
      { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY", boot: randomHex16() },
      "https://evil.example"
    );
    env.dispatchFromPopup(
      { fake: true },
      encodePopupEnvelope({ protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY", boot: randomHex16() })
    );
    env.dispatchFromPopup(
      popup,
      encodePopupEnvelope({ protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY", boot: randomHex16() }),
      { ports: [{}] }
    );
    env.dispatchFromPopup(popup, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "READY",
      boot: randomHex16(),
    });
    await flushMicrotasks();
    expect(popup.sent).toHaveLength(0);

    // Legitimate READY binds realBoot
    env.sendEnvelopeFromPopup(popup, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "READY",
      boot: realBoot,
    });
    await flushMicrotasks();
    expect(popup.sent).toHaveLength(1);
    const req = lastReqSentTo(popup);
    expect(req.boot).toBe(realBoot);

    // Spoofed PINGs with wrong boot, wrong sessionId, wrong requestId, wrong origin, MessagePort -> ZERO PONGs!
    for (const badPing of [
      { env: { protocol: POPUP_PROTOCOL_ID, v: 1 as const, type: "PING" as const, boot: randomHex16(), sessionId: req.sessionId, requestId: req.requestId, nonce: randomHex16() } },
      { env: { protocol: POPUP_PROTOCOL_ID, v: 1 as const, type: "PING" as const, boot: realBoot, sessionId: randomHex16(), requestId: req.requestId, nonce: randomHex16() } },
      { env: { protocol: POPUP_PROTOCOL_ID, v: 1 as const, type: "PING" as const, boot: realBoot, sessionId: req.sessionId, requestId: "wrong-req", nonce: randomHex16() } },
      { env: { protocol: POPUP_PROTOCOL_ID, v: 1 as const, type: "PING" as const, boot: realBoot, sessionId: req.sessionId, requestId: req.requestId, nonce: randomHex16() }, origin: "https://evil.example" },
      { env: { protocol: POPUP_PROTOCOL_ID, v: 1 as const, type: "PING" as const, boot: realBoot, sessionId: req.sessionId, requestId: req.requestId, nonce: randomHex16() }, ports: [{}] },
    ]) {
      env.dispatchFromPopup(popup, encodePopupEnvelope(badPing.env), {
        ...(badPing.origin ? { origin: badPing.origin } : {}),
        ...(badPing.ports ? { ports: badPing.ports } : {}),
      });
    }
    await flushMicrotasks();
    expect(popup.sent).toHaveLength(1); // still only REQ, zero PONGs!

    // Spoofed RES with wrong boot, wrong sessionId, wrong requestId, wrong origin -> reqP stays pending!
    let settledEarly = false;
    void reqP.then(
      () => {
        settledEarly = true;
      },
      () => {
        settledEarly = true;
      }
    );
    for (const badRes of [
      { boot: randomHex16(), sessionId: req.sessionId, requestId: req.requestId },
      { boot: realBoot, sessionId: randomHex16(), requestId: req.requestId },
      { boot: realBoot, sessionId: req.sessionId, requestId: "wrong-req" },
    ]) {
      env.sendEnvelopeFromPopup(popup, {
        protocol: POPUP_PROTOCOL_ID,
        v: POPUP_PROTOCOL_VERSION,
        type: "RES",
        ...badRes,
        ok: true,
        result: { hash: "0xspoofed" },
      });
    }
    await flushMicrotasks();
    expect(settledEarly).toBe(false);

    // Second READY with new boot (popup navigated/reloaded) fails closed with DuskWalletOutcomeUnknownError!
    env.sendEnvelopeFromPopup(popup, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "READY",
      boot: randomHex16(),
    });
    await expect(reqP).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DuskWalletOutcomeUnknownError &&
        err.code === ERROR_CODES.DISCONNECTED &&
        (err.data as any)?.reason === "outcome_unknown"
    );
    expect(popup.closed).toBe(true);
    provider.destroy();
  });

  it("enforces -32002 before disconnect, performs wallet-backed disconnect on cold pages, and clears chain/node state", async () => {
    const env = createFakeHostWindow();
    const provider = createWebPopupProvider({ connectUrl: CONNECT_URL, windowRef: env.hostWin });
    const disconnected: unknown[] = [];
    const profilesEvents: unknown[] = [];
    provider.on("disconnect", (p) => disconnected.push(p));
    provider.on("profilesChanged", (p) => profilesEvents.push(p));

    // 1. Cold page disconnect STILL hits wallet popup (never claims true from empty page cache!)
    const coldDiscP = provider.request({ method: "dusk_disconnect" });
    expect(env.popups).toHaveLength(1);
    const pCold = env.popups[0]!;
    const bootCold = randomHex16();
    env.sendEnvelopeFromPopup(pCold, { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY", boot: bootCold });
    await vi.waitFor(() => expect(pCold.sent).toHaveLength(1));
    const rCold = lastReqSentTo(pCold);
    expect(rCold.method).toBe("dusk_disconnect");
    env.sendEnvelopeFromPopup(pCold, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "RES",
      boot: bootCold,
      sessionId: rCold.sessionId,
      requestId: rCold.requestId,
      ok: true,
      result: true,
    });
    expect(await coldDiscP).toBe(true);

    // 2. Disconnect while connect is in flight MUST reject with -32002!
    const connectP = provider.request({ method: "dusk_requestProfiles" });
    await expect(provider.request({ method: "dusk_disconnect" })).rejects.toMatchObject({
      code: ERROR_CODES.REQUEST_PENDING,
    });

    const p1 = env.popups[1]!;
    const boot1 = randomHex16();
    env.sendEnvelopeFromPopup(p1, { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY", boot: boot1 });
    await vi.waitFor(() => expect(p1.sent).toHaveLength(1));
    const r1 = lastReqSentTo(p1);
    env.sendEnvelopeFromPopup(p1, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "RES",
      boot: boot1,
      sessionId: r1.sessionId,
      requestId: r1.requestId,
      ok: true,
      result: [{ profileId: "p0", account: SAMPLE_ACCOUNT }],
      state: {
        authorized: true,
        chainId: "dusk:2",
        nodeUrl: "https://testnet.nodes.dusk.network",
        networkName: "Testnet",
      },
    });
    await connectP;

    // 3. Disconnect clears chainId, nodeUrl, networkName so reconnect without state.nodeUrl does NOT resurrect old node!
    const discP = provider.request({ method: "dusk_disconnect" });
    const p2 = env.popups[1]!; // reused live popup within grace window!
    await vi.waitFor(() => expect(p2.sent).toHaveLength(2));
    const r2 = lastReqSentTo(p2);
    expect(r2.method).toBe("dusk_disconnect");
    env.sendEnvelopeFromPopup(p2, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "RES",
      boot: boot1,
      sessionId: r2.sessionId,
      requestId: r2.requestId,
      ok: true,
      result: true,
    });
    expect(await discP).toBe(true);
    expect(provider.isAuthorized).toBe(false);
    expect(provider.chainId).toBeNull();
    expect(disconnected).toHaveLength(1);
    expect(profilesEvents.at(-1)).toEqual([]);

    // Reconnect omitting state.nodeUrl -> capabilities must NOT resurrect old testnet nodeUrl!
    const reconnectP = provider.request({ method: "dusk_requestProfiles" });
    const p3 = env.popups[2]!;
    const boot3 = randomHex16();
    env.sendEnvelopeFromPopup(p3, { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY", boot: boot3 });
    await vi.waitFor(() => expect(p3.sent).toHaveLength(1));
    const r3 = lastReqSentTo(p3);
    env.sendEnvelopeFromPopup(p3, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "RES",
      boot: boot3,
      sessionId: r3.sessionId,
      requestId: r3.requestId,
      ok: true,
      result: [{ profileId: "p0", account: SAMPLE_ACCOUNT }],
      state: { authorized: true, chainId: "dusk:1" },
    });
    await reconnectP;
    const capsAfter = await provider.request<any>({ method: "dusk_getCapabilities" });
    expect(capsAfter.chainId).toBe("dusk:1");
    expect(capsAfter.nodeUrl).toBeUndefined();

    // Direct dusk_watchAsset normalizes Uint8Array contractId and bigint tokenId
    const watchP = provider.request({
      method: "dusk_watchAsset",
      params: {
        type: "DRC721",
        options: { contractId: new Uint8Array(32).fill(0xcd), tokenId: 42n },
      },
    });
    await vi.waitFor(() => expect(p3.sent).toHaveLength(2));
    const r4 = lastReqSentTo(p3);
    expect((r4.params as any).options.contractId).toBe("0x" + "cd".repeat(32));
    expect((r4.params as any).options.tokenId).toBe("42");
    env.sendEnvelopeFromPopup(p3, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "RES",
      boot: boot3,
      sessionId: r4.sessionId,
      requestId: r4.requestId,
      ok: true,
      result: true,
    });
    expect(await watchP).toBe(true);

    provider.destroy();
    expect(env.listenerCount("message")).toBe(0);
  });

  it("diagnoses pre-READY COOP closure, cancels onPopupBlocked cleanly on destroy (closing late orphan), and preserves outcome_unknown on destroy()", async () => {
    vi.useFakeTimers();

    // 1. Pre-READY closed handle (real browser COOP: same-origin behavior) fires onCoopMismatch!
    const envCoop = createFakeHostWindow();
    const onCoopMismatch = vi.fn();
    const pCoop = createWebPopupProvider({
      connectUrl: CONNECT_URL,
      windowRef: envCoop.hostWin,
      onCoopMismatch,
    });
    const coopP = pCoop.request({ method: "dusk_requestProfiles" });
    envCoop.popups[0]!.close(); // simulates browser COOP severing opener handle before READY
    const coopAssertion = expect(coopP).rejects.toMatchObject({
      code: ERROR_CODES.DISCONNECTED,
      data: { reason: "coop_or_popup_closed" },
    });
    await vi.advanceTimersByTimeAsync(300);
    await coopAssertion;
    expect(onCoopMismatch).toHaveBeenCalledWith({
      walletOrigin: WALLET_ORIGIN,
      method: "dusk_requestProfiles",
      reason: "coop_or_popup_closed",
    });
    pCoop.destroy();

    // 2. destroy() while onPopupBlocked is pending cancels caller immediately & closes late orphan popup!
    const envBlock = createFakeHostWindow({ blockPopups: true });
    let resolveLatePopup!: (w: Window | null) => void;
    const pBlock = createWebPopupProvider({
      connectUrl: CONNECT_URL,
      windowRef: envBlock.hostWin,
      onPopupBlocked: () =>
        new Promise<Window | null>((resolve) => {
          resolveLatePopup = resolve;
        }),
    });
    const blockedP = pBlock.request({ method: "dusk_requestProfiles" });
    await flushMicrotasks();
    pBlock.destroy();
    await expect(blockedP).rejects.toMatchObject({
      code: ERROR_CODES.DISCONNECTED,
      data: { reason: "provider_destroyed" },
    });
    // Late hook resolves with a popup -> provider immediately closes the orphan!
    envBlock.setBlockPopups(false);
    const lateWin = envBlock.hostWin.open(CONNECT_URL);
    resolveLatePopup(lateWin);
    await flushMicrotasks();
    expect(envBlock.popups[0]!.closed).toBe(true);

    // 3. destroy() AFTER sendTransaction dispatch MUST reject with DuskWalletOutcomeUnknownError!
    const envDestroy = createFakeHostWindow();
    const pDestroy = createWebPopupProvider({ connectUrl: CONNECT_URL, windowRef: envDestroy.hostWin });
    const sendP = pDestroy.request({
      method: "dusk_sendTransaction",
      params: { kind: "transfer", privacy: "public", to: SAMPLE_ACCOUNT, amount: "100" },
    });
    const boot = randomHex16();
    envDestroy.sendEnvelopeFromPopup(envDestroy.popups[0]!, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "READY",
      boot,
    });
    await flushMicrotasks();
    pDestroy.destroy();
    await expect(sendP).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DuskWalletOutcomeUnknownError &&
        err.code === ERROR_CODES.DISCONNECTED &&
        (err.data as any)?.reason === "outcome_unknown"
    );
  });
});

describe("DuskWallet fallbackProvider lifecycle & outcome_unknown preservation", () => {
  function makeStubWindow() {
    const windowListeners = new Map<string, Set<(e: any) => void>>();
    const announced: any[] = [];
    vi.stubGlobal("window", {
      addEventListener(type: string, fn: (e: any) => void) {
        let s = windowListeners.get(type);
        if (!s) {
          s = new Set();
          windowListeners.set(type, s);
        }
        s.add(fn);
      },
      removeEventListener(type: string, fn: (e: any) => void) {
        windowListeners.get(type)?.delete(fn);
      },
      dispatchEvent(ev: any) {
        if (ev?.type === "dusk:requestProvider") {
          for (const detail of announced) {
            for (const fn of [...(windowListeners.get("dusk:announceProvider") ?? [])]) {
              fn({ detail });
            }
          }
        }
        return true;
      },
      setTimeout,
      clearTimeout,
    });
    return {
      announce(detail: any) {
        announced.push(detail);
        for (const fn of [...(windowListeners.get("dusk:announceProvider") ?? [])]) {
          fn({ detail });
        }
      },
    };
  }

  function makeExtDetail(uuid = "ext-1") {
    const extProvider: any = {
      isDusk: true,
      chainId: "dusk:1",
      profiles: [],
      isAuthorized: false,
      isConnected: () => true,
      on: () => {},
      once: () => {},
      off: () => {},
      removeListener: () => {},
      removeAllListeners: () => {},
      request: async ({ method }: { method: string }) => {
        if (method === "dusk_getCapabilities") {
          return {
            provider: "dusk-wallet",
            methods: [],
            txKinds: [],
            limits: { maxFnArgsBytes: 1, maxFnNameChars: 1, maxMemoBytes: 1 },
            features: {
              shieldedRead: false,
              shieldedRecipients: true,
              signMessage: true,
              signAuth: true,
              contractCallPrivacy: true,
            },
          };
        }
        if (method === "dusk_chainId") return "dusk:1";
        if (method === "dusk_profiles") return [];
        if (method === "dusk_signAuth") {
          throw Object.assign(new Error("nope"), { code: ERROR_CODES.USER_REJECTED, data: { step: "confirm" } });
        }
        if (method === "dusk_signMessage") {
          throw Object.assign(new Error("locked"), { code: ERROR_CODES.UNAUTHORIZED, data: { locked: true } });
        }
        throw Object.assign(new Error("no"), { code: ERROR_CODES.UNSUPPORTED, data: { method } });
      },
    };
    return {
      info: { uuid, name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet" },
      provider: extProvider,
    };
  }

  it("respects saved/explicit preferences, auto-upgrades to late-arriving extensions, never persists fallback RDNS, and preserves DuskWalletOutcomeUnknownError across provider switches", async () => {
    vi.useFakeTimers();
    const env = createFakeHostWindow();
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });

    // Case 1: Saved unmatched RDNS preference -> fallback is NOT silently auto-selected, but IS selectable without persisting!
    const winBus1 = makeStubWindow();
    storage.set(DUSK_SELECTED_PROVIDER_STORAGE_KEY, JSON.stringify({ version: 1, rdns: "network.dusk.wallet" }));
    const fb1 = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: env.hostWin });
    const w1 = createDuskWallet({ waitForProvider: false, fallbackProvider: fb1 });
    await w1.ready();
    expect(w1.provider).toBeNull();
    expect(w1.providers.map((p) => p.rdns)).toEqual(["network.dusk.web-wallet"]);

    // Explicitly selecting fallback does NOT overwrite saved RDNS!
    await w1.selectProvider(fb1.info.uuid);
    expect(w1.providerInfo?.rdns).toBe("network.dusk.web-wallet");
    expect(JSON.parse(storage.get(DUSK_SELECTED_PROVIDER_STORAGE_KEY)!).rdns).toBe("network.dusk.wallet");
    w1.destroy();
    (fb1.provider as any).destroy();
    void winBus1;

    // Case 2: No saved preference -> fallback auto-selects; late-arriving extension auto-upgrades when fallback is idle!
    storage.clear();
    const winBus2 = makeStubWindow();
    const fb2 = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: env.hostWin });
    const w2 = createDuskWallet({ waitForProvider: false, fallbackProvider: fb2 });
    await w2.ready();
    expect(w2.providerInfo?.rdns).toBe("network.dusk.web-wallet");
    expect(storage.size).toBe(0);

    const ext = makeExtDetail("ext-late");
    winBus2.announce(ext);
    await flushMicrotasks();
    expect(w2.providerInfo?.rdns).toBe("network.dusk.wallet");
    expect(w2.providers).toHaveLength(1);

    // Verify error data preservation across UserRejected / Unauthorized / Unsupported subclasses
    await expect(w2.signAuth({ nonce: "abc" })).rejects.toSatisfy(
      (e: unknown) => e instanceof DuskWalletUserRejectedError && (e.data as any)?.step === "confirm"
    );
    await expect(w2.signMessage("hi")).rejects.toSatisfy(
      (e: unknown) => e instanceof DuskWalletUnauthorizedError && (e.data as any)?.locked === true
    );
    await expect(w2.getPublicBalance()).rejects.toSatisfy(
      (e: unknown) => e instanceof DuskWalletUnsupportedMethodError && (e.data as any)?.method === "dusk_getPublicBalance"
    );
    w2.destroy();
    (fb2.provider as any).destroy();

    // Case 3: Late passive extension announcement while popup send is awaiting READY MUST NOT switch providers mid-flight!
    const winBus3 = makeStubWindow();
    const fb3 = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: env.hostWin });
    const w3 = createDuskWallet({ waitForProvider: false, fallbackProvider: fb3 });
    await w3.ready();

    // High-level sendContractCall rejects out-of-range byte arrays in fnArgs and contractId BEFORE opening any popup!
    const beforeBadCalls = env.popups.length;
    await expect(
      w3.sendContractCall({
        privacy: "public",
        contractId: new Uint8Array(32).fill(1),
        fnName: "deposit",
        fnArgs: [256, -1],
      })
    ).rejects.toThrow(RangeError);
    await expect(
      w3.sendContractCall({
        privacy: "public",
        contractId: [256, ...new Array(31).fill(0)],
        fnName: "deposit",
        fnArgs: "0x",
      })
    ).rejects.toThrow(RangeError);
    expect(env.popups.length).toBe(beforeBadCalls);

    const txP = w3.sendTransfer({ privacy: "public", to: SAMPLE_ACCOUNT, amount: "1000000000" });
    const popup = env.popups.at(-1)!;
    // Extension announces while fallback is awaiting READY -> MUST NOT hijack active popup selection!
    const lateExt = makeExtDetail("ext-mid-send");
    winBus3.announce(lateExt);
    await flushMicrotasks();
    expect(w3.providerInfo?.rdns).toBe("network.dusk.web-wallet");

    const boot = randomHex16();
    env.sendEnvelopeFromPopup(popup, { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY", boot });
    await vi.advanceTimersByTimeAsync(10);

    // Explicit provider switch mid-send AND popup closes -> outcome_unknown MUST still surface (not ProviderChangedError)!
    await w3.selectProvider(lateExt.info.uuid);
    popup.close();
    const txAssertion = expect(txP).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DuskWalletOutcomeUnknownError &&
        err instanceof DuskWalletDisconnectedError &&
        err.code === ERROR_CODES.DISCONNECTED &&
        (err.data as any)?.reason === "outcome_unknown"
    );
    await vi.advanceTimersByTimeAsync(300);
    await txAssertion;

    w3.destroy();
    (fb3.provider as any).destroy();
  });

  it("closes live popup on wallet CLOSE, enforces strict raw-provider byte/contractId checks, signals onPopupBlocked expiry & cancel, and resumes deferred extension promotion after rejected connect", async () => {
    vi.useFakeTimers();

    // 1. Wallet-initiated CLOSE closes the live popup window (no zombie Approve button!) and includes requestId/method on uncertain sends.
    const envClose = createFakeHostWindow();
    const pClose = createWebPopupProvider({ connectUrl: CONNECT_URL, windowRef: envClose.hostWin });
    const c1 = pClose.request({ method: "dusk_requestProfiles" });
    const pop1 = envClose.popups[0]!;
    const boot1 = randomHex16();
    envClose.sendEnvelopeFromPopup(pop1, { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY", boot: boot1 });
    await flushMicrotasks();
    const r1 = lastReqSentTo(pop1);
    envClose.sendEnvelopeFromPopup(pop1, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "CLOSE",
      boot: boot1,
      sessionId: r1.sessionId,
      reason: "user_cancelled",
    });
    await expect(c1).rejects.toMatchObject({
      code: ERROR_CODES.USER_REJECTED,
      data: { reason: "wallet_closed" },
    });
    expect(pop1.closed).toBe(true);

    // On sendTransaction, wallet CLOSE also closes the popup AND throws DuskWalletOutcomeUnknownError with requestId & method.
    const s1 = pClose.request({
      method: "dusk_sendTransaction",
      params: { kind: "transfer", privacy: "public", to: SAMPLE_ACCOUNT, amount: "100" },
    });
    const pop2 = envClose.popups[1]!;
    const boot2 = randomHex16();
    envClose.sendEnvelopeFromPopup(pop2, { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY", boot: boot2 });
    await flushMicrotasks();
    const r2 = lastReqSentTo(pop2);
    envClose.sendEnvelopeFromPopup(pop2, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "CLOSE",
      boot: boot2,
      sessionId: r2.sessionId,
      reason: "tx_submitted",
    });
    await expect(s1).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DuskWalletOutcomeUnknownError &&
        err.code === ERROR_CODES.DISCONNECTED &&
        (err.data as any)?.reason === "outcome_unknown" &&
        (err.data as any)?.requestId === r2.requestId &&
        (err.data as any)?.method === "dusk_sendTransaction"
    );
    expect(pop2.closed).toBe(true);

    // 2. Raw popup provider rejects non-hex fnArgs strings and 31-byte contractIds BEFORE opening any popup!
    const beforeInvalid = envClose.popups.length;
    await expect(
      pClose.request({
        method: "dusk_sendTransaction",
        params: {
          kind: "contract_call",
          privacy: "public",
          contractId: "0x" + "11".repeat(32),
          fnName: "deposit",
          fnArgs: "not hex <x>",
        },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    await expect(
      pClose.request({
        method: "dusk_sendTransaction",
        params: {
          kind: "contract_call",
          privacy: "public",
          contractId: new Array(31).fill(1),
          fnName: "deposit",
          fnArgs: "0xdeadbeef",
        },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    await expect(
      pClose.request({
        method: "dusk_watchAsset",
        params: { type: "DRC20", options: { contractId: "0x" + "11".repeat(31) } },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    // Fail-closed on array-wrapped, missing/unknown kind, or missing contractId shapes too.
    await expect(
      pClose.request({
        method: "dusk_sendTransaction",
        params: [{ kind: "contract_call", contractId: new Array(31).fill(1), fnArgs: "not hex <x>" }],
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    await expect(
      pClose.request({
        method: "dusk_sendTransaction",
        params: { contractId: "0x" + "11".repeat(32), fnArgs: "0x" },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    await expect(
      pClose.request({
        method: "dusk_sendTransaction",
        params: { kind: "contract_call", fnName: "deposit", fnArgs: "0x" },
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    await expect(
      pClose.request({
        method: "dusk_watchAsset",
        params: [{ type: "DRC20", options: { contractId: "0x" + "11".repeat(32) } }],
      })
    ).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    expect(envClose.popups.length).toBe(beforeInvalid);
    pClose.destroy();

    // 3. onPopupBlocked: cancel (null without ctx.open()) -> 4001 popup_blocked_cancelled;
    //    timeout -> aborts ctx.signal and stale ctx.open() does NOT call window.open()!
    const envBlk = createFakeHostWindow({ blockPopups: true });
    const pCancel = createWebPopupProvider({
      connectUrl: CONNECT_URL,
      windowRef: envBlk.hostWin,
      onPopupBlocked: () => null,
    });
    await expect(pCancel.request({ method: "dusk_requestProfiles" })).rejects.toMatchObject({
      code: ERROR_CODES.USER_REJECTED,
      data: { reason: "popup_blocked_cancelled" },
    });
    pCancel.destroy();

    let capturedCtx: { open: () => Window | null; signal: AbortSignal } | null = null;
    const pExpire = createWebPopupProvider({
      connectUrl: CONNECT_URL,
      windowRef: envBlk.hostWin,
      popupBlockedTimeoutMs: 500,
      onPopupBlocked: (ctx) => {
        capturedCtx = ctx;
        return new Promise<Window | null>(() => {});
      },
    });
    const expireP = pExpire.request({ method: "dusk_requestProfiles" });
    await flushMicrotasks();
    expect(capturedCtx?.signal.aborted).toBe(false);
    const expireAssert = expect(expireP).rejects.toMatchObject({
      code: ERROR_CODES.DISCONNECTED,
      data: { reason: "popup_blocked" },
    });
    await vi.advanceTimersByTimeAsync(600);
    await expireAssert;
    expect(capturedCtx?.signal.aborted).toBe(true);
    envBlk.setBlockPopups(false);
    const popupsBeforeStaleOpen = envBlk.popups.length;
    expect(capturedCtx?.open()).toBeNull();
    expect(envBlk.popups.length).toBe(popupsBeforeStaleOpen);
    pExpire.destroy();

    // 4. Deferred late extension takes over once an in-flight fallback connect ends unauthorized (rejected 4001).
    const envDef = createFakeHostWindow();
    const winBusDef = makeStubWindow();
    const fbDef = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: envDef.hostWin });
    const wDef = createDuskWallet({ waitForProvider: false, fallbackProvider: fbDef });
    await wDef.ready();
    expect(wDef.providerInfo?.rdns).toBe("network.dusk.web-wallet");

    const connP = wDef.connect();
    const defPop = envDef.popups[0]!;
    const defBoot = randomHex16();
    envDef.sendEnvelopeFromPopup(defPop, { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY", boot: defBoot });
    await flushMicrotasks();
    const defReq = lastReqSentTo(defPop);

    const lateExt = makeExtDetail("ext-deferred-promote");
    winBusDef.announce(lateExt);
    await flushMicrotasks();
    // Still on fallback while connect is in flight!
    expect(wDef.providerInfo?.rdns).toBe("network.dusk.web-wallet");

    // User rejects connect -> 4001 surfaces AND DuskWallet immediately promotes to the discovered extension!
    envDef.sendEnvelopeFromPopup(defPop, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "RES",
      boot: defBoot,
      sessionId: defReq.sessionId,
      requestId: defReq.requestId,
      ok: false,
      error: { code: ERROR_CODES.USER_REJECTED, message: "User rejected" },
    });
    await expect(connP).rejects.toMatchObject({ code: ERROR_CODES.USER_REJECTED });
    expect(wDef.providerInfo?.uuid).toBe(lateExt.info.uuid);
    expect(wDef.providerInfo?.rdns).toBe("network.dusk.wallet");

    wDef.destroy();
    (fbDef.provider as any).destroy();

    // 5. Conversely, if the user APPROVES the in-flight fallback connect after a late extension announced,
    //    DuskWallet MUST stay on the authorized web-popup session and NOT steal it!
    const envStay = createFakeHostWindow();
    const winBusStay = makeStubWindow();
    const fbStay = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: envStay.hostWin });
    const wStay = createDuskWallet({ waitForProvider: false, fallbackProvider: fbStay });
    await wStay.ready();
    const stayP = wStay.connect();
    const stayPop = envStay.popups[0]!;
    const stayBoot = randomHex16();
    envStay.sendEnvelopeFromPopup(stayPop, { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY", boot: stayBoot });
    await flushMicrotasks();
    const stayReq = lastReqSentTo(stayPop);
    winBusStay.announce(makeExtDetail("ext-must-not-steal"));
    await flushMicrotasks();
    envStay.sendEnvelopeFromPopup(stayPop, {
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "RES",
      boot: stayBoot,
      sessionId: stayReq.sessionId,
      requestId: stayReq.requestId,
      ok: true,
      result: [{ profileId: "p0", account: SAMPLE_ACCOUNT }],
      state: { authorized: true, chainId: "dusk:2" },
    });
    await expect(stayP).resolves.toHaveLength(1);
    expect(wStay.providerInfo?.rdns).toBe("network.dusk.web-wallet");
    expect(wStay.state.authorized).toBe(true);

    wStay.destroy();
    (fbStay.provider as any).destroy();
  });
});
