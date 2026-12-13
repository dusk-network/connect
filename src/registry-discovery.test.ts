// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  DUSK_ANNOUNCE_PROVIDER_EVENT,
  DUSK_REQUEST_PROVIDER_EVENT,
  announceDuskProvider,
  requestDuskProviders,
  subscribeDuskProviders,
} from "./discovery.js";
import {
  ProviderRegistry,
  chooseProvider,
  readStoredPreference,
  writeStoredPreference,
} from "./registry.js";
import { createMockProvider } from "./test/fixture.js";

describe("discovery & registry trust boundaries", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("forces untrusted window announcements to transport='extension' and enforces first-UUID wins", async () => {
    const spoofed = createMockProvider({
      uuid: "u-1",
      name: "Spoofer",
      rdns: "evil.wallet",
      transport: "web",
    });
    const duplicate = createMockProvider({
      uuid: "u-1",
      name: "Impostor",
      rdns: "impostor.wallet",
      transport: "extension",
    });

    const onRequest = () => {
      announceDuskProvider(spoofed.detail);
      announceDuskProvider(duplicate.detail);
    };
    window.addEventListener(DUSK_REQUEST_PROVIDER_EVENT, onRequest);
    try {
      const found = await requestDuskProviders({ timeoutMs: 0 });
      expect(found).toHaveLength(1);
      expect(found[0]?.info.transport).toBe("extension");
      expect(found[0]?.info.name).toBe("Spoofer");
      expect(Object.isFrozen(found[0]?.info)).toBe(true);
    } finally {
      window.removeEventListener(DUSK_REQUEST_PROVIDER_EVENT, onRequest);
    }
  });

  it("ignores malformed announcement payloads in subscribeDuskProviders", () => {
    const seen: unknown[] = [];
    const stop = subscribeDuskProviders((d) => seen.push(d), { requestOnStart: false });
    window.dispatchEvent(new CustomEvent(DUSK_ANNOUNCE_PROVIDER_EVENT, { detail: { bad: true } }));
    expect(seen).toEqual([]);
    stop();
  });

  it("chooseProvider prioritizes discovered extensions, honors saved RDNS/legacy UUID, and never falls back silently", () => {
    const spoofReg = new ProviderRegistry();
    const spoofedDiscovered = createMockProvider({
      uuid: "spoof-1",
      rdns: "evil.spoof",
      transport: "web",
    });
    const registeredDiscovered = spoofReg.register(spoofedDiscovered.detail, "discovered");
    expect(registeredDiscovered?.info.transport).toBe("extension");

    const reg = new ProviderRegistry();

    const web = createMockProvider({ uuid: "web-1", rdns: "network.dusk.web-wallet", transport: "web" });
    const ext1 = createMockProvider({ uuid: "ext-1", rdns: "network.dusk.extension", transport: "extension" });
    const ext2 = createMockProvider({ uuid: "ext-2", rdns: "io.other.wallet", transport: "extension" });

    // 1. Only configured web wallet -> matched
    reg.register(web.detail, "configured");
    expect(chooseProvider(reg.entries(), null)).toMatchObject({
      kind: "matched",
      entry: { info: { uuid: "web-1", transport: "web" } },
    });

    // 2. Saved missing extension RDNS -> missing (NEVER silently chooses web wallet!)
    expect(chooseProvider(reg.entries(), { rdns: "network.dusk.extension" })).toEqual({ kind: "missing" });

    // 3. Extension announces -> takes priority over configured web wallet when no preference saved
    reg.register(ext1.detail, "discovered");
    expect(chooseProvider(reg.entries(), null)).toMatchObject({
      kind: "matched",
      entry: { info: { uuid: "ext-1", transport: "extension" } },
    });
    expect(chooseProvider(reg.entries(), { rdns: "network.dusk.extension" })).toMatchObject({
      kind: "matched",
      entry: { info: { uuid: "ext-1" } },
    });
    expect(chooseProvider(reg.entries(), { uuid: "ext-1" })).toMatchObject({
      kind: "matched",
      entry: { info: { uuid: "ext-1" } },
    });

    // 4. Second extension announces -> ambiguous when no preference saved
    reg.register(ext2.detail, "discovered");
    expect(chooseProvider(reg.entries(), null)).toEqual({ kind: "ambiguous" });
  });

  it("reads both v1 RDNS JSON and legacy bare UUID preference formats", () => {
    const key = "dusk.test.pref";
    window.localStorage.setItem(key, "legacy-uuid-123");
    expect(readStoredPreference(key)).toEqual({ uuid: "legacy-uuid-123" });

    writeStoredPreference(key, {
      uuid: "u1",
      name: "Dusk",
      icon: "",
      rdns: "network.dusk.extension",
      transport: "extension",
    });
    expect(readStoredPreference(key)).toEqual({ rdns: "network.dusk.extension" });

    writeStoredPreference(key, null);
    expect(readStoredPreference(key)).toBeNull();
  });
});
