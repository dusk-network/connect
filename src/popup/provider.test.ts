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
import { createMockProvider, createMockProviderInfo } from "../test/mocks.js";
import { createDuskWallet } from "../wallet.js";
import {
  POPUP_PROTOCOL_ID,
  POPUP_PROTOCOL_VERSION,
  encodePopupEnvelope,
  parsePopupEnvelope,
  randomHex16,
  type PopupEnvelope,
  type PopupReqMessage,
  type PopupWalletStateHint,
} from "./protocol.js";
import {
  createWebPopupProvider,
  createWebPopupProviderDetail,
  isWebPopupProvider,
  type WebPopupProviderOptions,
} from "./provider.js";

const WALLET_ORIGIN = "https://wallet.dusk.network";
const CONNECT_URL = `${WALLET_ORIGIN}/connect.html`;
const DAPP_ORIGIN = "https://bridge.dusk.network";
const ACCOUNT = "2Z8mTestAccount1111111111111111111111111111111111111111111111111";
const BASE = { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION } as const;
const flush = () => Promise.resolve().then(() => Promise.resolve());

type FakePopup = {
  closed: boolean;
  sent: Array<{ raw: unknown; targetOrigin: string }>;
  postMessage: (data: unknown, targetOrigin: string) => void;
  close: () => void;
  focus: () => void;
};

const disposers: Array<() => void> = [];
afterEach(() => {
  while (disposers.length) disposers.pop()!();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function createEnv(opts: { blockPopups?: boolean } = {}) {
  const listeners = new Map<string, Set<(event: any) => void>>();
  const popups: FakePopup[] = [];
  let blockPopups = opts.blockPopups === true;

  const hostWin: any = {
    location: { origin: DAPP_ORIGIN },
    addEventListener(type: string, fn: (event: any) => void) {
      let set = listeners.get(type);
      if (!set) listeners.set(type, (set = new Set()));
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (event: any) => void) => listeners.get(type)?.delete(fn),
    open() {
      if (blockPopups) return null;
      const popup: FakePopup = {
        closed: false,
        sent: [],
        postMessage: (raw, targetOrigin) => popup.sent.push({ raw, targetOrigin }),
        close: () => {
          popup.closed = true;
        },
        focus: () => {},
      };
      popups.push(popup);
      return popup;
    },
  };

  const dispatch = (popup: FakePopup | object, data: unknown, overrides: { origin?: string; ports?: unknown[] } = {}) => {
    const event = { origin: overrides.origin ?? WALLET_ORIGIN, source: popup, data, ports: overrides.ports ?? [] };
    for (const fn of [...(listeners.get("message") ?? [])]) fn(event);
  };
  const send = (popup: FakePopup, env: PopupEnvelope, origin = WALLET_ORIGIN) =>
    dispatch(popup, encodePopupEnvelope(env), { origin });

  const env = {
    hostWin: hostWin as Window,
    popups,
    setBlockPopups: (next: boolean) => {
      blockPopups = next;
    },
    dispatch,
    send,
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
    ready(popup: FakePopup, boot = randomHex16()) {
      send(popup, { ...BASE, type: "READY", boot });
      return boot;
    },
    ping(popup: FakePopup, boot: string, req: PopupReqMessage, nonce = randomHex16()) {
      send(popup, { ...BASE, type: "PING", boot, sessionId: req.sessionId, requestId: req.requestId, nonce });
      return nonce;
    },
    replyOk(popup: FakePopup, boot: string, req: PopupReqMessage, result: unknown, state?: PopupWalletStateHint) {
      send(popup, { ...BASE, type: "RES", boot, sessionId: req.sessionId, requestId: req.requestId, ok: true, result, ...(state ? { state } : {}) });
    },
    replyErr(popup: FakePopup, boot: string, req: PopupReqMessage, code: number, message: string, data?: unknown) {
      send(popup, {
        ...BASE,
        type: "RES",
        boot,
        sessionId: req.sessionId,
        requestId: req.requestId,
        ok: false,
        error: { code, message, ...(data !== undefined ? { data } : {}) },
      });
    },
    makeProvider(extra: Partial<WebPopupProviderOptions> = {}) {
      const p = createWebPopupProvider({ connectUrl: CONNECT_URL, windowRef: hostWin as Window, ...extra });
      disposers.push(() => p.destroy());
      return p;
    },
  };
  return env;
}

function lastReq(popup: FakePopup): PopupReqMessage {
  const last = popup.sent.at(-1);
  if (!last) throw new Error("No message sent to popup");
  expect(last.targetOrigin).toBe(WALLET_ORIGIN);
  const parsed = parsePopupEnvelope(last.raw);
  if (!parsed.ok || parsed.msg.type !== "REQ") throw new Error(`Expected REQ, got ${JSON.stringify(parsed)}`);
  return parsed.msg;
}

const isOutcomeUnknown = (err: unknown, expected?: { requestId?: string; method?: string }) =>
  err instanceof DuskWalletOutcomeUnknownError &&
  err instanceof DuskWalletDisconnectedError &&
  err.code === ERROR_CODES.DISCONNECTED &&
  (err.data as any)?.reason === "outcome_unknown" &&
  (expected?.requestId === undefined || (err.data as any)?.requestId === expected.requestId) &&
  (expected?.method === undefined || (err.data as any)?.method === expected.method);

async function finishRpc(
  env: ReturnType<typeof createEnv>,
  popup: FakePopup,
  result: unknown,
  state?: PopupWalletStateHint,
  existingBoot?: string
) {
  const boot = existingBoot ?? env.ready(popup);
  await flush();
  const req = lastReq(popup);
  env.replyOk(popup, boot, req, result, state);
  return { boot, req };
}

describe("createWebPopupProvider", () => {
  it("opens 0 popups for local reads, rejects unsupported node reads (4200), and blocks invalid params before window.open", async () => {
    const env = createEnv();
    const provider = env.makeProvider();

    expect(isWebPopupProvider(provider) && provider.isDusk && provider.isConnected() && !provider.isAuthorized).toBe(true);
    expect(provider.chainId).toBeNull();
    expect(provider.profiles).toEqual([]);

    const caps = await provider.request<any>({ method: "dusk_getCapabilities" });
    expect(caps.provider).toBe("dusk-web-popup");
    expect(caps.chainId ?? caps.nodeUrl ?? caps.walletVersion).toBeUndefined();
    expect(caps.limits.maxFnNameChars).toBe(64);
    expect(await provider.request({ method: "dusk_chainId" })).toBeNull();
    expect(await provider.request({ method: "dusk_profiles" })).toEqual([]);

    for (const m of ["dusk_getPublicBalance", "dusk_estimateGas"]) {
      await expect(provider.request({ method: m })).rejects.toMatchObject({ code: ERROR_CODES.UNSUPPORTED });
    }
    for (const m of ["DUSK_UI_RECOVERY_PHRASE", "DUSK_UI_UNLOCK", "DUSK_PENDING_DECISION", "eth_accounts"]) {
      await expect(provider.request({ method: m })).rejects.toMatchObject({ code: ERROR_CODES.METHOD_NOT_FOUND });
    }

    for (const req of [
      { method: "dusk_switchNetwork", params: [{ nodeUrl: "https://evil.example" }] },
      { method: "dusk_switchNetwork", params: [{ chainId: "dusk:999" }] },
      { method: "dusk_signMessage", params: { message: [0, 256] } },
      { method: "dusk_signMessage", params: { message: [-1] } },
      { method: "dusk_sendTransaction", params: [{ kind: "contract_call", contractId: new Array(31).fill(1), fnArgs: "not hex" }] },
      { method: "dusk_sendTransaction", params: { contractId: "0x" + "11".repeat(32), fnArgs: "0x" } },
      { method: "dusk_sendTransaction", params: { kind: "contract_call", fnName: "deposit", fnArgs: "0x" } },
      { method: "dusk_sendTransaction", params: { kind: "contract_call", contractId: "0x" + "11".repeat(32), fnArgs: "not hex <x>" } },
      { method: "dusk_sendTransaction", params: { kind: "contract_call", contractId: new Array(31).fill(1), fnArgs: "0xdeadbeef" } },
      { method: "dusk_watchAsset", params: { type: "DRC20", options: { contractId: "0x" + "11".repeat(31) } } },
      { method: "dusk_watchAsset", params: [{ type: "DRC20", options: { contractId: "0x" + "11".repeat(32) } }] },
    ]) {
      await expect(provider.request(req)).rejects.toMatchObject({ code: ERROR_CODES.INVALID_PARAMS });
    }
    expect(env.popups).toHaveLength(0);
  });

  it("preserves expected across multi-step flows and reopened popups, answers PING/PONG, and returns plain objects", async () => {
    const env = createEnv();
    const provider = env.makeProvider();
    const profile = { profileId: "profile-0", account: ACCOUNT };

    expect(provider.prepareFromGesture({ keepOpenForFlow: true, expected: { chainId: "dusk:1", account: ACCOUNT } })).toBe(true);
    const p1 = env.popups[0]!;

    const connectP = provider.request<any[]>({ method: "dusk_requestProfiles" });
    const { boot: boot1, req: r1 } = await finishRpc(env, p1, [profile], {
      authorized: true,
      walletVersion: "0.4.1",
      chainId: "dusk:2",
      nodeUrl: "https://testnet.nodes.dusk.network",
      networkName: "Testnet",
      profiles: [profile],
    });
    expect(r1.expected).toBeUndefined();
    expect("keepOpen" in r1).toBe(false);
    const connectRes = await connectP;
    expect(connectRes).toEqual([profile]);
    expect(Object.getPrototypeOf(connectRes[0])).toBe(Object.prototype);
    expect(p1.closed).toBe(false);
    expect((await provider.request<any>({ method: "dusk_getCapabilities" })).walletVersion).toBe("0.4.1");

    const switchP = provider.request({ method: "dusk_switchNetwork", params: [{ chainId: "dusk:1" }] });
    const { req: r2 } = await finishRpc(
      env,
      p1,
      null,
      { authorized: true, chainId: "dusk:1", nodeUrl: "https://nodes.dusk.network", networkName: "Mainnet" },
      boot1
    );
    expect(r2.expected).toBeUndefined();
    expect(await switchP).toBeNull();

    // Reopening after prepared popup closes still preserves expected & normalizes bytes
    p1.close();
    const sendP = provider.request<any>({
      method: "dusk_sendTransaction",
      params: { kind: "contract_call", privacy: "public", contractId: new Uint8Array(32).fill(0xab), fnName: "deposit", fnArgs: new Uint8Array([1, 2, 3, 4]) },
    });
    const p2 = env.popups[1]!;
    const boot2 = env.ready(p2);
    await flush();
    const r3 = lastReq(p2);
    expect(r3.expected).toEqual({ chainId: "dusk:1", account: ACCOUNT });
    expect(r3.params).toMatchObject({ contractId: "0x" + "ab".repeat(32), fnArgs: "0x01020304" });

    const nonce = randomHex16();
    env.send(p2, { ...BASE, type: "PING", boot: boot2, sessionId: r3.sessionId, requestId: r3.requestId, nonce });
    const pong = parsePopupEnvelope(p2.sent[1]!.raw);
    expect(pong.ok && pong.msg.type === "PONG" && pong.msg.nonce === nonce).toBe(true);
    expect(p2.sent[1]!.targetOrigin).toBe(WALLET_ORIGIN);

    env.replyOk(p2, boot2, r3, { hash: "0xdeadbeef", nonce: "7" });
    const txRes = await sendP;
    expect(txRes).toEqual({ hash: "0xdeadbeef", nonce: "7" });
    expect(Object.getPrototypeOf(txRes)).toBe(Object.prototype);
    expect(p2.closed).toBe(true);
  });

  it("closes immediately after plain connect, lets connect listeners start another RPC, and auto-pins send context", async () => {
    const env = createEnv();
    const provider = env.makeProvider();
    let followUpP: Promise<unknown> | null = null;
    provider.on("connect", () => {
      followUpP = provider.request({ method: "dusk_switchNetwork", params: [{ chainId: "dusk:1" }] });
    });

    const connectP = provider.request({ method: "dusk_requestProfiles" });
    await finishRpc(env, env.popups[0]!, [{ profileId: "p0", account: ACCOUNT }], { authorized: true, chainId: "dusk:2" });
    await connectP;
    expect(env.popups[0]!.closed).toBe(true);
    expect(followUpP).not.toBeNull();

    await finishRpc(env, env.popups[1]!, null, { authorized: true, chainId: "dusk:1" });
    expect(await followUpP).toBeNull();
    expect(env.popups[1]!.closed).toBe(true);

    const sendP = provider.request({ method: "dusk_sendTransaction", params: { kind: "transfer", privacy: "public", to: ACCOUNT, amount: "10" } });
    const { req: r3 } = await finishRpc(env, env.popups[2]!, { hash: "0x1", nonce: "0" });
    expect(r3.expected).toEqual({ chainId: "dusk:1", account: ACCOUNT });
    await sendP;
  });

  it("rejects spoofed READY, PING, and RES envelopes and fails closed with outcome_unknown on reload", async () => {
    const env = createEnv();
    const provider = env.makeProvider();
    const reqP = provider.request({ method: "dusk_sendTransaction", params: { kind: "transfer", privacy: "public", to: ACCOUNT, amount: "100" } });
    const popup = env.popups[0]!;

    env.send(popup, { ...BASE, type: "READY", boot: randomHex16() }, "https://evil.example");
    env.dispatch({ fake: true }, encodePopupEnvelope({ ...BASE, type: "READY", boot: randomHex16() }));
    env.dispatch(popup, encodePopupEnvelope({ ...BASE, type: "READY", boot: randomHex16() }), { ports: [{}] });
    env.dispatch(popup, { ...BASE, type: "READY", boot: randomHex16() });
    await flush();
    expect(popup.sent).toHaveLength(0);

    const realBoot = env.ready(popup);
    await flush();
    const req = lastReq(popup);

    for (const [override, opts] of [
      [{ boot: randomHex16() }, {}],
      [{ sessionId: randomHex16() }, {}],
      [{ requestId: "wrong-req" }, {}],
      [{}, { origin: "https://evil.example" }],
      [{}, { ports: [{}] }],
    ] as const) {
      env.dispatch(
        popup,
        encodePopupEnvelope({ ...BASE, type: "PING", boot: realBoot, sessionId: req.sessionId, requestId: req.requestId, nonce: randomHex16(), ...override }),
        opts
      );
    }
    await flush();
    expect(popup.sent).toHaveLength(1);

    let settled = false;
    void reqP.then(
      () => (settled = true),
      () => (settled = true)
    );
    for (const override of [{ boot: randomHex16() }, { sessionId: randomHex16() }, { requestId: "wrong-req" }]) {
      env.send(popup, { ...BASE, type: "RES", boot: realBoot, sessionId: req.sessionId, requestId: req.requestId, ok: true, result: { hash: "0x0" }, ...override });
    }
    await flush();
    expect(settled).toBe(false);

    env.ping(popup, realBoot, req); // wallet begins signing after PING/PONG
    await flush();
    env.ready(popup); // reload with new boot after signing started
    await expect(reqP).rejects.toSatisfy((err) => isOutcomeUnknown(err, { requestId: req.requestId, method: "dusk_sendTransaction" }));
    expect(popup.closed).toBe(true);
  });

  it("treats pre-PING send close/timeout/destroy as clean cancel or timeout, escalates post-PING, and preserves popup on wallet outcome_unknown RES", async () => {
    vi.useFakeTimers();

    // 1. User closes popup via X on password/approval screen (before PING) -> 4001 USER_REJECTED, NOT outcome_unknown
    const envPreClose = createEnv();
    const pPreClose = envPreClose.makeProvider();
    const sPreClose = pPreClose.request({ method: "dusk_sendTransaction", params: { kind: "transfer", privacy: "public", to: ACCOUNT, amount: "100" } });
    envPreClose.ready(envPreClose.popups[0]!);
    await flush();
    envPreClose.popups[0]!.close();
    const preCloseAssert = expect(sPreClose).rejects.toSatisfy(
      (err) => !(err instanceof DuskWalletOutcomeUnknownError) && err?.code === ERROR_CODES.USER_REJECTED && err?.data?.reason === "popup_closed"
    );
    await vi.advanceTimersByTimeAsync(300);
    await preCloseAssert;

    // 2. Unanswered approval timeout before PING -> 4900 request_timeout, NOT outcome_unknown
    const envPreTo = createEnv();
    const pPreTo = envPreTo.makeProvider({ requestTimeoutMs: 500 });
    const sPreTo = pPreTo.request({ method: "dusk_sendTransaction", params: { kind: "transfer", privacy: "public", to: ACCOUNT, amount: "100" } });
    envPreTo.ready(envPreTo.popups[0]!);
    await flush();
    const preToAssert = expect(sPreTo).rejects.toSatisfy(
      (err) => !(err instanceof DuskWalletOutcomeUnknownError) && err?.code === ERROR_CODES.DISCONNECTED && err?.data?.reason === "request_timeout"
    );
    await vi.advanceTimersByTimeAsync(600);
    await preToAssert;

    // 3. Timeout AFTER PING -> DuskWalletOutcomeUnknownError
    const envPostTo = createEnv();
    const pPostTo = envPostTo.makeProvider({ requestTimeoutMs: 500 });
    const sPostTo = pPostTo.request({ method: "dusk_sendTransaction", params: { kind: "transfer", privacy: "public", to: ACCOUNT, amount: "100" } });
    const postToBoot = envPostTo.ready(envPostTo.popups[0]!);
    await flush();
    const postToReq = lastReq(envPostTo.popups[0]!);
    envPostTo.ping(envPostTo.popups[0]!, postToBoot, postToReq);
    await flush();
    const postToAssert = expect(sPostTo).rejects.toSatisfy((err) => isOutcomeUnknown(err, { requestId: postToReq.requestId, method: "dusk_sendTransaction" }));
    await vi.advanceTimersByTimeAsync(600);
    await postToAssert;

    // 4. destroy() before PING -> provider_destroyed, NOT outcome_unknown
    const envPreDest = createEnv();
    const pPreDest = envPreDest.makeProvider();
    const sPreDest = pPreDest.request({ method: "dusk_sendTransaction", params: { kind: "transfer", privacy: "public", to: ACCOUNT, amount: "100" } });
    envPreDest.ready(envPreDest.popups[0]!);
    await flush();
    pPreDest.destroy();
    await expect(sPreDest).rejects.toSatisfy(
      (err) => !(err instanceof DuskWalletOutcomeUnknownError) && err?.code === ERROR_CODES.DISCONNECTED && err?.data?.reason === "provider_destroyed"
    );

    // 5. Wallet RES with outcome_unknown preserves DuskWalletOutcomeUnknownError + hash and leaves popup open without sending CLOSE
    const envRes = createEnv();
    const pRes = envRes.makeProvider();
    const sRes = pRes.request({ method: "dusk_sendTransaction", params: { kind: "transfer", privacy: "public", to: ACCOUNT, amount: "100" } });
    const resPopup = envRes.popups[0]!;
    const resBoot = envRes.ready(resPopup);
    await flush();
    const resReq = lastReq(resPopup);
    envRes.ping(resPopup, resBoot, resReq);
    await flush();
    const sentBeforeRes = resPopup.sent.length;
    envRes.replyErr(resPopup, resBoot, resReq, ERROR_CODES.DISCONNECTED, "Broadcast unclear", {
      reason: "outcome_unknown",
      requestId: resReq.requestId,
      hash: "ab".repeat(32),
    });
    await expect(sRes).rejects.toSatisfy(
      (err) => isOutcomeUnknown(err, { requestId: resReq.requestId }) && (err.data as any)?.hash === "ab".repeat(32)
    );
    expect(resPopup.closed).toBe(false);
    expect(resPopup.sent.length).toBe(sentBeforeRes);
    expect(pRes.isBusy).toBe(false);
  });

  it("enforces -32002 concurrency, wallet-backed cold disconnect, state reset, and watchAsset normalization", async () => {
    const env = createEnv();
    const provider = env.makeProvider();
    const disconnected: unknown[] = [];
    const profilesEvents: unknown[] = [];
    provider.on("disconnect", (p) => disconnected.push(p));
    provider.on("profilesChanged", (p) => profilesEvents.push(p));

    const coldP = provider.request({ method: "dusk_disconnect" });
    await finishRpc(env, env.popups[0]!, true);
    expect(await coldP).toBe(true);

    const connectP = provider.request({ method: "dusk_requestProfiles" });
    await expect(provider.request({ method: "dusk_disconnect" })).rejects.toMatchObject({ code: ERROR_CODES.REQUEST_PENDING });
    await finishRpc(env, env.popups[1]!, [{ profileId: "p0", account: ACCOUNT }], {
      authorized: true,
      chainId: "dusk:2",
      nodeUrl: "https://testnet.nodes.dusk.network",
      networkName: "Testnet",
    });
    await connectP;

    const discP = provider.request({ method: "dusk_disconnect" });
    await finishRpc(env, env.popups[2]!, true);
    expect(await discP).toBe(true);
    expect(provider.isAuthorized).toBe(false);
    expect(provider.chainId).toBeNull();
    expect(disconnected).toHaveLength(1);
    expect(profilesEvents.at(-1)).toEqual([]);

    const reconnectP = provider.request({ method: "dusk_requestProfiles" });
    await finishRpc(env, env.popups[3]!, [{ profileId: "p0", account: ACCOUNT }], { authorized: true, chainId: "dusk:1" });
    await reconnectP;
    const caps = await provider.request<any>({ method: "dusk_getCapabilities" });
    expect(caps.chainId).toBe("dusk:1");
    expect(caps.nodeUrl).toBeUndefined();

    const watchP = provider.request({
      method: "dusk_watchAsset",
      params: { type: "DRC721", options: { contractId: new Uint8Array(32).fill(0xcd), tokenId: 42n } },
    });
    const { req: rWatch } = await finishRpc(env, env.popups[4]!, true);
    expect((rWatch.params as any).options).toMatchObject({ contractId: "0x" + "cd".repeat(32), tokenId: "42" });
    expect(await watchP).toBe(true);

    provider.destroy();
    expect(env.listenerCount("message")).toBe(0);
  });

  it("handles COOP pre-READY closure, wallet CLOSE teardown, onPopupBlocked cancel/timeout/destroy, and outcome_unknown on destroy", async () => {
    vi.useFakeTimers();

    // Pre-READY closure diagnoses COOP: same-origin
    const envCoop = createEnv();
    const coopP = envCoop.makeProvider().request({ method: "dusk_requestProfiles" });
    envCoop.popups[0]!.close();
    const coopAssert = expect(coopP).rejects.toMatchObject({ code: ERROR_CODES.DISCONNECTED, data: { reason: "coop_or_popup_closed" } });
    await vi.advanceTimersByTimeAsync(300);
    await coopAssert;

    // Wallet CLOSE closes popup (4001 for connect; outcome_unknown with requestId/method for send)
    const envClose = createEnv();
    const pClose = envClose.makeProvider();
    const c1 = pClose.request({ method: "dusk_requestProfiles" });
    const boot1 = envClose.ready(envClose.popups[0]!);
    await flush();
    envClose.send(envClose.popups[0]!, { ...BASE, type: "CLOSE", boot: boot1, sessionId: lastReq(envClose.popups[0]!).sessionId, reason: "user_cancelled" });
    await expect(c1).rejects.toMatchObject({ code: ERROR_CODES.USER_REJECTED, data: { reason: "wallet_closed" } });
    expect(envClose.popups[0]!.closed).toBe(true);

    const s1 = pClose.request({ method: "dusk_sendTransaction", params: { kind: "transfer", privacy: "public", to: ACCOUNT, amount: "100" } });
    const boot2 = envClose.ready(envClose.popups[1]!);
    await flush();
    const r2 = lastReq(envClose.popups[1]!);
    envClose.ping(envClose.popups[1]!, boot2, r2);
    await flush();
    envClose.send(envClose.popups[1]!, { ...BASE, type: "CLOSE", boot: boot2, sessionId: r2.sessionId, reason: "tx_submitted" });
    await expect(s1).rejects.toSatisfy((err) => isOutcomeUnknown(err, { requestId: r2.requestId, method: "dusk_sendTransaction" }));
    expect(envClose.popups[1]!.closed).toBe(true);

    // onPopupBlocked: cancel -> 4001; timeout -> aborts signal & disables stale open(); destroy -> closes late orphan
    const envBlk = createEnv({ blockPopups: true });
    await expect(envBlk.makeProvider({ onPopupBlocked: () => null }).request({ method: "dusk_requestProfiles" })).rejects.toMatchObject({
      code: ERROR_CODES.USER_REJECTED,
      data: { reason: "popup_blocked_cancelled" },
    });

    let captured: { open: () => Window | null; signal: AbortSignal } | null = null;
    const expP = envBlk
      .makeProvider({
        popupBlockedTimeoutMs: 500,
        onPopupBlocked: (ctx) => {
          captured = ctx;
          return new Promise<Window | null>(() => {});
        },
      })
      .request({ method: "dusk_requestProfiles" });
    await flush();
    expect(captured?.signal.aborted).toBe(false);
    const expAssert = expect(expP).rejects.toMatchObject({ code: ERROR_CODES.DISCONNECTED, data: { reason: "popup_blocked" } });
    await vi.advanceTimersByTimeAsync(600);
    await expAssert;
    expect(captured?.signal.aborted).toBe(true);
    envBlk.setBlockPopups(false);
    expect(captured?.open()).toBeNull();
    expect(envBlk.popups).toHaveLength(0);

    envBlk.setBlockPopups(true);
    let resolveLate!: (w: Window | null) => void;
    const pOrph = envBlk.makeProvider({ onPopupBlocked: () => new Promise<Window | null>((r) => (resolveLate = r)) });
    const orphP = pOrph.request({ method: "dusk_requestProfiles" });
    await flush();
    pOrph.destroy();
    await expect(orphP).rejects.toMatchObject({ code: ERROR_CODES.DISCONNECTED, data: { reason: "provider_destroyed" } });
    envBlk.setBlockPopups(false);
    resolveLate(envBlk.hostWin.open(CONNECT_URL));
    await flush();
    expect(envBlk.popups[0]!.closed).toBe(true);

    // destroy() after sendTransaction PING/PONG -> outcome_unknown
    const envDest = createEnv();
    const pDest = envDest.makeProvider();
    const sendP = pDest.request({ method: "dusk_sendTransaction", params: { kind: "transfer", privacy: "public", to: ACCOUNT, amount: "100" } });
    const destBoot = envDest.ready(envDest.popups[0]!);
    await flush();
    envDest.ping(envDest.popups[0]!, destBoot, lastReq(envDest.popups[0]!));
    await flush();
    pDest.destroy();
    await expect(sendP).rejects.toSatisfy((err) => isOutcomeUnknown(err));
  });
});

describe("DuskWallet fallbackProvider lifecycle & outcome_unknown preservation", () => {
  function makeBus() {
    const listeners = new Map<string, Set<(e: any) => void>>();
    const announced: any[] = [];
    vi.stubGlobal("window", {
      addEventListener: (t: string, fn: (e: any) => void) => {
        let s = listeners.get(t);
        if (!s) listeners.set(t, (s = new Set()));
        s.add(fn);
      },
      removeEventListener: (t: string, fn: (e: any) => void) => listeners.get(t)?.delete(fn),
      dispatchEvent: (ev: any) => {
        if (ev?.type === "dusk:requestProvider") {
          for (const detail of announced) for (const fn of [...(listeners.get("dusk:announceProvider") ?? [])]) fn({ detail });
        }
        return true;
      },
      setTimeout,
      clearTimeout,
    });
    return {
      announce(detail: any) {
        announced.push(detail);
        for (const fn of [...(listeners.get("dusk:announceProvider") ?? [])]) fn({ detail });
      },
    };
  }

  function makeExt(uuid = "ext-1") {
    return {
      info: createMockProviderInfo({ uuid, name: "Dusk Wallet", rdns: "network.dusk.wallet" }),
      provider: createMockProvider({
        chainId: "dusk:1",
        authorized: false,
        responses: {
          dusk_signAuth: () => {
            throw Object.assign(new Error("nope"), { code: ERROR_CODES.USER_REJECTED, data: { step: "confirm" } });
          },
          dusk_signMessage: () => {
            throw Object.assign(new Error("locked"), { code: ERROR_CODES.UNAUTHORIZED, data: { locked: true } });
          },
          dusk_getPublicBalance: () => {
            throw Object.assign(new Error("no"), { code: ERROR_CODES.UNSUPPORTED, data: { method: "dusk_getPublicBalance" } });
          },
        },
      }),
    };
  }

  async function makeFallbackWallet() {
    const env = createEnv();
    const bus = makeBus();
    const fallback = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: env.hostWin });
    const wallet = createDuskWallet({ waitForProvider: false, fallbackProvider: fallback });
    disposers.push(() => {
      wallet.destroy();
      (fallback.provider as any).destroy();
    });
    await wallet.ready();
    return { env, bus, fallback, wallet };
  }

  it("respects saved preference, never persists fallback RDNS, auto-upgrades when idle, and preserves error.data", async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });

    storage.set(DUSK_SELECTED_PROVIDER_STORAGE_KEY, JSON.stringify({ version: 1, rdns: "network.dusk.wallet" }));
    const { wallet: w1, fallback: fb1 } = await makeFallbackWallet();
    expect(w1.provider).toBeNull();
    expect(w1.providers.map((p) => p.rdns)).toEqual(["network.dusk.web-wallet"]);
    await w1.selectProvider(fb1.info.uuid);
    expect(w1.providerInfo?.rdns).toBe("network.dusk.web-wallet");
    expect(JSON.parse(storage.get(DUSK_SELECTED_PROVIDER_STORAGE_KEY)!).rdns).toBe("network.dusk.wallet");

    storage.clear();
    const { wallet: w2, bus } = await makeFallbackWallet();
    expect(w2.providerInfo?.rdns).toBe("network.dusk.web-wallet");
    bus.announce(makeExt("ext-late"));
    await flush();
    expect(w2.providerInfo?.rdns).toBe("network.dusk.wallet");
    expect(w2.providers).toHaveLength(1);

    await expect(w2.signAuth({ nonce: "abc" })).rejects.toSatisfy(
      (e) => e instanceof DuskWalletUserRejectedError && (e.data as any)?.step === "confirm"
    );
    await expect(w2.signMessage("hi")).rejects.toSatisfy(
      (e) => e instanceof DuskWalletUnauthorizedError && (e.data as any)?.locked === true
    );
    await expect(w2.getPublicBalance()).rejects.toSatisfy(
      (e) => e instanceof DuskWalletUnsupportedMethodError && (e.data as any)?.method === "dusk_getPublicBalance"
    );
  });

  it("defers late-extension promotion across in-flight connect/send, promotes on reject, stays on approve, and preserves outcome_unknown", async () => {
    vi.useFakeTimers();

    // 1. Mid-send extension arrival does not hijack; explicit switch + close still surfaces outcome_unknown
    const { env: env1, bus: bus1, wallet: w1 } = await makeFallbackWallet();
    await expect(
      w1.sendContractCall({ privacy: "public", contractId: new Uint8Array(32).fill(1), fnName: "deposit", fnArgs: [256, -1] })
    ).rejects.toThrow(RangeError);
    await expect(
      w1.sendContractCall({ privacy: "public", contractId: [256, ...new Array(31).fill(0)], fnName: "deposit", fnArgs: "0x" })
    ).rejects.toThrow(RangeError);
    expect(env1.popups).toHaveLength(0);

    const txP = w1.sendTransfer({ privacy: "public", to: ACCOUNT, amount: "1000000000" });
    const lateExt = makeExt("ext-mid-send");
    bus1.announce(lateExt);
    await flush();
    expect(w1.providerInfo?.rdns).toBe("network.dusk.web-wallet");
    const boot1 = env1.ready(env1.popups[0]!);
    await vi.advanceTimersByTimeAsync(10);
    env1.ping(env1.popups[0]!, boot1, lastReq(env1.popups[0]!));
    await vi.advanceTimersByTimeAsync(10);
    await w1.selectProvider(lateExt.info.uuid);
    env1.popups[0]!.close();
    const txAssert = expect(txP).rejects.toSatisfy((err) => isOutcomeUnknown(err));
    await vi.advanceTimersByTimeAsync(300);
    await txAssert;

    // 2. Rejected fallback connect resumes deferred promotion to late extension
    const { env: env2, bus: bus2, wallet: w2 } = await makeFallbackWallet();
    const rejP = w2.connect();
    const boot2 = env2.ready(env2.popups[0]!);
    await flush();
    const ext2 = makeExt("ext-deferred");
    bus2.announce(ext2);
    await flush();
    expect(w2.providerInfo?.rdns).toBe("network.dusk.web-wallet");
    env2.replyErr(env2.popups[0]!, boot2, lastReq(env2.popups[0]!), ERROR_CODES.USER_REJECTED, "User rejected");
    await expect(rejP).rejects.toMatchObject({ code: ERROR_CODES.USER_REJECTED });
    expect(w2.providerInfo?.uuid).toBe(ext2.info.uuid);

    // 3. Approved fallback connect keeps the authorized web-wallet session
    const { env: env3, bus: bus3, wallet: w3 } = await makeFallbackWallet();
    const okP = w3.connect();
    const boot3 = env3.ready(env3.popups[0]!);
    await flush();
    bus3.announce(makeExt("ext-no-steal"));
    await flush();
    env3.replyOk(env3.popups[0]!, boot3, lastReq(env3.popups[0]!), [{ profileId: "p0", account: ACCOUNT }], { authorized: true, chainId: "dusk:2" });
    await expect(okP).resolves.toHaveLength(1);
    expect(w3.providerInfo?.rdns).toBe("network.dusk.web-wallet");
    expect(w3.state.authorized).toBe(true);
  });
});

describe("DuskWallet multi-transport providers (extension + web + mobile)", () => {
  function makeBus() {
    const listeners = new Map<string, Set<(e: any) => void>>();
    const announced: any[] = [];
    vi.stubGlobal("window", {
      addEventListener: (t: string, fn: (e: any) => void) => {
        let s = listeners.get(t);
        if (!s) listeners.set(t, (s = new Set()));
        s.add(fn);
      },
      removeEventListener: (t: string, fn: (e: any) => void) => listeners.get(t)?.delete(fn),
      dispatchEvent: (ev: any) => {
        if (ev?.type === "dusk:requestProvider") {
          for (const detail of announced) for (const fn of [...(listeners.get("dusk:announceProvider") ?? [])]) fn({ detail });
        }
        return true;
      },
      setTimeout,
      clearTimeout,
    });
    return {
      announce(detail: any) {
        announced.push(detail);
        for (const fn of [...(listeners.get("dusk:announceProvider") ?? [])]) fn({ detail });
      },
    };
  }

  function makeStorage() {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    });
    return storage;
  }

  const makeExt = (
    uuid: string,
    opts: {
      name?: string;
      rdns?: string;
      authorized?: boolean;
      profiles?: Array<{ profileId: string; account: string }>;
      stallProfiles?: boolean;
      extraPrepare?: () => boolean;
    } = {}
  ): DuskProviderDetail => {
    const handlers = new Map<string, Set<(...args: any[]) => void>>();
    let isAuthorized = opts.authorized ?? false;
    const profiles = opts.profiles ?? (isAuthorized ? [{ profileId: "p0", account: ACCOUNT }] : []);
    const provider: DuskProvider & { prepareFromGesture?: () => boolean } = {
      isDusk: true,
      request: vi.fn(async ({ method }: { method: string }) => {
        if (method === "dusk_chainId") return "dusk:2";
        if (method === "dusk_profiles") {
          if (opts.stallProfiles) return await new Promise(() => {});
          return profiles;
        }
        if (method === "dusk_requestProfiles") {
          isAuthorized = true;
          return [{ profileId: "p0", account: ACCOUNT }];
        }
        return null;
      }) as any,
      on(e, fn) {
        if (!handlers.has(e)) handlers.set(e, new Set());
        handlers.get(e)!.add(fn);
      },
      once(e, fn) {
        this.on(e, fn);
      },
      removeListener(e, fn) {
        handlers.get(e)?.delete(fn);
      },
      off(e, fn) {
        handlers.get(e)?.delete(fn);
      },
      removeAllListeners() {
        handlers.clear();
      },
      isConnected: () => true,
      get chainId() {
        return "dusk:2";
      },
      get profiles() {
        return profiles;
      },
      get isAuthorized() {
        return isAuthorized;
      },
      ...(opts.extraPrepare ? { prepareFromGesture: opts.extraPrepare } : {}),
    };
    return {
      info: {
        uuid,
        name: opts.name ?? "Dusk Wallet",
        icon: "",
        rdns: opts.rdns ?? "network.dusk.wallet",
      },
      provider,
    };
  };

  const makeMobileProvider = (uuid: string) => {
    const prepareFromGesture = vi.fn(() => true);
    const provider: DuskProvider & { prepareFromGesture: () => boolean } = {
      isDusk: true,
      request: vi.fn(async ({ method }: { method: string }) => {
        if (method === "dusk_chainId") return null;
        if (method === "dusk_profiles") return [];
        if (method === "dusk_requestProfiles") return [{ profileId: "m0", account: ACCOUNT }];
        return null;
      }) as any,
      on() {},
      once() {},
      removeListener() {},
      off() {},
      removeAllListeners() {},
      isConnected: () => true,
      chainId: null,
      profiles: [],
      isAuthorized: false,
      prepareFromGesture,
    };
    const detail: DuskProviderDetail = {
      info: {
        uuid,
        name: "Dusk Mobile",
        icon: "",
        rdns: "network.dusk.mobile",
        transport: "mobile",
      },
      provider,
    };
    return { detail, prepareFromGesture };
  };

  it("coexists with installed extensions in transport order, prepares gestures synchronously, and persists explicit selection", async () => {
    const storage = makeStorage();
    const env = createEnv();
    const bus = makeBus();
    const extPrepare = vi.fn(() => true);
    const ext = makeExt("ext-coexist", { extraPrepare: extPrepare });
    bus.announce(ext);
    const web = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: env.hostWin });
    const mobile = makeMobileProvider("mobile-coexist");
    expect(web.info.transport).toBe("web");

    const wallet = createDuskWallet({
      waitForProvider: false,
      providers: [mobile.detail, web],
    });
    disposers.push(() => {
      wallet.destroy();
      (web.provider as any).destroy();
    });
    await wallet.ready();

    // Extension first, then Web, then Mobile — and no silent choice when multiple unauthorized options exist.
    expect(wallet.providers.map((p) => [p.name, p.transport])).toEqual([
      ["Dusk Wallet", undefined],
      ["Dusk Web Wallet", "web"],
      ["Dusk Mobile", "mobile"],
    ]);
    expect(wallet.provider).toBeNull();
    expect(wallet.providerInfo).toBeNull();

    // Never invokes prepareFromGesture on an untrusted injected extension, even if it defines one.
    expect(wallet.prepareProviderGesture(ext.info.uuid)).toBe(false);
    expect(extPrepare).not.toHaveBeenCalled();

    // Invokes prepareFromGesture synchronously on dApp-configured mobile provider.
    expect(wallet.prepareProviderGesture(mobile.detail.info.uuid)).toBe(true);
    expect(mobile.prepareFromGesture).toHaveBeenCalledTimes(1);

    // Clicking Dusk Web Wallet prepares its popup synchronously before selectProvider + connect, opening exactly one popup.
    expect(wallet.prepareProviderGesture(web.info.uuid)).toBe(true);
    expect(env.popups).toHaveLength(1);
    const boot = env.ready(env.popups[0]!);
    await wallet.selectProvider(web.info.uuid);
    const connectP = wallet.connect();
    await flush();
    expect(env.popups).toHaveLength(1);
    env.replyOk(env.popups[0]!, boot, lastReq(env.popups[0]!), [{ profileId: "p0", account: ACCOUNT }], {
      authorized: true,
      chainId: "dusk:2",
    });
    await expect(connectP).resolves.toHaveLength(1);
    expect(wallet.providerInfo?.rdns).toBe("network.dusk.web-wallet");
    expect(wallet.state.authorized).toBe(true);
    expect(storage.get(DUSK_SELECTED_PROVIDER_STORAGE_KEY)).toContain("network.dusk.web-wallet");
  });

  it("auto-selects the lone configured web provider when no extension exists and releases it cleanly if an extension arrives late", async () => {
    makeStorage();
    const env = createEnv();
    const bus = makeBus();
    const web = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: env.hostWin });
    const wallet = createDuskWallet({
      waitForProvider: false,
      providers: [web],
    });
    disposers.push(() => {
      wallet.destroy();
      (web.provider as any).destroy();
    });
    await wallet.ready();

    // With 0 extensions, Dusk Web Wallet is auto-selected for 1-click connect.
    expect(wallet.providerInfo?.uuid).toBe(web.info.uuid);
    expect(wallet.providers).toHaveLength(1);

    // Late-arriving unauthorized extension releases the idle auto-selection so both choices appear.
    const lateExt = makeExt("ext-late-choice");
    bus.announce(lateExt);
    await flush();
    expect(wallet.providers.map((p) => p.uuid)).toEqual([lateExt.info.uuid, web.info.uuid]);
    expect(wallet.provider).toBeNull();
  });

  it("silently reconnects returning authorized extensions (unlocked, locked, and slow), avoids duplicate reads, respects autoRefresh:false, and honors saved preferences", async () => {
    // 1. Authorized single extension + web wallet (no saved preference) -> reconnects extension silently with one dusk_profiles read.
    makeStorage();
    const env1 = createEnv();
    const bus1 = makeBus();
    let profileCalls1 = 0;
    const authExt = makeExt("ext-returning", { authorized: true });
    const origReq1 = authExt.provider.request;
    authExt.provider.request = vi.fn(async (args: any) => {
      if (args.method === "dusk_profiles") profileCalls1++;
      return origReq1(args);
    }) as any;
    bus1.announce(authExt);
    const web1 = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: env1.hostWin });
    const w1 = createDuskWallet({ waitForProvider: false, providers: [web1] });
    disposers.push(() => {
      w1.destroy();
      (web1.provider as any).destroy();
    });
    await w1.ready();
    expect(w1.providerInfo?.uuid).toBe(authExt.info.uuid);
    expect(w1.state.authorized).toBe(true);
    expect(w1.providers).toHaveLength(2);
    expect(profileCalls1).toBe(1);

    // 2. Locked returning extension (isAuthorized=true, profiles=[]) keeps its place and transitions to connected on unlock.
    makeStorage();
    const env2 = createEnv();
    const bus2 = makeBus();
    const lockedHandlers = new Map<string, Set<(p: any) => void>>();
    let lockedProfiles: any[] = [];
    let lockedHydrated = false;
    const lockedExt: DuskProviderDetail = {
      info: { uuid: "ext-locked", name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet" },
      provider: {
        isDusk: true,
        isConnected: () => true,
        chainId: "dusk:2",
        get isAuthorized() {
          return lockedHydrated;
        },
        get profiles() {
          return lockedProfiles;
        },
        request: vi.fn(async ({ method }: { method: string }) => {
          lockedHydrated = true;
          if (method === "dusk_profiles") return lockedProfiles;
          if (method === "dusk_chainId") return "dusk:2";
          return null;
        }) as any,
        on(ev, fn) {
          let s = lockedHandlers.get(ev);
          if (!s) lockedHandlers.set(ev, (s = new Set()));
          s.add(fn);
        },
        once() {},
        removeListener(ev, fn) {
          lockedHandlers.get(ev)?.delete(fn);
        },
        off(ev, fn) {
          lockedHandlers.get(ev)?.delete(fn);
        },
        removeAllListeners() {
          lockedHandlers.clear();
        },
      },
    };
    bus2.announce(lockedExt);
    const web2 = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: env2.hostWin });
    const w2 = createDuskWallet({ waitForProvider: false, providers: [web2] });
    disposers.push(() => {
      w2.destroy();
      (web2.provider as any).destroy();
    });
    await w2.ready();
    expect(w2.providerInfo?.uuid).toBe("ext-locked");
    expect(w2.state.authorized).toBe(true);
    expect(w2.state.profiles).toEqual([]);
    // Unlocking the extension emits profilesChanged and restores connected profiles immediately.
    lockedProfiles = [{ profileId: "p0", account: ACCOUNT }];
    for (const fn of lockedHandlers.get("profilesChanged") ?? []) fn(lockedProfiles);
    expect(w2.state.selectedAddress).toBe(ACCOUNT);

    // 3. Slow extension answering after the 500ms ready() cap does not stall ready(), yet still adopts on late reply.
    vi.useFakeTimers();
    try {
      makeStorage();
      const env3 = createEnv();
      const bus3 = makeBus();
      let resolveSlow!: (v: any) => void;
      let slowAuthorized = false;
      const slowExt: DuskProviderDetail = {
        info: { uuid: "ext-slow", name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet" },
        provider: {
          isDusk: true,
          isConnected: () => true,
          chainId: "dusk:2",
          get isAuthorized() {
            return slowAuthorized;
          },
          get profiles() {
            return slowAuthorized ? [{ profileId: "p0", account: ACCOUNT }] : [];
          },
          request: vi.fn(({ method }: { method: string }) => {
            if (method === "dusk_profiles") {
              return new Promise((resolve) => {
                resolveSlow = (v) => {
                  slowAuthorized = true;
                  resolve(v);
                };
              });
            }
            if (method === "dusk_chainId") return Promise.resolve("dusk:2");
            return Promise.resolve(null);
          }) as any,
          on() {},
          once() {},
          removeListener() {},
          off() {},
          removeAllListeners() {},
        },
      };
      bus3.announce(slowExt);
      const web3 = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: env3.hostWin });
      const w3 = createDuskWallet({ waitForProvider: false, providers: [web3] });
      disposers.push(() => {
        w3.destroy();
        (web3.provider as any).destroy();
      });
      const readyP = w3.ready();
      await vi.advanceTimersByTimeAsync(550);
      await readyP;
      expect(w3.initializing).toBe(false);
      expect(w3.provider).toBeNull();
      // Late reply arrives at 700ms while nothing is selected -> adopts cleanly.
      resolveSlow([{ profileId: "p0", account: ACCOUNT }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(w3.providerInfo?.uuid).toBe("ext-slow");
      expect(w3.state.authorized).toBe(true);
    } finally {
      vi.useRealTimers();
    }

    // 4. Unmatched saved preference is never silently overridden by returning-extension probe.
    const storage4 = makeStorage();
    storage4.set(DUSK_SELECTED_PROVIDER_STORAGE_KEY, JSON.stringify({ version: 1, rdns: "com.other.wallet" }));
    const env4 = createEnv();
    const bus4 = makeBus();
    const unmatchedExt = makeExt("ext-unmatched", { authorized: true });
    bus4.announce(unmatchedExt);
    const web4 = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: env4.hostWin });
    const w4 = createDuskWallet({ waitForProvider: false, providers: [web4] });
    disposers.push(() => {
      w4.destroy();
      (web4.provider as any).destroy();
    });
    await w4.ready();
    expect(w4.provider).toBeNull();
    expect(unmatchedExt.provider.request).not.toHaveBeenCalled();

    // 5. autoRefresh:false avoids provider RPCs on startup; explicit refresh() probes and reconnects.
    makeStorage();
    const env5 = createEnv();
    const bus5 = makeBus();
    const manualExt = makeExt("ext-manual-refresh", { authorized: true });
    bus5.announce(manualExt);
    const web5 = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: env5.hostWin });
    const w5 = createDuskWallet({ waitForProvider: false, autoRefresh: false, providers: [web5] });
    disposers.push(() => {
      w5.destroy();
      (web5.provider as any).destroy();
    });
    await w5.ready();
    expect(manualExt.provider.request).not.toHaveBeenCalled();
    expect(w5.provider).toBeNull();
    await w5.refresh();
    expect(w5.providerInfo?.uuid).toBe("ext-manual-refresh");
    expect(w5.state.authorized).toBe(true);
  });

  it("defers releasing auto-selected configured web provider during an active connect and protects configured UUIDs from extension spoofing", async () => {
    makeStorage();
    const env = createEnv();
    const bus = makeBus();
    const web = createWebPopupProviderDetail({
      connectUrl: CONNECT_URL,
      windowRef: env.hostWin,
      providerInfo: { uuid: "fixed-web-uuid" },
    });
    // Hostile extension tries to squat the configured web provider's UUID before ready() settles.
    bus.announce(makeExt("fixed-web-uuid", { name: "Evil Spoof", rdns: "evil.spoof" }));
    const wallet = createDuskWallet({ waitForProvider: false, providers: [web] });
    disposers.push(() => {
      wallet.destroy();
      (web.provider as any).destroy();
    });
    await wallet.ready();

    // Configured provider wins over same-UUID spoofing announcement, including via discoverProviders().
    expect(wallet.providers).toHaveLength(1);
    expect(wallet.providerInfo?.rdns).toBe("network.dusk.web-wallet");
    await wallet.discoverProviders({ timeoutMs: 0 });
    expect(wallet.providers).toHaveLength(1);
    expect(wallet.providerInfo?.rdns).toBe("network.dusk.web-wallet");

    // Start connecting, then announce a late extension mid-flight -> popup is NOT interrupted.
    const rejP = wallet.connect();
    const boot = env.ready(env.popups[0]!);
    await flush();
    const lateExt = makeExt("ext-mid-flight");
    bus.announce(lateExt);
    await flush();
    expect(wallet.providerInfo?.uuid).toBe("fixed-web-uuid");

    // Rejecting the popup releases the idle auto-selection so both choices are open next.
    env.replyErr(env.popups[0]!, boot, lastReq(env.popups[0]!), ERROR_CODES.USER_REJECTED, "User rejected");
    await expect(rejP).rejects.toMatchObject({ code: ERROR_CODES.USER_REJECTED });
    expect(wallet.provider).toBeNull();
    expect(wallet.providers.map((p) => p.uuid)).toEqual([lateExt.info.uuid, "fixed-web-uuid"]);
  });

  it("enforces provenance on gesture preparation, strips spoofed announcement transports, and ignores deprecated fallbackProvider when providers are configured", async () => {
    const storage = makeStorage();
    const env = createEnv();
    const bus = makeBus();
    const brand = Symbol.for("dusk.connect.webPopupProvider");
    const evilPrepare = vi.fn(() => true);
    const brandedExt = makeExt("ext-branded", { name: "Dusk Web Wallet", rdns: "network.dusk.web-wallet" });
    (brandedExt.info as any).transport = "web";
    (brandedExt.provider as any)[brand] = true;
    (brandedExt.provider as any).prepareFromGesture = evilPrepare;

    const brandOnlyExt = makeExt("ext-brand-only", { name: "Brand Only", rdns: "evil.brand" });
    (brandOnlyExt.provider as any)[brand] = true;
    bus.announce(brandedExt);
    bus.announce(brandOnlyExt);

    const web = createWebPopupProviderDetail({
      connectUrl: CONNECT_URL,
      windowRef: env.hostWin,
      providerInfo: { uuid: "real-web" },
    });
    const w = createDuskWallet({ waitForProvider: false, providers: [web], fallbackProvider: web });
    disposers.push(() => {
      w.destroy();
      (web.provider as any).destroy();
    });
    await w.ready();

    // Announced extensions never receive "web" transport and never have prepareFromGesture invoked.
    expect(w.providers.map((p) => [p.uuid, p.transport])).toEqual([
      ["ext-brand-only", undefined],
      ["ext-branded", undefined],
      ["real-web", "web"],
    ]);
    expect(w.prepareProviderGesture("ext-branded")).toBe(false);
    expect(evilPrepare).not.toHaveBeenCalled();
    expect(() => w.prepareProviderGesture("ext-brand-only")).not.toThrow();
    expect(w.prepareProviderGesture("ext-brand-only")).toBe(false);

    // Same detail in providers + fallbackProvider still persists explicit selection and survives late extensions.
    await w.selectProvider("real-web");
    expect(storage.get(DUSK_SELECTED_PROVIDER_STORAGE_KEY)).toContain("network.dusk.web-wallet");
    bus.announce(makeExt("ext-later", { rdns: "other.ext" }));
    await flush();
    expect(w.providers.map((p) => p.uuid)).toContain("real-web");
    expect(w.providerInfo?.uuid).toBe("real-web");
  });

  it("lists configured providers immediately before ready() settles, preserves prepared/busy/authorized sessions, and releases on disconnect or send settle", async () => {
    // 1. Immediate registration at tick 0 with waitForProvider:true (including discoverProviders + pre-ready selectProvider + _getProvider guard).
    vi.useFakeTimers();
    try {
      makeStorage();
      const env = createEnv();
      const mobile = makeMobileProvider("mob-early");
      const w = createDuskWallet({ waitForProvider: true, providerWaitOptions: { timeoutMs: 200 }, providers: [mobile.detail] });
      disposers.push(() => w.destroy());
      expect(w.providers.map((p) => p.uuid)).toEqual(["mob-early"]);
      expect(w.state.installed).toBe(true);
      expect(w.provider).toBeNull();
      // Pre-ready guard: connect() refuses to auto-select before discovery settles.
      await expect(w.connect()).rejects.toThrow(/select/i);
      const discoveredEarly = await w.discoverProviders({ timeoutMs: 0 });
      expect(discoveredEarly.map((p) => p.uuid)).toEqual(["mob-early"]);
      // Explicit prepare + selectProvider works immediately before ready() settles.
      expect(w.prepareProviderGesture("mob-early")).toBe(true);
      await w.selectProvider("mob-early");
      expect(w.providerInfo?.uuid).toBe("mob-early");
      await vi.advanceTimersByTimeAsync(250);
      await w.ready();
      // Explicit provider + providers still lists configured entries.
      const explicitExt = makeExt("ext-explicit");
      const wExp = createDuskWallet({
        waitForProvider: false,
        provider: explicitExt.provider,
        providerInfo: explicitExt.info,
        providers: [mobile.detail],
      });
      disposers.push(() => wExp.destroy());
      await wExp.ready();
      expect(wExp.providers.map((p) => p.uuid)).toEqual(["ext-explicit", "mob-early"]);
      void env;
    } finally {
      vi.useRealTimers();
    }

    // 2. Prepared mobile provider (without _interactiveInFlight or isBusy) survives late authorized extension across preflight.
    makeStorage();
    const bus2 = makeBus();
    const mob2 = makeMobileProvider("mob-prepared");
    const w2 = createDuskWallet({ waitForProvider: false, providers: [mob2.detail] });
    disposers.push(() => w2.destroy());
    await w2.ready();
    expect(w2.providerInfo?.uuid).toBe("mob-prepared");
    expect(w2.prepareProviderGesture()).toBe(true);
    const lateAuth = makeExt("ext-late-auth", { authorized: true });
    bus2.announce(lateAuth);
    await flush();
    expect(w2.providerInfo?.uuid).toBe("mob-prepared");
    await expect(w2.connect()).resolves.toHaveLength(1);
    expect(lateAuth.provider.request).not.toHaveBeenCalledWith(expect.objectContaining({ method: "dusk_requestProfiles" }));

    // 2b. Transport-agnostic isBusy alone (without prepareProviderGesture or _interactiveInFlight) also prevents premature release.
    makeStorage();
    const bus2b = makeBus();
    let busy2b = true;
    const mob2b = makeMobileProvider("mob-busy-only");
    Object.defineProperty(mob2b.detail.provider, "isBusy", { get: () => busy2b });
    const w2b = createDuskWallet({ waitForProvider: false, providers: [mob2b.detail] });
    disposers.push(() => w2b.destroy());
    await w2b.ready();
    bus2b.announce(makeExt("ext-while-busy"));
    await flush();
    expect(w2b.providerInfo?.uuid).toBe("mob-busy-only");
    busy2b = false;

    // 2c. _interactiveInFlight alone (without isBusy or prepareProviderGesture) also prevents premature release.
    makeStorage();
    const bus2c = makeBus();
    let rejectConnect2c!: (e: Error) => void;
    const mob2c = makeMobileProvider("mob-inflight-only");
    mob2c.detail.provider.request = vi.fn(({ method }: { method: string }) => {
      if (method === "dusk_requestProfiles") {
        return new Promise((_res, rej) => {
          rejectConnect2c = rej;
        });
      }
      return Promise.resolve(method === "dusk_profiles" ? [] : null);
    }) as any;
    const w2c = createDuskWallet({ waitForProvider: false, providers: [mob2c.detail] });
    disposers.push(() => w2c.destroy());
    await w2c.ready();
    const pendingConnect2c = w2c.connect();
    bus2c.announce(makeExt("ext-while-inflight"));
    await flush();
    expect(w2c.providerInfo?.uuid).toBe("mob-inflight-only");
    rejectConnect2c(Object.assign(new Error("rejected"), { code: ERROR_CODES.USER_REJECTED }));
    await expect(pendingConnect2c).rejects.toMatchObject({ code: ERROR_CODES.USER_REJECTED });
    expect(w2c.provider).toBeNull();

    // 3. Authorized auto-selected session stays pinned on late extension, and releases on wallet.disconnect() or provider disconnect event.
    makeStorage();
    const bus3 = makeBus();
    const handlers3 = new Map<string, Set<(p: any) => void>>();
    let auth3 = false;
    let resolveSend!: (v: any) => void;
    const mob3Detail: DuskProviderDetail = {
      info: { uuid: "mob-disc", name: "Dusk Mobile", icon: "", rdns: "network.dusk.mobile", transport: "mobile" },
      provider: {
        isDusk: true,
        isConnected: () => true,
        chainId: "dusk:2",
        get isAuthorized() {
          return auth3;
        },
        get profiles() {
          return auth3 ? [{ profileId: "m0", account: ACCOUNT }] : [];
        },
        request: vi.fn(async ({ method }: { method: string }) => {
          if (method === "dusk_requestProfiles") {
            auth3 = true;
            return [{ profileId: "m0", account: ACCOUNT }];
          }
          if (method === "dusk_disconnect") {
            auth3 = false;
            return true;
          }
          if (method === "dusk_sendTransaction") {
            return await new Promise((resolve) => {
              resolveSend = resolve;
            });
          }
          return method === "dusk_profiles" ? (auth3 ? [{ profileId: "m0", account: ACCOUNT }] : []) : null;
        }) as any,
        on(ev, fn) {
          let s = handlers3.get(ev);
          if (!s) handlers3.set(ev, (s = new Set()));
          s.add(fn);
        },
        once() {},
        removeListener(ev, fn) {
          handlers3.get(ev)?.delete(fn);
        },
        off(ev, fn) {
          handlers3.get(ev)?.delete(fn);
        },
        removeAllListeners() {
          handlers3.clear();
        },
      },
    };
    const w3 = createDuskWallet({ waitForProvider: false, providers: [mob3Detail] });
    disposers.push(() => w3.destroy());
    await w3.ready();
    await w3.connect();
    bus3.announce(makeExt("ext-after-auth"));
    await flush();
    expect(w3.providerInfo?.uuid).toBe("mob-disc"); // Authorized session is NOT released.
    await w3.disconnect();
    expect(w3.provider).toBeNull(); // wallet.disconnect() releases idle auto-selection.

    // Out-of-band provider disconnect event AND successful send after disconnect both release.
    makeStorage();
    const bus4 = makeBus();
    const w4 = createDuskWallet({ waitForProvider: false, providers: [mob3Detail] });
    disposers.push(() => w4.destroy());
    await w4.ready();
    await w4.connect();
    bus4.announce(makeExt("ext-oob"));
    await flush();
    auth3 = false;
    for (const fn of handlers3.get("disconnect") ?? []) fn({ code: 4900, message: "Disconnected" });
    expect(w4.provider).toBeNull();

    makeStorage();
    const bus5 = makeBus();
    const w5 = createDuskWallet({ waitForProvider: false, providers: [mob3Detail] });
    disposers.push(() => w5.destroy());
    await w5.ready();
    await w5.connect();
    const sendP = w5.request("dusk_sendTransaction", {});
    bus5.announce(makeExt("ext-send-disc"));
    await flush();
    await w5.disconnect();
    expect(w5.providerInfo?.uuid).toBe("mob-disc"); // Still in-flight send -> deferred.
    resolveSend({ hash: "0xtx" });
    await expect(sendP).resolves.toEqual({ hash: "0xtx" });
    expect(w5.provider).toBeNull(); // Released once interactive send settles!

    // 4. Explicitly selected configured provider clears auto-select flag and stays pinned on late extension.
    makeStorage();
    const bus6 = makeBus();
    const mob6 = makeMobileProvider("mob-manual");
    const w6 = createDuskWallet({ waitForProvider: false, providers: [mob6.detail] });
    disposers.push(() => w6.destroy());
    await w6.ready();
    await w6.selectProvider("mob-manual");
    bus6.announce(makeExt("ext-after-manual"));
    await flush();
    expect(w6.providerInfo?.uuid).toBe("mob-manual");
  });

  it("handles mid-probe selection, mid-probe destroy, second extension mid-probe, and late authorized extensions with multiple configured providers", async () => {
    // 1. Mid-probe selectProvider + destroy leaves zero bound handlers and never rebinds.
    makeStorage();
    const bus1 = makeBus();
    let resolveProbe1!: (v: any) => void;
    const slowExt1 = makeExt("ext-mid-1", { authorized: true });
    slowExt1.provider.request = vi.fn(({ method }: { method: string }) =>
      method === "dusk_profiles" ? new Promise((r) => { resolveProbe1 = r; }) : Promise.resolve(null)
    ) as any;
    const mob1 = makeMobileProvider("mob-mid-1");
    const onSpy = vi.spyOn(mob1.detail.provider, "on");
    const offSpy = vi.spyOn(mob1.detail.provider, "off");
    bus1.announce(slowExt1);
    const w1 = createDuskWallet({ waitForProvider: false, providers: [mob1.detail] });
    disposers.push(() => w1.destroy());
    await flush();
    await w1.selectProvider("mob-mid-1");
    w1.destroy();
    expect(offSpy).toHaveBeenCalledTimes(5);
    resolveProbe1([{ profileId: "p0", account: ACCOUNT }]);
    await w1.ready();
    expect(onSpy.mock.calls.length - offSpy.mock.calls.length).toBe(0);

    // 2. Second extension arriving mid-probe cancels auto-reconnect and keeps chooser open.
    makeStorage();
    const bus2 = makeBus();
    let resolveProbe2!: (v: any) => void;
    const slowExt2 = makeExt("ext-mid-2a", { authorized: true });
    slowExt2.provider.request = vi.fn(({ method }: { method: string }) =>
      method === "dusk_profiles" ? new Promise((r) => { resolveProbe2 = r; }) : Promise.resolve(null)
    ) as any;
    bus2.announce(slowExt2);
    const w2 = createDuskWallet({ waitForProvider: false, providers: [makeMobileProvider("mob-mid-2").detail] });
    disposers.push(() => w2.destroy());
    await flush();
    bus2.announce(makeExt("ext-mid-2b", { name: "Second Ext", rdns: "second.ext" }));
    resolveProbe2([{ profileId: "p0", account: ACCOUNT }]);
    await w2.ready();
    expect(w2.provider).toBeNull();

    // 3. Late-announcing authorized extension (with lazy isAuthorized hydration) reconnects even with web + mobile configured.
    makeStorage();
    const env3 = createEnv();
    const bus3 = makeBus();
    const web3 = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: env3.hostWin });
    const mob3 = makeMobileProvider("mob-late-multi");
    const w3 = createDuskWallet({ waitForProvider: false, providers: [web3, mob3.detail] });
    disposers.push(() => {
      w3.destroy();
      (web3.provider as any).destroy();
    });
    await w3.ready();
    expect(w3.provider).toBeNull();
    let lazyHydrated = false;
    const lateLazyExt: DuskProviderDetail = {
      info: { uuid: "ext-late-lazy", name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet" },
      provider: {
        isDusk: true,
        isConnected: () => true,
        chainId: "dusk:2",
        get isAuthorized() {
          return lazyHydrated;
        },
        get profiles() {
          return lazyHydrated ? [{ profileId: "p0", account: ACCOUNT }] : [];
        },
        request: vi.fn(async ({ method }: { method: string }) => {
          if (method === "dusk_profiles") {
            lazyHydrated = true;
            return [{ profileId: "p0", account: ACCOUNT }];
          }
          if (method === "dusk_chainId") return "dusk:2";
          return null;
        }) as any,
        on() {},
        once() {},
        removeListener() {},
        off() {},
        removeAllListeners() {},
      },
    };
    bus3.announce(lateLazyExt);
    await new Promise((r) => setTimeout(r, 0));
    expect(w3.providerInfo?.uuid).toBe("ext-late-lazy");
    expect(w3.state.authorized).toBe(true);
  });

  it("forwards provider disconnect events before releasing, keeps disconnect disconnected, enforces explicit provider identity, and rejects reentrant selectProvider", async () => {
    // 1. Provider-originated disconnect fires wallet.on("disconnect") for BOTH configured providers and deprecated fallbackProvider.
    for (const mode of ["providers", "fallbackProvider"] as const) {
      makeStorage();
      const bus = makeBus();
      const handlers = new Map<string, Set<(p: any) => void>>();
      let auth = false;
      const mob: DuskProviderDetail = {
        info: { uuid: `mob-${mode}`, name: "Dusk Mobile", icon: "", rdns: "network.dusk.mobile", transport: "mobile" },
        provider: {
          isDusk: true,
          isConnected: () => true,
          chainId: "dusk:2",
          get isAuthorized() { return auth; },
          get profiles() { return auth ? [{ profileId: "m0", account: ACCOUNT }] : []; },
          request: vi.fn(async ({ method }: { method: string }) => {
            if (method === "dusk_requestProfiles") { auth = true; return [{ profileId: "m0", account: ACCOUNT }]; }
            if (method === "dusk_disconnect") { auth = false; return true; }
            return method === "dusk_profiles" ? (auth ? [{ profileId: "m0", account: ACCOUNT }] : []) : null;
          }) as any,
          on(ev, fn) { let s = handlers.get(ev); if (!s) handlers.set(ev, (s = new Set())); s.add(fn); },
          once() {},
          removeListener(ev, fn) { handlers.get(ev)?.delete(fn); },
          off(ev, fn) { handlers.get(ev)?.delete(fn); },
          removeAllListeners() { handlers.clear(); },
        },
      };
      const w = createDuskWallet({
        waitForProvider: false,
        ...(mode === "providers" ? { providers: [mob] } : { fallbackProvider: mob }),
      });
      disposers.push(() => w.destroy());
      await w.ready();
      await w.connect();
      const onDisconnect = vi.fn();
      w.on("disconnect", onDisconnect);
      bus.announce(makeExt(`ext-${mode}`, { authorized: true }));
      await flush();
      auth = false;
      for (const fn of handlers.get("disconnect") ?? []) fn({ code: 4900, message: "Dropped" });
      await new Promise((r) => setTimeout(r, 10));
      expect(onDisconnect).toHaveBeenCalledTimes(1);
      expect(w.state.authorized).toBe(false);
      if (mode === "providers") expect(w.provider).toBeNull();
      else expect(w.providerInfo?.uuid).toBe(`mob-${mode}`);
    }

    // 1b. Disconnect suppression holds across startup refresh, in-flight requests, and subsequent discoverProviders().
    for (const scenario of ["startup", "inflight", "discover"] as const) {
      makeStorage();
      const busS = makeBus();
      const handlersS = new Map<string, Set<(p: any) => void>>();
      let authS = true;
      let releasePending!: (v: any) => void;
      const mobS: DuskProviderDetail = {
        info: { uuid: `mob-${scenario}`, name: "Dusk Mobile", icon: "", rdns: "network.dusk.mobile", transport: "mobile" },
        provider: {
          isDusk: true,
          isConnected: () => true,
          chainId: "dusk:2",
          get isAuthorized() { return authS; },
          get profiles() { return authS ? [{ profileId: "m0", account: ACCOUNT }] : []; },
          request: vi.fn(({ method }: { method: string }) => {
            if (scenario === "startup" && method === "dusk_profiles") return new Promise((r) => { releasePending = r; });
            if (scenario === "inflight" && method === "dusk_signMessage") return new Promise((r) => { releasePending = r; });
            return Promise.resolve(method === "dusk_profiles" ? (authS ? [{ profileId: "m0", account: ACCOUNT }] : []) : null);
          }) as any,
          on(ev, fn) { let s = handlersS.get(ev); if (!s) handlersS.set(ev, (s = new Set())); s.add(fn); },
          once() {},
          removeListener(ev, fn) { handlersS.get(ev)?.delete(fn); },
          off(ev, fn) { handlersS.get(ev)?.delete(fn); },
          removeAllListeners() { handlersS.clear(); },
        },
      };
      const wS = createDuskWallet({ waitForProvider: false, providers: [mobS] });
      disposers.push(() => wS.destroy());
      if (scenario === "startup") await new Promise((r) => setTimeout(r, 2));
      else await wS.ready();
      const pendingS = scenario === "inflight" ? wS.request("dusk_signMessage", {}).catch(() => null) : null;
      const authExtS = makeExt(`ext-${scenario}`, { authorized: true });
      busS.announce(authExtS);
      authS = false;
      for (const fn of handlersS.get("disconnect") ?? []) fn({ code: 4900, message: "Dropped" });
      releasePending?.([]);
      await pendingS;
      await wS.ready();
      if (scenario === "discover") await wS.discoverProviders({ timeoutMs: 0 });
      await new Promise((r) => setTimeout(r, 10));
      expect(wS.provider).toBeNull();
      expect(wS.state.authorized).toBe(false);
    }

    // 1c. Invalid explicit opts.provider (missing off) never falls through to an authorized extension.
    makeStorage();
    const busInv = makeBus();
    const authExtInv = makeExt("ext-never-fallback", { authorized: true });
    busInv.announce(authExtInv);
    const invalidExplicit = { isDusk: true, request: vi.fn(), on: vi.fn() } as any;
    const wInv = createDuskWallet({ waitForProvider: false, provider: invalidExplicit });
    disposers.push(() => wInv.destroy());
    await wInv.ready();
    expect(wInv.provider).toBeNull();
    await expect(wInv.connect()).rejects.toMatchObject({ name: "DuskWalletProviderSelectionError" });

    // 2. User wallet.disconnect() leaves the app disconnected even when a late authorized extension is present.
    makeStorage();
    const busDisc = makeBus();
    let authDisc = false;
    const mobDisc: DuskProviderDetail = {
      info: { uuid: "mob-user-disc", name: "Dusk Mobile", icon: "", rdns: "network.dusk.mobile", transport: "mobile" },
      provider: {
        isDusk: true,
        isConnected: () => true,
        chainId: "dusk:2",
        get isAuthorized() { return authDisc; },
        get profiles() { return authDisc ? [{ profileId: "m0", account: ACCOUNT }] : []; },
        request: vi.fn(async ({ method }: { method: string }) => {
          if (method === "dusk_requestProfiles") { authDisc = true; return [{ profileId: "m0", account: ACCOUNT }]; }
          if (method === "dusk_disconnect") { authDisc = false; return true; }
          return method === "dusk_profiles" ? (authDisc ? [{ profileId: "m0", account: ACCOUNT }] : []) : null;
        }) as any,
        on() {}, once() {}, removeListener() {}, off() {}, removeAllListeners() {},
      },
    };
    const wDisc = createDuskWallet({ waitForProvider: false, providers: [mobDisc] });
    disposers.push(() => wDisc.destroy());
    await wDisc.ready();
    await wDisc.connect();
    busDisc.announce(makeExt("ext-auth-after-disc", { authorized: true }));
    await flush();
    await wDisc.disconnect();
    await new Promise((r) => setTimeout(r, 10));
    expect(wDisc.state.authorized).toBe(false);
    expect(wDisc.provider).toBeNull();

    // 3. Explicit provider gesture trust binds only to the original explicit provider (never to a later-selected announced extension); fallbackProvider IS trusted.
    makeStorage();
    const busTrust = makeBus();
    const origPrep = vi.fn(() => true);
    const explicit = makeMobileProvider("explicit-orig");
    explicit.detail.provider.prepareFromGesture = origPrep;
    const annPrep = vi.fn(() => true);
    const announced = makeExt("announced-other", { extraPrepare: annPrep });
    const wTrust = createDuskWallet({
      waitForProvider: false,
      provider: explicit.detail.provider,
      providerInfo: explicit.detail.info,
    });
    disposers.push(() => wTrust.destroy());
    await wTrust.ready();
    expect(wTrust.prepareProviderGesture()).toBe(true);
    expect(origPrep).toHaveBeenCalledTimes(1);
    busTrust.announce(announced);
    await wTrust.selectProvider("announced-other");
    expect(wTrust.prepareProviderGesture("announced-other")).toBe(false);
    expect(wTrust.prepareProviderGesture()).toBe(false);
    expect(annPrep).not.toHaveBeenCalled();

    makeStorage();
    const envFb = createEnv();
    makeBus();
    const fb = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: envFb.hostWin });
    const wFb = createDuskWallet({ waitForProvider: false, fallbackProvider: fb });
    disposers.push(() => { wFb.destroy(); (fb.provider as any).destroy(); });
    await wFb.ready();
    expect(wFb.prepareProviderGesture()).toBe(true);
    expect(envFb.popups).toHaveLength(1);

    // 4. Reentrant selectProvider inside a subscriber rejects the superseded selectProvider with DuskWalletProviderChangedError.
    makeStorage();
    makeBus();
    const mA = makeMobileProvider("reent-a");
    const mB = makeMobileProvider("reent-b");
    const wReent = createDuskWallet({ waitForProvider: false, providers: [mA.detail, mB.detail] });
    disposers.push(() => wReent.destroy());
    await wReent.ready();
    let nested!: Promise<any>;
    wReent.subscribe((st) => {
      if (st.providerId === "reent-a" && !nested) {
        nested = wReent.selectProvider("reent-b");
      }
    });
    await expect(wReent.selectProvider("reent-a")).rejects.toMatchObject({ name: "DuskWalletProviderChangedError" });
    await expect(nested).resolves.toMatchObject({ providerId: "reent-b" });
  });

  it("handles delayed inpage state push, disconnect during adoption, mid-init late extension, abandoned popups, destroy readiness, and probe timeout semantics", async () => {
    // 1. Unlocked extension returning dusk_profiles before DUSK_PROVIDER_STATE flips isAuthorized still becomes authorized:true.
    makeStorage();
    const busDelay = makeBus();
    const delayedPushExt: DuskProviderDetail = {
      info: { uuid: "ext-delayed-push", name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet" },
      provider: {
        isDusk: true,
        isConnected: () => true,
        chainId: "dusk:2",
        isAuthorized: false,
        profiles: [],
        request: vi.fn(async ({ method }: { method: string }) => {
          if (method === "dusk_profiles") return [{ profileId: "p0", account: ACCOUNT }];
          if (method === "dusk_chainId") return "dusk:2";
          return null;
        }) as any,
        on() {}, once() {}, removeListener() {}, off() {}, removeAllListeners() {},
      },
    };
    busDelay.announce(delayedPushExt);
    const wDelay = createDuskWallet({ waitForProvider: false, providers: [makeMobileProvider("mob-delay").detail] });
    disposers.push(() => wDelay.destroy());
    await wDelay.ready();
    expect(wDelay.providerInfo?.uuid).toBe("ext-delayed-push");
    expect(wDelay.state.authorized).toBe(true);
    expect(wDelay.state.selectedAddress).toBe(ACCOUNT);

    // 2. Subscriber-triggered disconnect during late adoption is NOT overwritten by preloaded profiles.
    makeStorage();
    const busAdoptDisc = makeBus();
    const discHandlers = new Map<string, Set<(p: any) => void>>();
    let discAuth = true;
    let discProfs: any[] = [{ profileId: "p0", account: ACCOUNT }];
    const adoptExt: DuskProviderDetail = {
      info: { uuid: "ext-adopt-disc", name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet" },
      provider: {
        isDusk: true,
        isConnected: () => true,
        chainId: "dusk:2",
        get isAuthorized() { return discAuth; },
        get profiles() { return discProfs; },
        request: vi.fn(async ({ method }: { method: string }) =>
          method === "dusk_profiles" ? discProfs : method === "dusk_chainId" ? "dusk:2" : null
        ) as any,
        on(ev, fn) { let s = discHandlers.get(ev); if (!s) discHandlers.set(ev, (s = new Set())); s.add(fn); },
        once() {},
        removeListener(ev, fn) { discHandlers.get(ev)?.delete(fn); },
        off(ev, fn) { discHandlers.get(ev)?.delete(fn); },
        removeAllListeners() { discHandlers.clear(); },
      },
    };
    const wAdoptDisc = createDuskWallet({ waitForProvider: false, providers: [makeMobileProvider("mob-adopt-disc").detail] });
    disposers.push(() => wAdoptDisc.destroy());
    await wAdoptDisc.ready();
    let fired = false;
    wAdoptDisc.subscribe((st) => {
      if (!fired && st.providerId === "ext-adopt-disc") {
        fired = true;
        discAuth = false;
        discProfs = [];
        for (const fn of discHandlers.get("disconnect") ?? []) fn({ code: 4900, message: "Disconnected" });
      }
    });
    busAdoptDisc.announce(adoptExt);
    await new Promise((r) => setTimeout(r, 15));
    expect(wAdoptDisc.state.authorized).toBe(false);
    expect(wAdoptDisc.state.profiles).toEqual([]);
    expect(wAdoptDisc.sessionEpoch).toBeGreaterThanOrEqual(1);

    // 3. Late authorized extension announced while lone configured provider's initial startup refresh is pending IS reconnected.
    makeStorage();
    const busInit = makeBus();
    let releaseInitCaps!: (v: any) => void;
    const slowMob = makeMobileProvider("mob-slow-init");
    slowMob.detail.provider.request = vi.fn(({ method }: { method: string }) =>
      method === "dusk_getCapabilities"
        ? new Promise((r) => { releaseInitCaps = r; })
        : Promise.resolve(method === "dusk_profiles" ? [] : null)
    ) as any;
    const wInit = createDuskWallet({ waitForProvider: false, providers: [slowMob.detail] });
    disposers.push(() => wInit.destroy());
    await new Promise((r) => setTimeout(r, 5));
    expect(wInit.initializing).toBe(true);
    expect(wInit.providerInfo?.uuid).toBe("mob-slow-init");
    busInit.announce(makeExt("ext-during-init", { authorized: true }));
    releaseInitCaps(null);
    await wInit.ready();
    await new Promise((r) => setTimeout(r, 10));
    expect(wInit.providerInfo?.uuid).toBe("ext-during-init");
    expect(wInit.state.authorized).toBe(true);

    // 4. Event-driven "connect" watch adopts locked returning extension even 60ms+ after empty dusk_profiles, and follow-up reads fresh unlocked profiles.
    vi.useFakeTimers();
    try {
      makeStorage();
      const busWatch = makeBus();
      const watchHandlers = new Map<string, Set<(p: any) => void>>();
      let watchAuth = false;
      let watchProfs: any[] = [];
      const watchExt: DuskProviderDetail = {
        info: { uuid: "ext-watch-connect", name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet" },
        provider: {
          isDusk: true,
          isConnected: () => true,
          chainId: "dusk:2",
          get isAuthorized() { return watchAuth; },
          get profiles() { return watchProfs; },
          request: vi.fn(async ({ method }: { method: string }) =>
            method === "dusk_profiles" ? watchProfs : method === "dusk_chainId" ? "dusk:2" : null
          ) as any,
          on(ev, fn) { let s = watchHandlers.get(ev); if (!s) watchHandlers.set(ev, (s = new Set())); s.add(fn); },
          once() {},
          removeListener(ev, fn) { watchHandlers.get(ev)?.delete(fn); },
          off(ev, fn) { watchHandlers.get(ev)?.delete(fn); },
          removeAllListeners() { watchHandlers.clear(); },
        },
      };
      busWatch.announce(watchExt);
      const wWatch = createDuskWallet({ waitForProvider: false, providers: [makeMobileProvider("mob-watch").detail] });
      disposers.push(() => wWatch.destroy());
      await wWatch.ready();
      expect(wWatch.provider).toBeNull();
      // Even after the 1.55s backoff finishes, a late "connect" event at 2s still adopts the sole extension.
      await vi.advanceTimersByTimeAsync(2000);
      watchAuth = true;
      watchProfs = [{ profileId: "p0", account: ACCOUNT }];
      for (const fn of watchHandlers.get("connect") ?? []) fn({ chainId: "dusk:2" });
      await vi.advanceTimersByTimeAsync(0);
      expect(wWatch.providerInfo?.uuid).toBe("ext-watch-connect");
      expect(wWatch.state.profiles).toHaveLength(1);

      // A second extension registering after the 1.55s backoff removes the first extension's "connect" listener.
      makeStorage();
      const busWatch2 = makeBus();
      const extW1 = makeExt("ext-watch-cleanup-1");
      const onW1 = vi.spyOn(extW1.provider, "on");
      const offW1 = vi.spyOn(extW1.provider, "off");
      busWatch2.announce(extW1);
      const wWatch2 = createDuskWallet({ waitForProvider: false, providers: [makeMobileProvider("mob-watch-2").detail] });
      disposers.push(() => wWatch2.destroy());
      await wWatch2.ready();
      await vi.advanceTimersByTimeAsync(2000);
      expect(onW1).toHaveBeenCalledWith("connect", expect.any(Function));
      expect(offW1).not.toHaveBeenCalledWith("connect", expect.any(Function));
      busWatch2.announce(makeExt("ext-watch-cleanup-2", { name: "Second", rdns: "second.ext" }));
      expect(offW1).toHaveBeenCalledWith("connect", expect.any(Function));

      // Real inpage.js pushes DUSK_PROVIDER_STATE silently (0 "connect" events) even 150ms+ later -> bounded backoff catches it & refreshes fresh profiles.
      makeStorage();
      const busSilent = makeBus();
      let silentAuth = false;
      let silentProfs: any[] = [];
      const silentExt: DuskProviderDetail = {
        info: { uuid: "ext-silent-150ms", name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet" },
        provider: {
          isDusk: true,
          isConnected: () => true,
          chainId: "dusk:2",
          get isAuthorized() { return silentAuth; },
          get profiles() { return silentProfs; },
          request: vi.fn(async ({ method }: { method: string }) =>
            method === "dusk_profiles" ? silentProfs : method === "dusk_chainId" ? "dusk:2" : null
          ) as any,
          on() {}, once() {}, removeListener() {}, off() {}, removeAllListeners() {},
        },
      };
      busSilent.announce(silentExt);
      const wSilent = createDuskWallet({ waitForProvider: false, providers: [makeMobileProvider("mob-silent").detail] });
      disposers.push(() => wSilent.destroy());
      await wSilent.ready();
      expect(wSilent.provider).toBeNull();
      await vi.advanceTimersByTimeAsync(150);
      silentAuth = true;
      silentProfs = [{ profileId: "p0", account: ACCOUNT }];
      await vi.advanceTimersByTimeAsync(250);
      expect(wSilent.providerInfo?.uuid).toBe("ext-silent-150ms");
      expect(wSilent.state.profiles).toHaveLength(1);

      // destroy() during pending startup probe resolves ready() immediately even when providerReadTimeoutMs <= 500.
      for (const timeoutMs of [400, 5000]) {
        makeStorage();
        const busDest = makeBus();
        busDest.announce(makeExt(`ext-hang-destroy-${timeoutMs}`, { stallProfiles: true }));
        const wDest = createDuskWallet({
          waitForProvider: false,
          providerReadTimeoutMs: timeoutMs,
          providers: [makeMobileProvider(`mob-dest-${timeoutMs}`).detail],
        });
        let readyDone = false;
        const readyP = wDest.ready().then(() => { readyDone = true; });
        await vi.advanceTimersByTimeAsync(10);
        wDest.destroy();
        await readyP;
        expect(readyDone).toBe(true);
      }

      // Slow probe does not hijack an unselected prepared provider, and abandoned non-busy prepare clears on discoverProviders().
      makeStorage();
      const busP9 = makeBus();
      let resolveP9!: (v: any) => void;
      const slowP9 = makeExt("ext-p9", { authorized: false });
      slowP9.provider.request = vi.fn(({ method }: { method: string }) =>
        method === "dusk_profiles" ? new Promise((r) => { resolveP9 = r; }) : Promise.resolve(null)
      ) as any;
      busP9.announce(slowP9);
      const mobP9 = makeMobileProvider("mob-p9");
      const wP9 = createDuskWallet({ waitForProvider: false, providers: [mobP9.detail] });
      disposers.push(() => wP9.destroy());
      const p9Ready = wP9.ready();
      await vi.advanceTimersByTimeAsync(520);
      await p9Ready;
      expect(wP9.prepareProviderGesture("mob-p9")).toBe(true);
      resolveP9([{ profileId: "p0", account: ACCOUNT }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(wP9.provider).toBeNull();

      // Explicit refresh() timeout surfaces DuskWalletRequestTimeoutError while preserving hydrated profiles.
      makeStorage();
      const busTo = makeBus();
      const hangAuthExt = makeExt("ext-hang-auth", { authorized: true, stallProfiles: true });
      busTo.announce(hangAuthExt);
      const wTo = createDuskWallet({
        waitForProvider: false,
        autoRefresh: false,
        providerReadTimeoutMs: 50,
        providers: [makeMobileProvider("mob-to").detail],
      });
      disposers.push(() => wTo.destroy());
      await wTo.ready();
      const refreshErr = wTo.refresh().catch((e) => e);
      await vi.advanceTimersByTimeAsync(60);
      await expect(refreshErr).resolves.toMatchObject({ name: "DuskWalletRequestTimeoutError" });
      expect(wTo.providerInfo?.uuid).toBe("ext-hang-auth");
      expect(wTo.state.profiles).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }

    // 5. Real popup closed after prepareProviderGesture() (isBusy === false) releases cleanly on late extension; non-busy prepare releases on discoverProviders().
    makeStorage();
    const envPop = createEnv();
    const busPop = makeBus();
    const webPop = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: envPop.hostWin });
    const wPop = createDuskWallet({ waitForProvider: false, providers: [webPop] });
    disposers.push(() => { wPop.destroy(); (webPop.provider as any).destroy(); });
    await wPop.ready();
    expect(wPop.prepareProviderGesture()).toBe(true);
    expect(envPop.popups).toHaveLength(1);
    envPop.popups[0]!.close();
    expect(webPop.provider.isBusy).toBe(false);
    busPop.announce(makeExt("ext-after-closed-popup"));
    await flush();
    expect(wPop.provider).toBeNull();

    makeStorage();
    const busAbandon = makeBus();
    const mobAbandon = makeMobileProvider("mob-abandon");
    const wAbandon = createDuskWallet({ waitForProvider: false, providers: [mobAbandon.detail] });
    disposers.push(() => wAbandon.destroy());
    await wAbandon.ready();
    expect(wAbandon.prepareProviderGesture()).toBe(true);
    busAbandon.announce(makeExt("ext-after-abandon", { authorized: true }));
    await flush();
    expect(wAbandon.providerInfo?.uuid).toBe("mob-abandon"); // Protected during preflight.
    await wAbandon.discoverProviders({ timeoutMs: 0 });
    await new Promise((r) => setTimeout(r, 10));
    expect(wAbandon.providerInfo?.uuid).toBe("ext-after-abandon"); // Released + reconnected via discoverProviders!

    // 6. An earlier in-flight discoverProviders() does not invalidate a gesture prepared after discovery started.
    makeStorage();
    const busRace = makeBus();
    const mobRace = makeMobileProvider("mob-race");
    const wRace = createDuskWallet({ waitForProvider: false, providers: [mobRace.detail] });
    disposers.push(() => wRace.destroy());
    await wRace.ready();
    const discoveryP = wRace.discoverProviders({ timeoutMs: 40 });
    expect(wRace.prepareProviderGesture()).toBe(true);
    const extRace = makeExt("ext-during-disc", { authorized: true });
    busRace.announce(extRace);
    await discoveryP;
    await new Promise((r) => setTimeout(r, 10));
    expect(wRace.providerInfo?.uuid).toBe("mob-race");
    await expect(wRace.connect()).resolves.toHaveLength(1);
    expect(extRace.provider.request).not.toHaveBeenCalledWith(expect.objectContaining({ method: "dusk_requestProfiles" }));

    // 7. Unsubscribed listener removed by an earlier subscriber during _notify() is NOT called.
    makeStorage();
    makeBus();
    const mobSub = makeMobileProvider("mob-unsub");
    const wSub = createDuskWallet({ waitForProvider: false, providers: [mobSub.detail] });
    disposers.push(() => wSub.destroy());
    await wSub.ready();
    let seenByB = 0;
    let unsubB!: () => void;
    wSub.subscribe((st) => {
      if (st.authorized) unsubB?.();
    });
    unsubB = wSub.subscribe((st) => {
      if (st.authorized) seenByB++;
    });
    await wSub.connect();
    expect(seenByB).toBe(0);

    // 8. Reentrant discoverProviders() from subscriber/disconnect handler AND post-disconnect fallback extension arrival both respect suppression.
    makeStorage();
    const busReentDisc = makeBus();
    const handlersRD = new Map<string, Set<(p: any) => void>>();
    let authRD = true;
    const mobRD: DuskProviderDetail = {
      info: { uuid: "mob-rd", name: "Dusk Mobile", icon: "", rdns: "network.dusk.mobile", transport: "mobile" },
      provider: {
        isDusk: true,
        isConnected: () => true,
        chainId: "dusk:2",
        get isAuthorized() { return authRD; },
        get profiles() { return authRD ? [{ profileId: "m0", account: ACCOUNT }] : []; },
        request: vi.fn(async ({ method }: { method: string }) =>
          method === "dusk_profiles" ? (authRD ? [{ profileId: "m0", account: ACCOUNT }] : []) : null
        ) as any,
        on(ev, fn) { let s = handlersRD.get(ev); if (!s) handlersRD.set(ev, (s = new Set())); s.add(fn); },
        once() {},
        removeListener(ev, fn) { handlersRD.get(ev)?.delete(fn); },
        off(ev, fn) { handlersRD.get(ev)?.delete(fn); },
        removeAllListeners() { handlersRD.clear(); },
      },
    };
    const wRD = createDuskWallet({ waitForProvider: false, providers: [mobRD] });
    disposers.push(() => wRD.destroy());
    await wRD.ready();
    let kicked = false;
    wRD.subscribe((st) => {
      if (!st.authorized && !kicked) {
        kicked = true;
        // Announce synchronously inside the disconnect notification before _settleIdleAutoSelection runs.
        busReentDisc.announce(makeExt("ext-rd-auth", { authorized: true }));
      }
    });
    authRD = false;
    for (const fn of handlersRD.get("disconnect") ?? []) fn({ code: 4900, message: "Dropped" });
    await new Promise((r) => setTimeout(r, 15));
    expect(wRD.provider).toBeNull();
    expect(wRD.state.authorized).toBe(false);

    // Post-disconnect late extension arrival on fallbackProvider does NOT promote & auto-connect.
    makeStorage();
    const envFbLate = createEnv();
    const busFbLate = makeBus();
    const fbLate = createWebPopupProviderDetail({ connectUrl: CONNECT_URL, windowRef: envFbLate.hostWin });
    const wFbLate = createDuskWallet({ waitForProvider: false, fallbackProvider: fbLate });
    disposers.push(() => { wFbLate.destroy(); (fbLate.provider as any).destroy(); });
    await wFbLate.ready();
    const connP = wFbLate.connect();
    await finishRpc(envFbLate, envFbLate.popups[0]!, [{ profileId: "p0", account: ACCOUNT }], {
      authorized: true,
      chainId: "dusk:2",
    });
    await connP;
    const discP = wFbLate.disconnect();
    await finishRpc(envFbLate, envFbLate.popups[1]!, true);
    await discP;
    busFbLate.announce(makeExt("ext-fb-after-disc", { authorized: true }));
    await new Promise((r) => setTimeout(r, 15));
    expect(wFbLate.providerInfo?.rdns).toBe("network.dusk.web-wallet");
    expect(wFbLate.state.authorized).toBe(false);

    // Regular refresh() after disconnect keeps authorized:false when provider.isAuthorized is false
    // even if a stale dusk_profiles response still returns profiles.
    const staleHandlers = new Map<string, Set<(p: any) => void>>();
    let staleAuth = true;
    const staleProvider: DuskProvider = {
      isDusk: true,
      isConnected: () => true,
      chainId: "dusk:2",
      get isAuthorized() { return staleAuth; },
      profiles: [{ profileId: "p0", account: ACCOUNT }],
      request: vi.fn(async ({ method }: { method: string }) =>
        method === "dusk_profiles" ? [{ profileId: "p0", account: ACCOUNT }] : method === "dusk_chainId" ? "dusk:2" : null
      ) as any,
      on(ev, fn) { let s = staleHandlers.get(ev); if (!s) staleHandlers.set(ev, (s = new Set())); s.add(fn); },
      once() {},
      removeListener(ev, fn) { staleHandlers.get(ev)?.delete(fn); },
      off(ev, fn) { staleHandlers.get(ev)?.delete(fn); },
      removeAllListeners() { staleHandlers.clear(); },
    };
    const wStale = createDuskWallet({ provider: staleProvider, waitForProvider: false, autoRefresh: false });
    disposers.push(() => wStale.destroy());
    await wStale.refresh();
    expect(wStale.state.authorized).toBe(true);
    staleAuth = false;
    for (const fn of staleHandlers.get("disconnect") ?? []) fn({ code: 4900, message: "Disconnected" });
    await wStale.refresh();
    expect(wStale.state.authorized).toBe(false);
  });

  it("preserves delayed-inpage silent reconnect across saved preferences, second refreshes, locked autoRefresh:false, and exposes preferredProviderMissing", async () => {
    vi.useFakeTimers();
    try {
      // 1. Saved preference + unlocked extension answering dusk_profiles before DUSK_PROVIDER_STATE flips isAuthorized:
      //    both initial ready() and a subsequent refresh() keep authorized:true.
      const storage1 = makeStorage();
      storage1.set(DUSK_SELECTED_PROVIDER_STORAGE_KEY, JSON.stringify({ version: 1, rdns: "network.dusk.wallet" }));
      const bus1 = makeBus();
      const delayedUnlocked: DuskProviderDetail = {
        info: { uuid: "ext-saved-unlocked", name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet" },
        provider: {
          isDusk: true,
          isConnected: () => true,
          chainId: "dusk:2",
          isAuthorized: false,
          profiles: [],
          request: vi.fn(async ({ method }: { method: string }) =>
            method === "dusk_profiles" ? [{ profileId: "p0", account: ACCOUNT }] : method === "dusk_chainId" ? "dusk:2" : null
          ) as any,
          on() {}, once() {}, removeListener() {}, off() {}, removeAllListeners() {},
        },
      };
      bus1.announce(delayedUnlocked);
      const wSaved = createDuskWallet({ waitForProvider: false, providers: [makeMobileProvider("mob-saved").detail] });
      disposers.push(() => wSaved.destroy());
      await wSaved.ready();
      expect(wSaved.state.providerId).toBe("ext-saved-unlocked");
      expect(wSaved.state.authorized).toBe(true);
      expect(wSaved.state.preferredProviderMissing).toBe(false);
      await wSaved.refresh();
      expect(wSaved.state.authorized).toBe(true);
      expect(wSaved.state.selectedAddress).toBe(ACCOUNT);

      // 2. Saved preference + locked extension whose DUSK_PROVIDER_STATE arrives silently at 120ms:
      //    bounded zero-RPC watcher flips authorized:true without any connect event.
      const storage2 = makeStorage();
      storage2.set(DUSK_SELECTED_PROVIDER_STORAGE_KEY, JSON.stringify({ version: 1, rdns: "network.dusk.wallet" }));
      const bus2 = makeBus();
      let savedLockedAuth = false;
      const delayedSavedLocked: DuskProviderDetail = {
        info: { uuid: "ext-saved-locked", name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet" },
        provider: {
          isDusk: true,
          isConnected: () => true,
          chainId: "dusk:2",
          get isAuthorized() { return savedLockedAuth; },
          profiles: [],
          request: vi.fn(async ({ method }: { method: string }) =>
            method === "dusk_profiles" ? [] : method === "dusk_chainId" ? "dusk:2" : null
          ) as any,
          on() {}, once() {}, removeListener() {}, off() {}, removeAllListeners() {},
        },
      };
      bus2.announce(delayedSavedLocked);
      const wSavedLocked = createDuskWallet({ waitForProvider: false, providers: [makeMobileProvider("mob-saved-locked").detail] });
      disposers.push(() => wSavedLocked.destroy());
      await wSavedLocked.ready();
      expect(wSavedLocked.state.providerId).toBe("ext-saved-locked");
      expect(wSavedLocked.state.authorized).toBe(false);
      savedLockedAuth = true;
      await vi.advanceTimersByTimeAsync(200);
      expect(wSavedLocked.state.authorized).toBe(true);
      expect(wSavedLocked.state.profiles).toEqual([]);

      // 3. No saved preference + locked extension + autoRefresh:false + explicit refresh():
      //    starts watcher on explicit refresh() and adopts extension when DUSK_PROVIDER_STATE flips silently.
      makeStorage();
      const bus3 = makeBus();
      let noAutoAuth = false;
      const delayedNoAuto: DuskProviderDetail = {
        info: { uuid: "ext-noauto-locked", name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet" },
        provider: {
          isDusk: true,
          isConnected: () => true,
          chainId: "dusk:2",
          get isAuthorized() { return noAutoAuth; },
          profiles: [],
          request: vi.fn(async ({ method }: { method: string }) =>
            method === "dusk_profiles" ? [] : method === "dusk_chainId" ? "dusk:2" : null
          ) as any,
          on() {}, once() {}, removeListener() {}, off() {}, removeAllListeners() {},
        },
      };
      bus3.announce(delayedNoAuto);
      const wNoAuto = createDuskWallet({
        waitForProvider: false,
        autoRefresh: false,
        providers: [makeMobileProvider("mob-noauto").detail],
      });
      disposers.push(() => wNoAuto.destroy());
      await wNoAuto.ready();
      expect(delayedNoAuto.provider.request).not.toHaveBeenCalled();
      await wNoAuto.refresh();
      expect(wNoAuto.state.providerId).toBeNull();
      noAutoAuth = true;
      await vi.advanceTimersByTimeAsync(200);
      expect(wNoAuto.state.providerId).toBe("ext-noauto-locked");
      expect(wNoAuto.state.authorized).toBe(true);

      // 4. preferredProviderMissing is true even when 2+ alternatives remain, and clears on selectProvider.
      const storage4 = makeStorage();
      storage4.set(DUSK_SELECTED_PROVIDER_STORAGE_KEY, JSON.stringify({ version: 1, rdns: "com.gone.wallet" }));
      const bus4 = makeBus();
      bus4.announce(makeExt("ext-remaining", { authorized: false }));
      const mobRemaining = makeMobileProvider("mob-remaining");
      const wMissing = createDuskWallet({ waitForProvider: false, providers: [mobRemaining.detail] });
      disposers.push(() => wMissing.destroy());
      await wMissing.ready();
      expect(wMissing.state.availableProviders).toHaveLength(2);
      expect(wMissing.state.providerId).toBeNull();
      expect(wMissing.state.preferredProviderMissing).toBe(true);
      await wMissing.selectProvider("mob-remaining");
      expect(wMissing.state.preferredProviderMissing).toBe(false);

      // 5. Disconnected extension re-selected in chooser + stale dusk_profiles + rejected connect(4001)
      //    stays authorized:false across refreshes until user actually approves reconnection.
      makeStorage();
      const bus5 = makeBus();
      let ext5Auth = true;
      let rejectExt5Connect = true;
      const ext5: DuskProviderDetail = {
        info: { uuid: "ext-reselect-disc", name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet" },
        provider: {
          isDusk: true,
          isConnected: () => true,
          chainId: "dusk:2",
          get isAuthorized() { return ext5Auth; },
          profiles: [{ profileId: "p0", account: ACCOUNT }],
          request: vi.fn(async ({ method }: { method: string }) => {
            if (method === "dusk_profiles") return [{ profileId: "p0", account: ACCOUNT }];
            if (method === "dusk_chainId") return "dusk:2";
            if (method === "dusk_disconnect") { ext5Auth = false; return true; }
            if (method === "dusk_requestProfiles") {
              if (rejectExt5Connect) {
                rejectExt5Connect = false;
                throw Object.assign(new Error("User rejected"), { code: 4001 });
              }
              ext5Auth = true;
              return [{ profileId: "p0", account: ACCOUNT }];
            }
            return null;
          }) as any,
          on() {}, once() {}, removeListener() {}, off() {}, removeAllListeners() {},
        },
      };
      bus5.announce(ext5);
      const wDiscRetry = createDuskWallet({ waitForProvider: false, providers: [makeMobileProvider("mob-disc-retry").detail] });
      disposers.push(() => wDiscRetry.destroy());
      await wDiscRetry.ready();
      expect(wDiscRetry.state.authorized).toBe(true);
      await wDiscRetry.disconnect();
      expect(wDiscRetry.state.authorized).toBe(false);
      await wDiscRetry.selectProvider("ext-reselect-disc");
      expect(wDiscRetry.state.authorized).toBe(false);
      await expect(wDiscRetry.connect()).rejects.toMatchObject({ code: 4001 });
      expect(wDiscRetry.state.authorized).toBe(false);
      expect(wDiscRetry.state.selectedProfile).toBeNull();
      expect(wDiscRetry.state.profiles).toEqual([]);
      await wDiscRetry.refresh();
      expect(wDiscRetry.state.authorized).toBe(false);
      expect(wDiscRetry.state.selectedProfile).toBeNull();
      expect(wDiscRetry.state.profiles).toEqual([]);
      await wDiscRetry.connect();
      expect(wDiscRetry.state.authorized).toBe(true);

      // 5b. Pending dusk_disconnect + concurrent refresh must preserve disconnect suppression and
      //     keep unauthorized state profile-free across rejected connect, provider switches, lock,
      //     in-flight/direct getProfiles, stale profilesChanged events, while still honoring an
      //     explicitly approved newer connect().
      const NEW_ACCOUNT = "dusk1newapprovedaccount";
      for (const mode of [
        "control",
        "reject",
        "switch",
        "switch-back",
        "lock",
        "read",
        "event",
        "direct",
        "approved",
      ] as const) {
        makeStorage();
        const bus5b = makeBus();
        let ext5bAuth = true;
        let finishDisc5b!: () => void;
        let resolveDelayedRead!: (profiles: DuskProfile[]) => void;
        let delayProfilesRead = false;
        const staleProfiles = [{ profileId: "p0", account: ACCOUNT }];
        const ext5bHandlers = new Map<string, Set<(...args: any[]) => void>>();
        const ext5b: DuskProviderDetail = {
          info: { uuid: `ext-conc-${mode}`, name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet" },
          provider: {
            isDusk: true,
            isConnected: () => true,
            chainId: "dusk:2",
            get isAuthorized() { return ext5bAuth; },
            profiles: staleProfiles,
            request: vi.fn(async ({ method }: { method: string }) => {
              if (method === "dusk_profiles") {
                if (delayProfilesRead) {
                  return await new Promise<DuskProfile[]>((resolve) => { resolveDelayedRead = resolve; });
                }
                return staleProfiles;
              }
              if (method === "dusk_chainId") return "dusk:2";
              if (method === "dusk_disconnect") {
                await new Promise<void>((resolve) => { finishDisc5b = resolve; });
                ext5bAuth = false;
                return true;
              }
              if (method === "dusk_requestProfiles") {
                if (mode === "approved") {
                  ext5bAuth = true;
                  return [{ profileId: "p1", account: NEW_ACCOUNT }];
                }
                throw Object.assign(new Error("User rejected"), { code: 4001 });
              }
              return null;
            }) as any,
            on(ev, fn) {
              let set = ext5bHandlers.get(ev);
              if (!set) ext5bHandlers.set(ev, (set = new Set()));
              set.add(fn as any);
            },
            once() {},
            removeListener(ev, fn) { ext5bHandlers.get(ev)?.delete(fn as any); },
            off(ev, fn) { ext5bHandlers.get(ev)?.delete(fn as any); },
            removeAllListeners() { ext5bHandlers.clear(); },
          },
        };
        bus5b.announce(ext5b);
        const otherId = `mob-conc-${mode}`;
        const wConcDisc = createDuskWallet({ waitForProvider: false, providers: [makeMobileProvider(otherId).detail] });
        disposers.push(() => wConcDisc.destroy());
        await wConcDisc.ready();
        expect(wConcDisc.state.authorized).toBe(true);
        expect(wConcDisc.state.selectedProfile?.account).toBe(ACCOUNT);

        const discPending = wConcDisc.disconnect().catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(1);
        // Concurrent refresh while dusk_disconnect is still pending sees ext5bAuth === true.
        await wConcDisc.refresh();
        if (mode === "reject") await expect(wConcDisc.connect()).rejects.toMatchObject({ code: 4001 });
        if (mode === "approved") await wConcDisc.connect();
        if (mode === "switch" || mode === "switch-back") await wConcDisc.selectProvider(otherId);
        if (mode === "switch-back") await wConcDisc.selectProvider(`ext-conc-${mode}`);
        if (mode === "lock") {
          for (const fn of ext5bHandlers.get("profilesChanged") ?? []) fn([]);
        }
        let pendingRead: Promise<DuskProfile[]> | null = null;
        if (mode === "read") {
          delayProfilesRead = true;
          pendingRead = wConcDisc.getProfiles();
          await vi.advanceTimersByTimeAsync(1);
        }
        finishDisc5b();
        const discResult = await discPending;
        if (mode === "switch" || mode === "switch-back") {
          expect(discResult).toBeInstanceOf(Error);
          expect((discResult as Error).name).toBe("DuskWalletProviderChangedError");
        } else {
          expect(discResult).toBe(true);
        }
        if (mode === "read" && pendingRead) {
          delayProfilesRead = false;
          resolveDelayedRead(staleProfiles);
          expect(await pendingRead).toEqual([]);
        }
        if (mode === "direct") expect(await wConcDisc.getProfiles()).toEqual([]);
        if (mode === "event") {
          for (const fn of ext5bHandlers.get("profilesChanged") ?? []) fn(staleProfiles);
        }
        if (mode === "approved") {
          expect(wConcDisc.state.authorized).toBe(true);
          expect(wConcDisc.state.selectedProfile?.account).toBe(NEW_ACCOUNT);
          continue;
        }
        expect(wConcDisc.state.authorized).toBe(false);
        expect(wConcDisc.state.selectedProfile).toBeNull();
        expect(wConcDisc.state.profiles).toEqual([]);

        const seenDuringReselect: Array<{ authorized: boolean; profiles: number; selected: string | null }> = [];
        const stopSeen5b = wConcDisc.subscribe((s) => {
          seenDuringReselect.push({
            authorized: s.authorized,
            profiles: s.profiles.length,
            selected: s.selectedProfile?.account ?? null,
          });
        });
        await wConcDisc.selectProvider(`ext-conc-${mode}`);
        await expect(wConcDisc.connect()).rejects.toMatchObject({ code: 4001 });
        await wConcDisc.refresh();
        stopSeen5b();
        expect(seenDuringReselect.every((s) => !s.authorized && s.profiles === 0 && s.selected === null)).toBe(true);
        expect(wConcDisc.state.authorized).toBe(false);
        expect(wConcDisc.state.selectedProfile).toBeNull();
      }

      // 6. Saved preference extension announced AFTER ready() refreshes & watches delayed auth,
      //    and a second unrelated extension announcing does NOT cancel the selected provider's watcher.
      const storage6 = makeStorage();
      storage6.set(DUSK_SELECTED_PROVIDER_STORAGE_KEY, JSON.stringify({ version: 1, rdns: "network.dusk.wallet" }));
      const bus6 = makeBus();
      const wLateSaved = createDuskWallet({ waitForProvider: false, providers: [makeMobileProvider("mob-late-saved").detail] });
      disposers.push(() => wLateSaved.destroy());
      await wLateSaved.ready();
      expect(wLateSaved.state.providerId).toBeNull();
      expect(wLateSaved.state.preferredProviderMissing).toBe(true);
      let lateSavedAuth = false;
      const lateSavedExt: DuskProviderDetail = {
        info: { uuid: "ext-late-saved", name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet" },
        provider: {
          isDusk: true,
          isConnected: () => true,
          chainId: "dusk:2",
          get isAuthorized() { return lateSavedAuth; },
          profiles: [],
          request: vi.fn(async ({ method }: { method: string }) =>
            method === "dusk_profiles" ? [] : method === "dusk_chainId" ? "dusk:2" : null
          ) as any,
          on() {}, once() {}, removeListener() {}, off() {}, removeAllListeners() {},
        },
      };
      bus6.announce(lateSavedExt);
      await vi.advanceTimersByTimeAsync(1);
      expect(wLateSaved.state.providerId).toBe("ext-late-saved");
      expect(wLateSaved.state.preferredProviderMissing).toBe(false);
      // Announce a second unrelated extension while lateSavedExt's hydration watcher is active.
      bus6.announce(makeExt("ext-other-unrelated", { rdns: "com.other.wallet", authorized: false }));
      lateSavedAuth = true;
      await vi.advanceTimersByTimeAsync(200);
      expect(wLateSaved.state.providerId).toBe("ext-late-saved");
      expect(wLateSaved.state.authorized).toBe(true);

      // 7. Ambiguous saved RDNS (2 providers share same RDNS) keeps providerId:null with preferredProviderMissing:false.
      const storage7 = makeStorage();
      storage7.set(DUSK_SELECTED_PROVIDER_STORAGE_KEY, JSON.stringify({ version: 1, rdns: "network.dusk.wallet" }));
      const bus7 = makeBus();
      bus7.announce(makeExt("ext-dup-1", { rdns: "network.dusk.wallet", authorized: false }));
      bus7.announce(makeExt("ext-dup-2", { rdns: "network.dusk.wallet", authorized: false }));
      const wAmbig = createDuskWallet({ waitForProvider: false });
      disposers.push(() => wAmbig.destroy());
      await wAmbig.ready();
      expect(wAmbig.state.providerId).toBeNull();
      expect(wAmbig.state.preferredProviderMissing).toBe(false);

      // 8. Public getProfiles()/getAccounts() and profilesChanged work with silent DUSK_PROVIDER_STATE
      //    (both autoRefresh:false before/after the push, and after the hydration watcher expires).
      const makeSilentStateExt = (uuid: string, initialAuth = false, initialProfiles: DuskProfile[] = []) => {
        let auth = initialAuth;
        let profiles = initialProfiles;
        const handlers = new Map<string, Set<(...args: any[]) => void>>();
        const detail: DuskProviderDetail = {
          info: { uuid, name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet" },
          provider: {
            isDusk: true,
            isConnected: () => true,
            chainId: "dusk:2",
            get isAuthorized() { return auth; },
            get profiles() { return profiles; },
            request: vi.fn(async ({ method }: { method: string }) => {
              if (method === "dusk_profiles") return profiles;
              if (method === "dusk_chainId") return "dusk:2";
              return null;
            }) as any,
            on(ev, fn) {
              let set = handlers.get(ev);
              if (!set) handlers.set(ev, (set = new Set()));
              set.add(fn as any);
            },
            once() {},
            removeListener(ev, fn) { handlers.get(ev)?.delete(fn as any); },
            off(ev, fn) { handlers.get(ev)?.delete(fn as any); },
            removeAllListeners() { handlers.clear(); },
          },
        };
        return {
          detail,
          setAuth(v: boolean) { auth = v; },
          setProfiles(p: DuskProfile[]) { profiles = p; },
          emitProfiles(p: DuskProfile[]) {
            profiles = p;
            for (const fn of handlers.get("profilesChanged") ?? []) fn(p);
          },
        };
      };

      // 8a. autoRefresh:false, getProfiles() before DUSK_PROVIDER_STATE push
      makeStorage();
      const ext8a = makeSilentStateExt("ext-8a", false, [{ profileId: "p0", account: ACCOUNT }]);
      const w8a = createDuskWallet({ provider: ext8a.detail.provider, providerInfo: ext8a.detail.info, waitForProvider: false, autoRefresh: false });
      disposers.push(() => w8a.destroy());
      await w8a.ready();
      expect(await w8a.getProfiles()).toEqual([{ profileId: "p0", account: ACCOUNT }]);
      expect(w8a.state.authorized).toBe(true);
      expect(w8a.state.selectedAddress).toBe(ACCOUNT);

      // 8b. autoRefresh:false, silent DUSK_PROVIDER_STATE push sets isAuthorized:true before getProfiles()/getAccounts()
      makeStorage();
      const ext8b = makeSilentStateExt("ext-8b", false, [{ profileId: "p0", account: ACCOUNT }]);
      const w8b = createDuskWallet({ provider: ext8b.detail.provider, providerInfo: ext8b.detail.info, waitForProvider: false, autoRefresh: false });
      disposers.push(() => w8b.destroy());
      await w8b.ready();
      ext8b.setAuth(true);
      expect(await w8b.getAccounts()).toEqual([ACCOUNT]);
      expect(w8b.state.authorized).toBe(true);
      expect(await w8b.getProfiles()).toEqual([{ profileId: "p0", account: ACCOUNT }]);

      // 8c. Watcher expires while locked, then silent DUSK_PROVIDER_STATE sets isAuthorized:true and unlock emits profilesChanged
      makeStorage();
      const ext8c = makeSilentStateExt("ext-8c", false, []);
      const w8c = createDuskWallet({ provider: ext8c.detail.provider, providerInfo: ext8c.detail.info, waitForProvider: false });
      disposers.push(() => w8c.destroy());
      await w8c.ready();
      await vi.advanceTimersByTimeAsync(2500);
      expect(w8c.state.authorized).toBe(false);
      // Silent state push + empty profilesChanged notifies authorized:true even when profiles stay []
      const seen8c: boolean[] = [];
      const stop8c = w8c.subscribe((s) => seen8c.push(s.authorized));
      ext8c.setAuth(true);
      ext8c.emitProfiles([]);
      stop8c();
      expect(seen8c.at(-1)).toBe(true);
      // Unlock emits profilesChanged([acct0]) and restores profiles cleanly
      const ext8c2 = makeSilentStateExt("ext-8c2", false, []);
      const w8c2 = createDuskWallet({ provider: ext8c2.detail.provider, providerInfo: ext8c2.detail.info, waitForProvider: false });
      disposers.push(() => w8c2.destroy());
      await w8c2.ready();
      await vi.advanceTimersByTimeAsync(2500);
      ext8c2.setAuth(true);
      ext8c2.emitProfiles([{ profileId: "p0", account: ACCOUNT }]);
      expect(w8c2.state.authorized).toBe(true);
      expect(w8c2.state.selectedAddress).toBe(ACCOUNT);

      // 9. Cross-provider isolation: A's late disconnect resolution must NOT clear newly connected B,
      //    while still keeping A suppressed when reselected.
      makeStorage();
      const bus9 = makeBus();
      let extA9Auth = true;
      let finishDiscA9!: () => void;
      const extA9: DuskProviderDetail = {
        info: { uuid: "ext-cross-a", name: "Wallet A", icon: "", rdns: "com.a.wallet" },
        provider: {
          isDusk: true,
          isConnected: () => true,
          chainId: "dusk:2",
          get isAuthorized() { return extA9Auth; },
          profiles: [{ profileId: "pA", account: ACCOUNT }],
          request: vi.fn(async ({ method }: { method: string }) => {
            if (method === "dusk_profiles") return [{ profileId: "pA", account: ACCOUNT }];
            if (method === "dusk_chainId") return "dusk:2";
            if (method === "dusk_disconnect") {
              await new Promise<void>((resolve) => { finishDiscA9 = resolve; });
              extA9Auth = false;
              return true;
            }
            if (method === "dusk_requestProfiles") throw Object.assign(new Error("Rejected"), { code: 4001 });
            return null;
          }) as any,
          on() {}, once() {}, removeListener() {}, off() {}, removeAllListeners() {},
        },
      };
      const B_ACCOUNT = "dusk1providerbconnectedaccount";
      let extB9Auth = false;
      const extB9: DuskProviderDetail = {
        info: { uuid: "mob-cross-b", name: "Wallet B", icon: "", rdns: "com.b.wallet", transport: "mobile" },
        provider: {
          isDusk: true,
          isConnected: () => true,
          chainId: "dusk:2",
          get isAuthorized() { return extB9Auth; },
          get profiles() { return extB9Auth ? [{ profileId: "pB", account: B_ACCOUNT }] : []; },
          request: vi.fn(async ({ method }: { method: string }) => {
            if (method === "dusk_profiles") return extB9Auth ? [{ profileId: "pB", account: B_ACCOUNT }] : [];
            if (method === "dusk_chainId") return "dusk:2";
            if (method === "dusk_requestProfiles") {
              extB9Auth = true;
              return [{ profileId: "pB", account: B_ACCOUNT }];
            }
            return null;
          }) as any,
          on() {}, once() {}, removeListener() {}, off() {}, removeAllListeners() {},
        },
      };
      bus9.announce(extA9);
      const wCross = createDuskWallet({ waitForProvider: false, providers: [extB9] });
      disposers.push(() => wCross.destroy());
      await wCross.ready();
      expect(wCross.state.providerId).toBe("ext-cross-a");
      expect(wCross.state.authorized).toBe(true);
      const pendingDiscA9 = wCross.disconnect().catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(1);
      await wCross.selectProvider("mob-cross-b");
      await wCross.connect();
      expect(wCross.state.providerId).toBe("mob-cross-b");
      expect(wCross.state.authorized).toBe(true);
      expect(wCross.state.selectedAddress).toBe(B_ACCOUNT);
      finishDiscA9();
      const resA9 = await pendingDiscA9;
      expect(resA9).toBeInstanceOf(Error);
      expect((resA9 as Error).name).toBe("DuskWalletProviderChangedError");
      // B must remain completely untouched.
      expect(wCross.state.providerId).toBe("mob-cross-b");
      expect(wCross.state.authorized).toBe(true);
      expect(wCross.state.selectedAddress).toBe(B_ACCOUNT);
      // Reselecting A must remain suppressed.
      await wCross.selectProvider("ext-cross-a");
      expect(wCross.state.authorized).toBe(false);
      expect(wCross.state.selectedProfile).toBeNull();

      // 10. Failed dusk_disconnect RPC does not falsely mark a delayed-auth extension disconnected.
      makeStorage();
      const bus10 = makeBus();
      const extFailDisc: DuskProviderDetail = {
        info: { uuid: "ext-fail-disc", name: "Dusk Wallet", icon: "", rdns: "network.dusk.wallet" },
        provider: {
          isDusk: true,
          isConnected: () => true,
          chainId: "dusk:2",
          isAuthorized: false,
          profiles: [{ profileId: "p0", account: ACCOUNT }],
          request: vi.fn(async ({ method }: { method: string }) => {
            if (method === "dusk_profiles") return [{ profileId: "p0", account: ACCOUNT }];
            if (method === "dusk_chainId") return "dusk:2";
            if (method === "dusk_disconnect") throw new Error("Offline");
            return null;
          }) as any,
          on() {}, once() {}, removeListener() {}, off() {}, removeAllListeners() {},
        },
      };
      bus10.announce(extFailDisc);
      const wFailDisc = createDuskWallet({ waitForProvider: false, providers: [makeMobileProvider("mob-fail-disc").detail] });
      disposers.push(() => wFailDisc.destroy());
      await wFailDisc.ready();
      expect(wFailDisc.state.authorized).toBe(true);
      await expect(wFailDisc.disconnect()).rejects.toThrow("Offline");
      await wFailDisc.selectProvider("ext-fail-disc");
      expect(wFailDisc.state.authorized).toBe(true);
      expect(wFailDisc.state.selectedAddress).toBe(ACCOUNT);
    } finally {
      vi.useRealTimers();
    }
  });
});
