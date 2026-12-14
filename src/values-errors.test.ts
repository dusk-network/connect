import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { DuskError, ERROR_CODES, isDuskError, rpcError, toDuskError } from "./errors.js";
import {
  LUX_DECIMALS,
  LUX_SCALE,
  accountToHex,
  bytesToHex,
  formatLuxShort,
  formatLuxToDusk,
  hexToAccount,
  hexToBytes,
  isHexString,
  normalizeChainId,
  normalizeContractId,
  normalizeDuskName,
  normalizeExpectedContext,
  normalizeNetwork,
  normalizeNodeUrl,
  normalizeProfiles,
  normalizeTransactionParams,
  normalizeTxHash,
  parseDuskToLux,
  toBytes,
} from "./values.js";
import { SAMPLE_ACCOUNT_HEX } from "./test/fixture.js";

describe("errors", () => {
  it("classifies wire error codes and data.reason into a single semantic DuskError", () => {
    for (const [code, reason] of [
      [ERROR_CODES.USER_REJECTED, "user_rejected"],
      [ERROR_CODES.UNAUTHORIZED, "unauthorized"],
      [ERROR_CODES.UNSUPPORTED, "unsupported"],
      [ERROR_CODES.METHOD_NOT_FOUND, "unsupported"],
      [ERROR_CODES.REQUEST_PENDING, "request_pending"],
      [ERROR_CODES.INVALID_PARAMS, "invalid_params"],
      [ERROR_CODES.DISCONNECTED, "disconnected"],
      [ERROR_CODES.CHAIN_DISCONNECTED, "disconnected"],
    ] as const) {
      expect(rpcError(code, "failed").reason).toBe(reason);
    }
    for (const reason of ["outcome_unknown", "context_changed", "popup_blocked", "popup_blocked_cancelled", "request_timeout"]) {
      const code = reason === "popup_blocked_cancelled" ? 4001 : 4900;
      expect(rpcError(code, "failed", { reason }).reason).toBe(reason === "request_timeout" ? "timeout" : reason);
    }
    expect(rpcError(-32603, "lost", { sent: "unknown", hash: "aa".repeat(32) }).reason).toBe("outcome_unknown");
  });

  it("isDuskError is a strict guard while toDuskError unwraps cause chains up to 4 hops and guards cycles", () => {
    const root = new DuskError("outcome_unknown", "Uncertain", { code: 4900 });
    const w1 = new Error("wrap1", { cause: root });
    const w2 = new Error("wrap2", { cause: w1 });
    const w3 = new Error("wrap3", { cause: w2 });
    const w4 = new Error("wrap4", { cause: w3 });
    const w5 = new Error("wrap5", { cause: w4 });

    expect(isDuskError(root, "outcome_unknown")).toBe(true);
    expect(isDuskError(root, "timeout")).toBe(false);
    // Strict guard never lies about non-DuskError wrappers:
    expect(isDuskError(w1)).toBe(false);
    expect(isDuskError(w4, "outcome_unknown")).toBe(false);

    // toDuskError unwraps nested DuskError up to 4 hops and stops beyond 4 hops:
    expect(toDuskError(w4)).toBe(root);
    expect(toDuskError(w5)).not.toBe(root);
    expect(toDuskError(w5).reason).toBe("internal");

    // toDuskError inherits inner wire code/data when outer wrapper has none:
    const wireWrapped = new Error("transport", {
      cause: { code: -32603, data: { sent: "unknown", hash: "bb".repeat(32) } },
    });
    const norm = toDuskError(wireWrapped);
    expect(norm.reason).toBe("outcome_unknown");
    expect((norm.data as { hash?: string })?.hash).toBe("bb".repeat(32));

    const cyclic: Record<string, unknown> = {};
    cyclic.cause = cyclic;
    expect(isDuskError(cyclic)).toBe(false);
    expect(toDuskError(cyclic).reason).toBe("internal");
  });

  it("prioritizes uncertain hops over misleading wrapper messages and unrelated hashes", () => {
    const hash = "cc".repeat(32);
    const data = { sent: "unknown", hash };
    const cause = { code: -32603, message: "Lost after handoff", data };
    const denied = { code: 4100, message: "Unauthorized" };
    const rejected = new DuskError("user_rejected", "User rejected", { code: 4001 });
    const check = (raw: unknown, expectedHash?: string) => {
      const error = toDuskError(raw);
      expect(error.reason).toBe("outcome_unknown");
      expect(error.submission).toBe("unknown");
      expect(error.code).toBe(4900);
      expect(error.message).not.toMatch(/rejected|not authorized|unauthorized/i);
      expect((error.data as { hash?: string })?.hash).toBe(expectedHash);
    };
    for (const raw of [
      { code: 4900, message: "Broadcast status unknown", data: { ...data, reason: "outcome_unknown" }, cause: rejected },
      { ...denied, data: { detail: "unrelated" }, cause },
      { code: 4001, message: "User rejected", data },
      rpcError(4001, "User rejected", data),
      rpcError(4100, "Not authorized", data),
      { code: 4001, message: "User rejected", data: { ...data, reason: "outcome_unknown" } },
      { message: "User rejected", data },
    ]) check(raw, hash);

    check(new DuskError("unauthorized", "Site not authorized", { code: 4100, submission: "unknown" }));
    check(Object.assign(new Error("Site not authorized"), {
      name: "DuskError", reason: "unauthorized", code: 4100, submission: "unknown",
    }));
    for (const outerHash of ["not-a-tx-hash", "ee".repeat(32)]) {
      const outer = { ...denied, data: { hash: outerHash } };
      check({ ...outer, cause }, hash);
      check({ ...outer, cause: { ...cause, data: { sent: "unknown" } } });
    }
  });

  it("toDuskError normalizes plain objects and preserves cause", () => {
    const raw = { code: 4900, message: "Context shifted", data: { reason: "context_changed" } };
    const normalized = toDuskError(raw);
    expect(normalized).toBeInstanceOf(DuskError);
    expect(normalized.reason).toBe("context_changed");
    expect(normalized.code).toBe(4900);
    expect(normalized.cause).toBe(raw);
    expect(toDuskError(normalized)).toBe(normalized);
  });

  it("toDuskError handles null-prototype objects and ignores inherited Object.prototype reason keys", () => {
    const bare = Object.create(null);
    const normBare = toDuskError(bare);
    expect(normBare).toBeInstanceOf(DuskError);
    expect(normBare.reason).toBe("internal");
    expect(normBare.message).toBe("Unknown Dusk wallet error");

    const protoPoison = { code: 4900, message: "Odd reason", data: { reason: "constructor" } };
    const normProto = toDuskError(protoPoison);
    expect(normProto.reason).toBe("disconnected");
    expect(typeof normProto.reason).toBe("string");

    // Lazy string coercion: custom toString() is NOT invoked when a valid message already exists.
    let toStringCalls = 0;
    const withMsg = {
      message: "Keep this message",
      toString() {
        toStringCalls += 1;
        return "mutated";
      },
    };
    const normWithMsg = toDuskError(withMsg);
    expect(normWithMsg.message).toBe("Keep this message");
    expect(toStringCalls).toBe(0);
  });
});

describe("values & codecs", () => {
  it("normalizes uppercase, lowercase, 0x-prefixed, bare, and binary contract IDs (Bug #2 fix)", () => {
    const upper = "AB".repeat(32);
    const expected = `0x${"ab".repeat(32)}`;
    expect(normalizeContractId(upper)).toBe(expected);
    expect(normalizeContractId(`0X${upper}`)).toBe(expected);
    expect(normalizeContractId(new Uint8Array(32).fill(0xab))).toBe(expected);
    expect(normalizeContractId(new Array(32).fill(0xab))).toBe(expected);
    expect(() => normalizeContractId("0x1234")).toThrow(TypeError);
    expect(() => normalizeContractId(new Uint8Array(31))).toThrow(TypeError);
  });

  it("enforces strict 0..255 integer byte arrays and hex codecs", () => {
    expect(isHexString("deadBEEF")).toBe(true);
    expect(isHexString("abc")).toBe(false);
    expect(bytesToHex(hexToBytes("0x01ff"))).toBe("01ff");
    expect(bytesToHex(toBytes([0, 255]))).toBe("00ff");
    expect(bytesToHex(vm.runInNewContext("new Uint8Array([1, 255]).buffer"))).toBe("01ff");
    expect(bytesToHex(vm.runInNewContext("new Uint8Array([1, 255])"))).toBe("01ff");
    expect([...toBytes(vm.runInNewContext("new Uint8Array([1, 255]).buffer"))]).toEqual([1, 255]);
    expect([...toBytes(vm.runInNewContext("new Uint8Array([1, 255])"))]).toEqual([1, 255]);
    for (const bad of ["0x01ff", "01ff", 5, { length: 2, 0: 300 }, new Set([256]), { [Symbol.toStringTag]: "ArrayBuffer", length: 32 }]) {
      expect(() => bytesToHex(bad as never)).toThrow();
    }
    expect(() => toBytes({ [Symbol.toStringTag]: "ArrayBuffer", length: 32 })).toThrow();
    expect(() => bytesToHex([256])).toThrow(RangeError);
    expect(() => bytesToHex([-1])).toThrow(RangeError);
    expect(() => bytesToHex([1.5])).toThrow(RangeError);
    expect(() => toBytes("not-hex")).toThrow();
  });

  it("round-trips 96-byte Moonlight Base58 accounts", () => {
    const acct = hexToAccount(SAMPLE_ACCOUNT_HEX);
    expect(accountToHex(acct)).toBe(SAMPLE_ACCOUNT_HEX);
    const zeroHex = `0x${"00".repeat(96)}`;
    expect(accountToHex(hexToAccount(zeroHex))).toBe(zeroHex);
    expect(() => accountToHex("0OIl-invalid")).toThrow();
    expect(() => hexToAccount("0x1234")).toThrow();
  });

  it("parses and formats Lux/DUSK with exact u64 bounds", () => {
    expect(LUX_DECIMALS).toBe(9);
    expect(LUX_SCALE).toBe(1_000_000_000n);
    expect(parseDuskToLux("1.25")).toBe("1250000000");
    expect(parseDuskToLux("0.000000001")).toBe("1");
    expect(() => parseDuskToLux("0.0000000001")).toThrow();
    expect(() => parseDuskToLux("-1")).toThrow();
    expect(() => parseDuskToLux("99999999999999999999")).toThrow(RangeError);
    expect(formatLuxToDusk("1250000000")).toBe("1.25");
    expect(formatLuxShort("1", 4)).toBe("0.000000001");
    expect(formatLuxShort("1234567890", 3)).toBe("1.234");
  });

  it("sanitizes nodeUrl, chainId, .dusk names, profiles, txHash, and expected context", () => {
    expect(normalizeNodeUrl("https://testnet.nodes.dusk.network/")).toBe(
      "https://testnet.nodes.dusk.network"
    );
    expect(normalizeNodeUrl("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080");
    expect(normalizeNodeUrl("http://example.com")).toBeNull();
    expect(normalizeNodeUrl("https://user:pass@nodes.dusk.network")).toBeNull();
    expect(normalizeNodeUrl("https://nodes.dusk.network?x=1")).toBeNull();

    expect(normalizeChainId("DUSK:2")).toBe("dusk:2");
    expect(normalizeChainId("eip155:1")).toBeNull();
    expect(normalizeTxHash(`0x${"AA".repeat(32)}`)).toBe("aa".repeat(32));
    expect(() => normalizeTxHash("short")).toThrow(TypeError);

    expect(normalizeDuskName("alice.dusk")).toBe("alice.dusk");
    expect(normalizeDuskName("a.b.c.d.dusk")).toBe("a.b.c.d.dusk");
    expect(normalizeDuskName("Alice.dusk")).toBeNull();
    expect(normalizeDuskName("-bad.dusk")).toBeNull();
    expect(normalizeDuskName("a.b.c.d.e.dusk")).toBeNull();

    const profiles = normalizeProfiles([
      { profileId: "p0", account: "acct0", name: "Alice.dusk", shieldedAddress: "sh0" },
      { profileId: "p1", account: "acct1", name: "bob.dusk" },
    ]);
    expect(profiles[0]?.name).toBeUndefined();
    expect(profiles[1]?.name).toBe("bob.dusk");
    expect(normalizeNetwork({ chainId: "dusk:2", nodeUrl: "http://evil.com" })).toEqual({
      chainId: "dusk:2",
    });

    expect(normalizeExpectedContext({ chainId: "DUSK:2", account: " acct0 " })).toEqual({
      chainId: "dusk:2",
      account: "acct0",
    });
    expect(() => normalizeExpectedContext({ chainId: "bad" })).toThrow(DuskError);
    for (const falsyBad of [null, false, 0, ""] as unknown[]) {
      expect(() => normalizeExpectedContext(falsyBad as never)).toThrow(DuskError);
    }
    expect(normalizeExpectedContext(undefined)).toBeUndefined();
  });

  it("normalizes transaction params once and strips expected before wire dispatch", () => {
    const wire = normalizeTransactionParams({
      kind: "contract_call",
      privacy: "public",
      contractId: "AB".repeat(32),
      fnName: "transfer",
      fnArgs: new Uint8Array([1, 2, 3]),
      amount: 10n,
      expected: { chainId: "dusk:2", account: "acct0" },
    });
    expect(wire).toEqual({
      kind: "contract_call",
      privacy: "public",
      contractId: `0x${"ab".repeat(32)}`,
      fnName: "transfer",
      fnArgs: "0x010203",
      amount: "10",
    });
    expect("expected" in wire).toBe(false);

    expect(() =>
      normalizeTransactionParams({
        kind: "transfer",
        privacy: "unknown" as never,
        to: "addr",
        amount: "1",
      })
    ).toThrow(DuskError);

    expect(() =>
      normalizeTransactionParams({
        kind: "contract_call",
        privacy: "public",
        contractId: "AB".repeat(32),
        fnName: "transfer",
        memo: "not-allowed",
      } as never)
    ).toThrow(DuskError);
  });
});
