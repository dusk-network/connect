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
    expect(rpcError(ERROR_CODES.USER_REJECTED, "denied").reason).toBe("user_rejected");
    expect(rpcError(ERROR_CODES.UNAUTHORIZED, "unauth").reason).toBe("unauthorized");
    expect(rpcError(ERROR_CODES.UNSUPPORTED, "nope").reason).toBe("unsupported");
    expect(rpcError(ERROR_CODES.REQUEST_PENDING, "busy").reason).toBe("request_pending");
    expect(rpcError(ERROR_CODES.INVALID_PARAMS, "bad").reason).toBe("invalid_params");
    expect(rpcError(ERROR_CODES.DISCONNECTED, "gone").reason).toBe("disconnected");
    expect(
      rpcError(ERROR_CODES.DISCONNECTED, "uncertain", { reason: "outcome_unknown" }).reason
    ).toBe("outcome_unknown");
    expect(
      rpcError(ERROR_CODES.DISCONNECTED, "changed", { reason: "context_changed" }).reason
    ).toBe("context_changed");
    expect(
      rpcError(ERROR_CODES.DISCONNECTED, "blocked", { reason: "popup_blocked" }).reason
    ).toBe("popup_blocked");
    expect(
      rpcError(ERROR_CODES.DISCONNECTED, "timed out", { reason: "request_timeout" }).reason
    ).toBe("timeout");
    expect(
      rpcError(ERROR_CODES.USER_REJECTED, "cancelled", { reason: "popup_blocked_cancelled" }).reason
    ).toBe("popup_blocked_cancelled");
    expect(
      rpcError(ERROR_CODES.INTERNAL, "connection lost", { sent: "unknown", hash: "aa".repeat(32) }).reason
    ).toBe("outcome_unknown");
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

    // Outcome uncertainty ALWAYS takes precedence over conflicting rejection/unauthorized codes
    // and never leaks misleading "User rejected" wording:
    const HASH = "cc".repeat(32);
    const outerUncertainNestedReject = {
      code: 4900,
      message: "Broadcast status unknown",
      data: { reason: "outcome_unknown", sent: "unknown", hash: HASH },
      cause: new DuskError("user_rejected", "User rejected", { code: 4001 }),
    };
    const normOuter = toDuskError(outerUncertainNestedReject);
    expect(normOuter.reason).toBe("outcome_unknown");
    expect(normOuter.submission).toBe("unknown");
    expect((normOuter.data as { hash?: string })?.hash).toBe(HASH);

    const wrappedUnder4100 = {
      code: 4100,
      message: "Unauthorized",
      data: { detail: "unrelated" },
      cause: { code: -32603, message: "Lost after handoff", data: { sent: "unknown", hash: HASH } },
    };
    const norm4100 = toDuskError(wrappedUnder4100);
    expect(norm4100.reason).toBe("outcome_unknown");
    expect(norm4100.submission).toBe("unknown");
    expect((norm4100.data as { hash?: string })?.hash).toBe(HASH);

    const conflictingSub = new DuskError("unauthorized", "Site not authorized", {
      code: 4100,
      submission: "unknown",
    });
    const normSub = toDuskError(conflictingSub);
    expect(normSub.reason).toBe("outcome_unknown");
    expect(normSub.submission).toBe("unknown");
    expect(normSub.message).not.toMatch(/not authorized/i);

    const rejectWithUnknown = {
      code: 4001,
      message: "User rejected the request",
      data: { sent: "unknown", hash: HASH },
    };
    const normRej = toDuskError(rejectWithUnknown);
    expect(normRej.reason).toBe("outcome_unknown");
    expect(normRej.submission).toBe("unknown");
    expect(normRej.message).not.toMatch(/rejected/i);
    expect((normRej.data as { hash?: string })?.hash).toBe(HASH);

    // Cross-package/structural DuskError with submission:"unknown" preserves uncertainty without instanceof:
    const crossPkg = Object.assign(new Error("Site not authorized"), {
      name: "DuskError",
      reason: "unauthorized",
      code: 4100,
      submission: "unknown",
    });
    const normCross = toDuskError(crossPkg);
    expect(normCross.reason).toBe("outcome_unknown");
    expect(normCross.submission).toBe("unknown");
    expect(normCross.code).toBe(4900);
    expect(normCross.message).not.toMatch(/not authorized/i);

    // Outer 4100 with unrelated data.hash NEVER shadows the uncertainty-bearing hop's transaction hash:
    for (const outerHash of ["not-a-tx-hash", "ee".repeat(32)]) {
      const shadowed = {
        code: 4100,
        message: "Unauthorized",
        data: { hash: outerHash },
        cause: { code: -32603, message: "Lost after handoff", data: { sent: "unknown", hash: HASH } },
      };
      const normShadow = toDuskError(shadowed);
      expect(normShadow.reason).toBe("outcome_unknown");
      expect(normShadow.submission).toBe("unknown");
      expect((normShadow.data as { hash?: string })?.hash).toBe(HASH);

      // Even when the inner uncertain hop has NO hash, an unrelated outer 4100 data.hash is NEVER adopted:
      const noInnerHash = {
        code: 4100,
        message: "Unauthorized",
        data: { hash: outerHash },
        cause: { code: -32603, message: "Lost after handoff", data: { sent: "unknown" } },
      };
      const normNoHash = toDuskError(noInnerHash);
      expect(normNoHash.reason).toBe("outcome_unknown");
      expect((normNoHash.data as { hash?: string })?.hash).toBeUndefined();
    }

    // rpcError and plain objects with conflicting 4001/4100 or missing code NEVER leak rejection wording:
    for (const raw of [
      rpcError(4001, "User rejected the request", { sent: "unknown", hash: HASH }),
      rpcError(4100, "Not authorized", { sent: "unknown", hash: HASH }),
      { code: 4001, message: "User rejected", data: { reason: "outcome_unknown", sent: "unknown", hash: HASH } },
      { message: "User rejected", data: { sent: "unknown", hash: HASH } },
    ]) {
      const norm = toDuskError(raw);
      expect(norm.reason).toBe("outcome_unknown");
      expect(norm.submission).toBe("unknown");
      expect(norm.code).toBe(4900);
      expect(norm.message).not.toMatch(/rejected|not authorized/i);
      expect((norm.data as { hash?: string })?.hash).toBe(HASH);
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
