import { describe, expect, it } from "vitest";

import {
  POPUP_LIMITS,
  POPUP_MAX_ENVELOPE_BYTES,
  POPUP_PROTOCOL_ID,
  POPUP_PROTOCOL_VERSION,
  encodePopupEnvelope,
  isAllowedPopupOrigin,
  parsePopupEnvelope,
  randomHex16,
  resolveWalletConnectUrl,
  toPlainJson,
} from "./protocol.js";

const BOOT = randomHex16();
const SID = randomHex16();
const NONCE = randomHex16();
const BASE = { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION } as const;

describe("popup origin and URL policy", () => {
  it("matches wallet canonical DAPP_LIMITS and enforces HTTPS / loopback origin rules", () => {
    expect(POPUP_LIMITS).toEqual({ maxFnArgsBytes: 64 * 1024, maxFnNameChars: 64, maxMemoBytes: 512 });

    expect(isAllowedPopupOrigin("https://wallet.dusk.network", { selfOrigin: "https://bridge.dusk.network" })).toBe(true);
    expect(isAllowedPopupOrigin("https://bridge.dusk.network", { selfOrigin: "https://bridge.dusk.network" })).toBe(false);

    for (const bad of [
      "null",
      "",
      "http://wallet.dusk.network",
      "https://wallet.dusk.network/",
      "https://wallet.dusk.network/connect.html",
      "https://user:pass@wallet.dusk.network",
      "data:text/html,hi",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "blob:https://wallet.dusk.network/123",
    ]) {
      expect(isAllowedPopupOrigin(bad, { allowLocalHttp: true }), bad).toBe(false);
    }

    for (const local of ["http://localhost:4102", "http://127.0.0.1:4102", "http://[::1]:4102"]) {
      expect(isAllowedPopupOrigin(local), local).toBe(false);
      expect(isAllowedPopupOrigin(local, { allowLocalHttp: true }), local).toBe(true);
    }
  });

  it("validates connectUrl and rejects blob:, root /, queries, hashes, credentials, and disallowed origins", () => {
    expect(resolveWalletConnectUrl("https://wallet.dusk.network/connect.html")).toEqual({
      connectUrl: "https://wallet.dusk.network/connect.html",
      walletOrigin: "https://wallet.dusk.network",
    });

    for (const bad of [
      "",
      "not-a-url",
      "https://wallet.dusk.network",
      "https://wallet.dusk.network/",
      "blob:https://wallet.dusk.network/12345678-1234-1234-1234-1234567890ab",
      "https://wallet.dusk.network/connect.html?origin=evil",
      "https://wallet.dusk.network/connect.html#boot=123",
      "https://user:pass@wallet.dusk.network/connect.html",
      "http://127.0.0.1:4102/connect.html",
      "http://wallet.dusk.network/connect.html",
    ]) {
      expect(() => resolveWalletConnectUrl(bad), bad).toThrow(TypeError);
    }

    expect(resolveWalletConnectUrl("http://127.0.0.1:4102/connect.html", { allowLocalHttp: true }).walletOrigin).toBe(
      "http://127.0.0.1:4102"
    );
  });
});

describe("popup envelope codec", () => {
  it("round-trips all valid envelope types with null prototypes and converts via toPlainJson", () => {
    const valid = [
      { ...BASE, type: "READY" as const, boot: BOOT },
      { ...BASE, type: "REQ" as const, boot: BOOT, sessionId: SID, requestId: "req-1", method: "dusk_requestProfiles", expected: { chainId: "dusk:1" } },
      { ...BASE, type: "PING" as const, boot: BOOT, sessionId: SID, requestId: "r1", nonce: NONCE },
      { ...BASE, type: "PONG" as const, boot: BOOT, sessionId: SID, requestId: "r1", nonce: NONCE },
      { ...BASE, type: "RES" as const, boot: BOOT, sessionId: SID, requestId: "r1", ok: true as const, result: null },
      { ...BASE, type: "RES" as const, boot: BOOT, sessionId: SID, requestId: "r1", ok: false as const, error: { code: 4001, message: "Rejected" } },
      { ...BASE, type: "CLOSE" as const, boot: BOOT, sessionId: SID, reason: "dapp_closed" },
    ];

    for (const env of valid) {
      const parsed = parsePopupEnvelope(encodePopupEnvelope(env));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) continue;
      expect(Object.getPrototypeOf(parsed.msg)).toBeNull();
      const plain = toPlainJson(parsed.msg) as Record<string, unknown>;
      expect(Object.getPrototypeOf(plain)).toBe(Object.prototype);
      expect(String(plain)).toBe("[object Object]");
    }
  });

  it("rejects non-strings, forbidden prototype keys, inherited discriminators, and oversized UTF-8 payloads", () => {
    for (const nonStr of [{ ...BASE, type: "READY", boot: BOOT }, new Uint8Array([1, 2]), null]) {
      expect(parsePopupEnvelope(nonStr).ok).toBe(false);
    }

    for (const key of ["__proto__", "constructor", "prototype"]) {
      const raw = `{"protocol":"${POPUP_PROTOCOL_ID}","v":1,"type":"REQ","boot":"${BOOT}","sessionId":"${SID}","requestId":"r1","method":"dusk_signAuth","params":{"${key}":{"polluted":true}}}`;
      const res = parsePopupEnvelope(raw);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toMatch(/Forbidden key/);
    }

    for (const badType of ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__"]) {
      expect(parsePopupEnvelope(JSON.stringify({ ...BASE, type: badType, boot: BOOT })).ok).toBe(false);
    }

    const euro = `{"protocol":"${POPUP_PROTOCOL_ID}","v":1,"type":"REQ","boot":"${BOOT}","sessionId":"${SID}","requestId":"r1","method":"dusk_signAuth","params":{"statement":"${"€".repeat(100_000)}"}}`;
    expect(euro.length).toBeLessThan(POPUP_MAX_ENVELOPE_BYTES);
    const sizeRes = parsePopupEnvelope(euro);
    expect(sizeRes.ok).toBe(false);
    if (!sizeRes.ok) expect(sizeRes.reason).toMatch(/UTF-8 byte length/);
  });

  it("rejects disallowed methods, undocumented fields, malformed RES, depth/array bombs, and prose CLOSE.reason", () => {
    const req = (extra: Record<string, unknown>) =>
      JSON.stringify({ ...BASE, type: "REQ", boot: BOOT, sessionId: SID, requestId: "r1", method: "dusk_signAuth", ...extra });

    for (const badMethod of ["DUSK_UI_RECOVERY_PHRASE", "DUSK_PENDING_DECISION", "dusk_getPublicBalance", "eth_accounts"]) {
      expect(parsePopupEnvelope(req({ method: badMethod })).ok, badMethod).toBe(false);
    }

    let deep = "1";
    for (let i = 0; i < 20; i++) deep = `{"a":${deep}}`;

    const badEnvelopes = [
      req({ keepOpen: true }),
      `{"protocol":"${POPUP_PROTOCOL_ID}","v":1,"type":"REQ","boot":"${BOOT}","sessionId":"${SID}","requestId":"r1","method":"dusk_signAuth","params":${deep}}`,
      `{"protocol":"${POPUP_PROTOCOL_ID}","v":1,"type":"REQ","boot":"${BOOT}","sessionId":"${SID}","requestId":"r1","method":"dusk_signAuth","params":[${new Array(1025).fill("0").join(",")}]}`,
      JSON.stringify({ ...BASE, type: "READY", boot: BOOT, extra: 1 }),
      JSON.stringify({ ...BASE, type: "RES", boot: BOOT, sessionId: SID, requestId: "r1", ok: true }),
      JSON.stringify({ ...BASE, type: "RES", boot: BOOT, sessionId: SID, requestId: "r1", ok: true, result: "x", error: { code: 4001, message: "no" } }),
      JSON.stringify({ ...BASE, type: "CLOSE", boot: BOOT, sessionId: SID, reason: "SECURITY ALERT: enter seed" }),
    ];

    for (const raw of badEnvelopes) {
      expect(parsePopupEnvelope(raw).ok, raw.slice(0, 80)).toBe(false);
    }
  });
});
