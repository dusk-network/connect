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

describe("popup origin and URL policy", () => {
  it("matches wallet canonical DAPP_LIMITS", () => {
    expect(POPUP_LIMITS).toEqual({
      maxFnArgsBytes: 64 * 1024,
      maxFnNameChars: 64,
      maxMemoBytes: 512,
    });
  });

  it("accepts exact HTTPS origins and rejects selfOrigin", () => {
    expect(isAllowedPopupOrigin("https://wallet.dusk.network", { selfOrigin: "https://bridge.dusk.network" })).toBe(
      true
    );
    expect(isAllowedPopupOrigin("https://bridge.dusk.network", { selfOrigin: "https://bridge.dusk.network" })).toBe(
      false
    );
  });

  it("rejects opaque, non-local http, paths, queries, userinfo, and non-web schemes", () => {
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
      expect(isAllowedPopupOrigin(bad, { allowLocalHttp: true }), `expected reject for ${bad}`).toBe(false);
    }
  });

  it("rejects loopback HTTP by default and allows it only with explicit dev opt-in", () => {
    expect(isAllowedPopupOrigin("http://localhost:4102")).toBe(false);
    expect(isAllowedPopupOrigin("http://127.0.0.1:4102")).toBe(false);
    expect(isAllowedPopupOrigin("http://[::1]:4102")).toBe(false);
    expect(isAllowedPopupOrigin("http://localhost:4102", { allowLocalHttp: true })).toBe(true);
    expect(isAllowedPopupOrigin("http://127.0.0.1:4102", { allowLocalHttp: true })).toBe(true);
    expect(isAllowedPopupOrigin("http://[::1]:4102", { allowLocalHttp: true })).toBe(true);
  });

  it("resolves clean connectUrl and rejects blob:, root /, queries, hashes, credentials, or disallowed origins", () => {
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
      expect(() => resolveWalletConnectUrl(bad), `expected reject for ${bad}`).toThrow(TypeError);
    }

    expect(
      resolveWalletConnectUrl("http://127.0.0.1:4102/connect.html", { allowLocalHttp: true }).walletOrigin
    ).toBe("http://127.0.0.1:4102");
  });
});

describe("popup envelope codec", () => {
  it("encodes and parses valid envelopes with null prototypes and converts cleanly with toPlainJson", () => {
    const raw = encodePopupEnvelope({
      protocol: POPUP_PROTOCOL_ID,
      v: POPUP_PROTOCOL_VERSION,
      type: "REQ",
      boot: BOOT,
      sessionId: SID,
      requestId: "req-1",
      method: "dusk_requestProfiles",
      expected: { chainId: "dusk:1" },
    });
    const parsed = parsePopupEnvelope(raw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(Object.getPrototypeOf(parsed.msg)).toBeNull();
    expect(parsed.msg.type).toBe("REQ");

    const plain = toPlainJson(parsed.msg) as Record<string, unknown>;
    expect(Object.getPrototypeOf(plain)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(plain, "method")).toBe(true);
    expect(String(plain)).toBe("[object Object]");
  });

  it("validates READY, PING, PONG, RES, and CLOSE envelopes", () => {
    for (const env of [
      { protocol: POPUP_PROTOCOL_ID, v: POPUP_PROTOCOL_VERSION, type: "READY" as const, boot: BOOT },
      {
        protocol: POPUP_PROTOCOL_ID,
        v: POPUP_PROTOCOL_VERSION,
        type: "PING" as const,
        boot: BOOT,
        sessionId: SID,
        requestId: "r1",
        nonce: NONCE,
      },
      {
        protocol: POPUP_PROTOCOL_ID,
        v: POPUP_PROTOCOL_VERSION,
        type: "PONG" as const,
        boot: BOOT,
        sessionId: SID,
        requestId: "r1",
        nonce: NONCE,
      },
      {
        protocol: POPUP_PROTOCOL_ID,
        v: POPUP_PROTOCOL_VERSION,
        type: "RES" as const,
        boot: BOOT,
        sessionId: SID,
        requestId: "r1",
        ok: true as const,
        result: null,
      },
      {
        protocol: POPUP_PROTOCOL_ID,
        v: POPUP_PROTOCOL_VERSION,
        type: "RES" as const,
        boot: BOOT,
        sessionId: SID,
        requestId: "r1",
        ok: false as const,
        error: { code: 4001, message: "User rejected" },
      },
      {
        protocol: POPUP_PROTOCOL_ID,
        v: POPUP_PROTOCOL_VERSION,
        type: "CLOSE" as const,
        boot: BOOT,
        sessionId: SID,
        reason: "dapp_closed",
      },
    ]) {
      const parsed = parsePopupEnvelope(encodePopupEnvelope(env));
      expect(parsed.ok).toBe(true);
    }
  });

  it("rejects disallowed/internal REQ methods, wire keepOpen, and ok:true RES without result", () => {
    for (const badMethod of ["DUSK_UI_RECOVERY_PHRASE", "DUSK_PENDING_DECISION", "dusk_getPublicBalance", "eth_accounts"]) {
      const raw = JSON.stringify({
        protocol: POPUP_PROTOCOL_ID,
        v: 1,
        type: "REQ",
        boot: BOOT,
        sessionId: SID,
        requestId: "r1",
        method: badMethod,
      });
      expect(parsePopupEnvelope(raw).ok, `expected reject for ${badMethod}`).toBe(false);
    }

    // Wire REQ must not include undocumented keepOpen field
    expect(
      parsePopupEnvelope(
        JSON.stringify({
          protocol: POPUP_PROTOCOL_ID,
          v: 1,
          type: "REQ",
          boot: BOOT,
          sessionId: SID,
          requestId: "r1",
          method: "dusk_requestProfiles",
          keepOpen: true,
        })
      ).ok
    ).toBe(false);

    // Success RES without explicit result field must be rejected
    expect(
      parsePopupEnvelope(
        JSON.stringify({
          protocol: POPUP_PROTOCOL_ID,
          v: 1,
          type: "RES",
          boot: BOOT,
          sessionId: SID,
          requestId: "r1",
          ok: true,
        })
      ).ok
    ).toBe(false);
  });

  it("rejects non-string structured-clone payloads", () => {
    expect(parsePopupEnvelope({ protocol: POPUP_PROTOCOL_ID, v: 1, type: "READY", boot: BOOT }).ok).toBe(false);
    expect(parsePopupEnvelope(new Uint8Array([1, 2, 3])).ok).toBe(false);
    expect(parsePopupEnvelope(null).ok).toBe(false);
  });

  it("rejects prototype pollution keys at any nesting depth", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const raw = `{"protocol":"${POPUP_PROTOCOL_ID}","v":1,"type":"REQ","boot":"${BOOT}","sessionId":"${SID}","requestId":"r1","method":"dusk_signAuth","params":{"${key}":{"polluted":true}}}`;
      const res = parsePopupEnvelope(raw);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toMatch(/Forbidden key/);
    }
  });

  it("handles inherited Object.prototype discriminators without throwing", () => {
    for (const badType of ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__"]) {
      const raw = JSON.stringify({ protocol: POPUP_PROTOCOL_ID, v: 1, type: badType, boot: BOOT });
      expect(parsePopupEnvelope(raw).ok).toBe(false);
    }
  });

  it("enforces the 256 KiB cap on UTF-8 bytes even when UTF-16 char count is smaller", () => {
    const euroPayload = `{"protocol":"${POPUP_PROTOCOL_ID}","v":1,"type":"REQ","boot":"${BOOT}","sessionId":"${SID}","requestId":"r1","method":"dusk_signAuth","params":{"statement":"${"€".repeat(100_000)}"}}`;
    expect(euroPayload.length).toBeLessThan(POPUP_MAX_ENVELOPE_BYTES);
    const res = parsePopupEnvelope(euroPayload);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toMatch(/UTF-8 byte length/);
  });

  it("rejects excessive depth, oversized arrays/objects, unexpected fields, mixed RES, and prose CLOSE.reason", () => {
    let deep = "1";
    for (let i = 0; i < 20; i++) deep = `{"a":${deep}}`;
    expect(
      parsePopupEnvelope(
        `{"protocol":"${POPUP_PROTOCOL_ID}","v":1,"type":"REQ","boot":"${BOOT}","sessionId":"${SID}","requestId":"r1","method":"dusk_signAuth","params":${deep}}`
      ).ok
    ).toBe(false);

    const bigArr = `[${new Array(1025).fill("0").join(",")}]`;
    expect(
      parsePopupEnvelope(
        `{"protocol":"${POPUP_PROTOCOL_ID}","v":1,"type":"REQ","boot":"${BOOT}","sessionId":"${SID}","requestId":"r1","method":"dusk_signAuth","params":${bigArr}}`
      ).ok
    ).toBe(false);

    expect(
      parsePopupEnvelope(
        JSON.stringify({ protocol: POPUP_PROTOCOL_ID, v: 1, type: "READY", boot: BOOT, extra: 1 })
      ).ok
    ).toBe(false);

    expect(
      parsePopupEnvelope(
        JSON.stringify({
          protocol: POPUP_PROTOCOL_ID,
          v: 1,
          type: "RES",
          boot: BOOT,
          sessionId: SID,
          requestId: "r1",
          ok: true,
          result: "x",
          error: { code: 4001, message: "nope" },
        })
      ).ok
    ).toBe(false);

    expect(
      parsePopupEnvelope(
        JSON.stringify({
          protocol: POPUP_PROTOCOL_ID,
          v: 1,
          type: "CLOSE",
          boot: BOOT,
          sessionId: SID,
          reason: "SECURITY ALERT: enter your seed phrase",
        })
      ).ok
    ).toBe(false);
  });
});
