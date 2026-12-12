// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { createDuskConnectModal } from "./modal.js";
import {
  DUSK_WALLET_CHROMIUM_URL,
  DUSK_WALLET_FIREFOX_URL,
  PIEWALLET_CHROMIUM_URL,
  PIEWALLET_ICON_URL,
} from "./installOptions.js";
import { createMockProvider, createMockProviderInfo, createMockUiWallet } from "../test/mocks.js";
import { makeDuskAnnounceProviderEvent } from "../discovery.js";
import { createDuskWallet } from "../wallet.js";

const originalUserAgent = navigator.userAgent;

function setUserAgent(value: string): void {
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value,
  });
}

describe("connect modal", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    vi.stubGlobal("open", vi.fn());
    setUserAgent("Mozilla/5.0 AppleWebKit/537.36 Chrome/126.0 Safari/537.36");

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(async () => undefined),
      },
    });
  });

  afterEach(() => {
    document.body.innerHTML = "";
    setUserAgent(originalUserAgent);
    vi.unstubAllGlobals();
  });

  it("opens in missing-wallet mode with Chromium install options and refreshes discovery", async () => {
    const wallet = createMockUiWallet({ installed: false, authorized: false, accounts: [] });
    const modal = createDuskConnectModal(wallet as any);

    modal.open();

    const primary = document.querySelector("#dwcPrimary") as HTMLButtonElement;
    const section = document.querySelector("#dwcSectionLabel") as HTMLElement;
    const installButtons = [
      ...document.querySelectorAll<HTMLButtonElement>('button[data-action="install-wallet"]'),
    ];

    expect(section.textContent).toBe("Install");
    expect(document.querySelector<HTMLElement>("#dwcProviderNotice")?.hidden).toBe(true);
    expect(primary.textContent).toBe("Refresh wallets");
    expect(installButtons.map((button) => button.textContent)).toEqual([
      expect.stringContaining("Dusk Wallet"),
      expect.stringContaining("Piewallet"),
    ]);
    expect(installButtons[1]?.textContent).toContain(
      "Official Pieswap wallet for DuskDS & DuskEVM."
    );
    expect(installButtons[1]?.querySelector("img")?.getAttribute("src")).toBe(PIEWALLET_ICON_URL);

    installButtons[0]!.click();

    expect(window.open).toHaveBeenCalledWith(
      DUSK_WALLET_CHROMIUM_URL,
      "_blank",
      "noopener,noreferrer"
    );

    installButtons[1]!.click();

    expect(window.open).toHaveBeenCalledWith(
      PIEWALLET_CHROMIUM_URL,
      "_blank",
      "noopener,noreferrer"
    );

    primary.click();
    await Promise.resolve();

    expect(wallet.discoverProviders).toHaveBeenCalledWith({ timeoutMs: 250 });
  });

  it("keeps the first UUID entry selectable when a duplicate arrives before selection", async () => {
    const info = createMockProviderInfo({ uuid: "first", name: "First Wallet" });
    const first = createMockProvider();
    const later = createMockProvider();
    const wallet = createDuskWallet({ autoRefresh: false, waitForProvider: false, rememberLastUsedProvider: false });
    const modal = createDuskConnectModal(wallet, { closeOnConnect: false });
    onTestFinished(() => { modal.destroy(); wallet.destroy(); });
    window.dispatchEvent(makeDuskAnnounceProviderEvent({ info, provider: first }));
    window.dispatchEvent(makeDuskAnnounceProviderEvent({ info: { ...info, uuid: "other" }, provider: createMockProvider() }));
    window.dispatchEvent(makeDuskAnnounceProviderEvent({ info: { ...info, name: "Later Wallet" }, provider: later }));
    await wallet.ready();
    expect(wallet.provider).toBeNull(); // Two distinct UUIDs still require a choice.
    modal.open();
    const select = vi.spyOn(wallet, "selectProvider");
    const row = document.querySelector<HTMLButtonElement>('[data-provider-id="first"]')!;
    expect(row.disabled).toBe(false);
    expect(row.textContent).toContain("First Wallet");
    expect(row.textContent).not.toContain("Later Wallet");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.querySelector("#dwcProviderNotice")?.textContent).toContain("self-reported, not verified");
    row.click();
    await select.mock.results[0]!.value;
    expect(wallet.provider).toBe(first);
    expect(document.querySelector<HTMLButtonElement>("#dwcPrimary")?.disabled).toBe(false);
    expect(later.request).not.toHaveBeenCalled();
    expect(later.on).not.toHaveBeenCalled();
  });

  it("keeps the first provider connected and selectable without adopting duplicate branding", async () => {
    const info = createMockProviderInfo({ uuid: "chosen", name: "Chosen Wallet" });
    const selected = createMockProvider({ accounts: ["chosen-account"] });
    const impostor = createMockProvider({ accounts: ["scam-account"], authorized: true });
    const wallet = createDuskWallet({ autoRefresh: false, waitForProvider: false, rememberLastUsedProvider: false });
    const modal = createDuskConnectModal(wallet, { closeOnConnect: false });
    onTestFinished(() => { modal.destroy(); wallet.destroy(); });
    await wallet.ready();
    window.dispatchEvent(makeDuskAnnounceProviderEvent({ info, provider: selected }));
    modal.open();
    const primary = document.querySelector<HTMLButtonElement>("#dwcPrimary")!;
    const connect = vi.spyOn(wallet, "connect");
    const disconnect = vi.spyOn(wallet, "disconnect");
    const select = vi.spyOn(wallet, "selectProvider");
    primary.click();
    await connect.mock.results[0]!.value;
    expect(wallet.state.authorized).toBe(true);
    window.dispatchEvent(makeDuskAnnounceProviderEvent({ info: { ...info, name: "Scam Wallet" }, provider: impostor }));
    expect(wallet.provider).toBe(selected);
    expect(primary.disabled).toBe(false);
    expect(primary.textContent).toBe("Disconnect");
    expect(document.querySelector("#dwcWallet")?.textContent).toBe("Chosen Wallet");
    expect(document.querySelector("#dwcConflicts")).toBeNull();
    const row = document.querySelector<HTMLButtonElement>('[data-provider-id="chosen"]')!;
    expect(row.disabled).toBe(false);
    expect(row.textContent).toContain("Selected");
    expect(row.textContent).not.toContain("Conflict");
    row.click();
    await select.mock.results[0]!.value;
    expect(wallet.provider).toBe(selected);
    expect(impostor.request).not.toHaveBeenCalled();
    primary.click();
    await disconnect.mock.results[0]!.value;
    expect(wallet.state.authorized).toBe(false);
    expect(primary.disabled).toBe(false);
    primary.click();
    await connect.mock.results[1]!.value;
    expect(wallet.state.authorized).toBe(true);
    expect(wallet.provider).toBe(selected);
    expect(impostor.request).not.toHaveBeenCalled();
  });

  it("marks a metadata-less supplied provider selected when its own metadata arrives", async () => {
    const provider = createMockProvider();
    const info = createMockProviderInfo({ uuid: "supplied", name: "Supplied Wallet" });
    const wallet = createDuskWallet({ provider, autoRefresh: false, rememberLastUsedProvider: false });
    const modal = createDuskConnectModal(wallet);
    onTestFinished(() => { modal.destroy(); wallet.destroy(); });
    await wallet.ready();
    modal.open();
    expect(wallet.state.providerId).toBeNull();
    expect(wallet.providerInfo).toBeNull();
    const epoch = wallet.selectionEpoch;

    window.dispatchEvent(makeDuskAnnounceProviderEvent({ info, provider }));

    expect(wallet.provider).toBe(provider);
    expect(wallet.selectionEpoch).toBe(epoch);
    expect(wallet.providerInfo).toEqual(info);
    expect(wallet.state.providerId).toBe(info.uuid);
    expect(document.querySelector("#dwcWallet")?.textContent).toBe(info.name);
    const row = document.querySelector('[data-provider-id="supplied"]')!;
    expect(row.getAttribute("data-selected")).toBe("true");
    expect(row.querySelector(".dconnect-provider-tag")?.textContent).toBe("Selected");
  });

  it("does not label a metadata-less chosen provider with a colliding object's metadata", async () => {
    const selected = createMockProvider({ accounts: ["chosen-account"], authorized: true });
    const info = createMockProviderInfo({ uuid: "collision", name: "Scam Wallet" });
    const wallet = createDuskWallet({ provider: selected, autoRefresh: false });
    const modal = createDuskConnectModal(wallet, { closeOnConnect: false });
    onTestFinished(() => { modal.destroy(); wallet.destroy(); });
    await wallet.ready();
    window.dispatchEvent(makeDuskAnnounceProviderEvent({ info, provider: createMockProvider() }));
    window.dispatchEvent(makeDuskAnnounceProviderEvent({ info: { ...info, name: "Chosen Wallet" }, provider: selected }));
    modal.open();
    expect(wallet.provider).toBe(selected);
    expect(document.querySelector("#dwcWallet")?.textContent).toBe("Selected wallet");
    expect(document.querySelector("#dwcStatus")?.textContent).toBe("Connected");
    expect(document.querySelector<HTMLButtonElement>("#dwcPrimary")?.disabled).toBe(false);
    expect(document.querySelector('[data-provider-id="collision"]')?.getAttribute("data-selected")).toBe("false");
    expect(document.querySelector("#dwcConflicts")).toBeNull();
    expect(document.querySelector<HTMLElement>("#dwcProviderNotice")?.hidden).toBe(false);
  });

  it("shows the Firefox add-ons install option in Firefox", () => {
    setUserAgent("Mozilla/5.0 Firefox/128.0");

    const wallet = createMockUiWallet({ installed: false, authorized: false, accounts: [] });
    const modal = createDuskConnectModal(wallet as any);

    modal.open();

    const installButtons = [
      ...document.querySelectorAll<HTMLButtonElement>('button[data-action="install-wallet"]'),
    ];

    expect(installButtons).toHaveLength(1);
    expect(installButtons[0]?.textContent).toContain("Dusk Wallet");

    installButtons[0]!.click();

    expect(window.open).toHaveBeenCalledWith(
      DUSK_WALLET_FIREFOX_URL,
      "_blank",
      "noopener,noreferrer"
    );
  });

  it("does not open unsafe tampered install URLs", () => {
    const wallet = createMockUiWallet({ installed: false, authorized: false, accounts: [] });
    const modal = createDuskConnectModal(wallet as any);

    modal.open();

    const installButtons = [
      ...document.querySelectorAll<HTMLButtonElement>('button[data-action="install-wallet"]'),
    ];

    installButtons[0]!.setAttribute("data-install-url", "data:text/html,blocked");
    installButtons[0]!.click();

    expect(window.open).not.toHaveBeenCalled();
  });

  it("connects and auto-closes when the wallet becomes connected", async () => {
    const wallet = createMockUiWallet({ installed: true, authorized: false, accounts: [] });
    const modal = createDuskConnectModal(wallet as any, {
      appName: "My <b>dApp</b>",
    });
    onTestFinished(() => modal.destroy()); // Cancel the pending close timer before jsdom teardown.

    modal.open();
    expect((document.querySelector("#dconnectTitle") as HTMLElement).textContent).toBe(
      "Connect My <b>dApp</b>"
    );

    (document.querySelector("#dwcPrimary") as HTMLButtonElement).click();
    await Promise.resolve();

    expect(wallet.connect).toHaveBeenCalledTimes(1);
    expect(modal.isOpen()).toBe(false);
  });

  it("does not double-prefix app names that already start with Connect", () => {
    const wallet = createMockUiWallet({ installed: true, authorized: false, accounts: [] });
    const modal = createDuskConnectModal(wallet as any, {
      appName: "Connect Demo",
    });

    modal.open();

    expect((document.querySelector("#dconnectTitle") as HTMLElement).textContent).toBe(
      "Connect Demo"
    );
  });

  it("applies an explicit light theme to the overlay", () => {
    const wallet = createMockUiWallet({ installed: true, authorized: false, accounts: [] });
    const modal = createDuskConnectModal(wallet as any, {
      theme: "light",
    });

    modal.open();

    expect((document.querySelector(".dconnect-overlay") as HTMLElement).dataset.theme).toBe(
      "light"
    );
  });

  it.each([
    { name: "Dusk Wallet" },
    { rdns: "network.dusk.wallet" },
    { rdns: "evil.dusk.wallet" },
    { name: "Piewallet" },
    { name: "Pie Wallet" },
    { rdns: "evil.piewallet.example" },
    { rdns: "evil.pieswap.example" },
    { uuid: "evil-piewallet-instance" },
    { uuid: "evil-pieswap-instance" },
    { rdns: "evil.harbor.example" },
  ].flatMap(claim => ["", "data:image/png;base64,AA=="].map(icon => ({ ...claim, icon }))))(
    "does not award SDK branding to self-reported metadata: %j",
    (claim) => {
      const info = { uuid: "unverified", name: "Example Wallet", rdns: "com.example.wallet", ...claim };
      const wallet = createMockUiWallet({
        installed: true, authorized: false, accounts: [], availableProviders: [info],
      });
      const modal = createDuskConnectModal(wallet as any);
      onTestFinished(() => modal.destroy());
      modal.open();

      const row = document.querySelector<HTMLButtonElement>('[data-action="select-provider"]')!;
      expect(row.querySelector(".dconnect-provider-dusk")).toBeNull();
      expect(row.querySelector(".dconnect-provider-name")?.textContent).toBe(info.name);
      expect(row.querySelector(".dconnect-provider-rdns")?.textContent).toBe(info.rdns);
      if (info.icon) {
        expect(row.querySelector("img")?.getAttribute("src")).toBe(info.icon);
        expect(row.querySelector(".dconnect-provider-initial")).toBeNull();
      } else {
        expect(row.querySelector("img")).toBeNull();
        const initial = row.querySelector<HTMLElement>(".dconnect-provider-initial")!;
        expect(initial.textContent).toBe(info.name[0]);
        expect(initial.style.getPropertyValue("--dconnect-provider-accent")).toBe("#71B1FF");
      }
      const notice = document.querySelector<HTMLElement>("#dwcProviderNotice")!;
      expect(notice.hidden).toBe(false);
      expect(notice.textContent).toContain("self-reported, not verified");
      row.click();
      expect(wallet.selectProvider).toHaveBeenCalledWith(info.uuid);
    }
  );

  it.each([
    ["https://icons.example/wallet.png", false],
    ["http://icons.example/wallet.png", false],
    ["//icons.example/wallet.png", false],
    ["/wallet.png", false],
    ["wallet.png", false],
    ["blob:https://icons.example/wallet", false],
    ["https://icons.example/data:image/png;base64,AA==", false],
    ["javascript:alert(1)", false],
    ["data:text/html,<img src='https://icons.example/wallet.png'>", false],
    ["data:;base64,AA==", false],
    ["data:image/png", false],
    ["data:image/;base64,AA==", false],
    ["data:image/png;base64,AA==", true],
    ["data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E", true],
    ["data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E", true],
    [" \tDATA:IMAGE/PNG;BASE64,AA==\n", true],
  ] as const)("renders only image data URI icons without rejecting the provider: %s", async (icon, rendered) => {
    const provider = createMockProvider();
    const info = createMockProviderInfo({ uuid: "unverified", name: "Example Wallet", icon });
    const wallet = createDuskWallet({ autoRefresh: false, waitForProvider: false, rememberLastUsedProvider: false });
    const modal = createDuskConnectModal(wallet);
    onTestFinished(() => { modal.destroy(); wallet.destroy(); });
    window.dispatchEvent(makeDuskAnnounceProviderEvent({ info, provider }));
    await wallet.ready();
    modal.open();

    const row = document.querySelector<HTMLButtonElement>('[data-provider-id="unverified"]')!;
    expect(row.querySelector("img")?.getAttribute("src") ?? null).toBe(rendered ? icon.trim() : null);
    expect(row.querySelector(".dconnect-provider-initial")?.textContent ?? null).toBe(rendered ? null : "E");
    expect(row.querySelector(".dconnect-provider-dusk")).toBeNull();
    expect(row.disabled).toBe(false);
    const select = vi.spyOn(wallet, "selectProvider");
    row.click();
    await select.mock.results[0]!.value;
    expect(wallet.provider).toBe(provider);
    expect(wallet.providerInfo).toEqual(info); // Rendering policy does not rewrite discovery metadata.
    expect(wallet.providers).toEqual([info]);
  });

  it("uses provider initials for iconless non-Dusk wallet rows", () => {
    const wallet = createMockUiWallet({
      installed: true,
      authorized: false,
      accounts: [],
      availableProviders: [
        {
          uuid: "wallet.aurora.demo",
          name: "Aurora Wallet",
          icon: "",
          rdns: "demo.aurora.wallet",
        },
      ],
    });
    const modal = createDuskConnectModal(wallet as any);

    modal.open();

    const initial = document.querySelector(".dconnect-provider-initial");
    expect(initial?.textContent).toBe("A");
    expect(document.querySelector(".dconnect-provider-dusk")).toBeNull();
    expect(document.querySelector(".dconnect-provider-icon")).toBeNull();
  });

  it("supports copying and disconnecting when already connected", async () => {
    const wallet = createMockUiWallet({
      installed: true,
      authorized: true,
      accounts: ["dusk1abcdefghijklmnop"],
      selectedAddress: "dusk1abcdefghijklmnop",
      node: {
        chainId: "dusk:2",
        nodeUrl: "https://testnet.nodes.dusk.network",
        networkName: "Testnet",
      },
    });
    const modal = createDuskConnectModal(wallet as any);

    modal.open();

    const copy = document.querySelector("#dwcCopy") as HTMLButtonElement;
    const primary = document.querySelector("#dwcPrimary") as HTMLButtonElement;

    expect(copy.hidden).toBe(false);
    expect(primary.textContent).toBe("Disconnect");
    expect(document.querySelector<HTMLElement>("#dwcName")?.hidden).toBe(true);

    copy.click();
    await Promise.resolve();

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("dusk1abcdefghijklmnop");

    primary.click();
    await Promise.resolve();

    expect(wallet.disconnect).toHaveBeenCalledTimes(1);
  });

  it("says Copied on the Copy button for 1.5 s, heard once, with no hint; a copy that fails says so in the hint", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const wallet = createMockUiWallet({
      installed: true,
      authorized: true,
      accounts: ["dusk1abcdefghijklmnop"],
      selectedAddress: "dusk1abcdefghijklmnop",
      node: { chainId: "dusk:2", nodeUrl: "https://testnet.nodes.dusk.network", networkName: "Testnet" },
    });
    const modal = createDuskConnectModal(wallet as any);
    onTestFinished(() => modal.destroy());
    modal.open();

    const copy = document.querySelector<HTMLButtonElement>("#dwcCopy")!;
    const hint = document.querySelector<HTMLElement>("#dwcHint")!;
    const said = document.querySelector<HTMLElement>('.dconnect-modal [role="status"][aria-live="polite"]')!;
    // What it shows and says: Copied on the button, or Copy; screen readers; the hint.
    const shown = () => [copy.hasAttribute("data-copied"), copy.getAttribute("aria-label"), said.textContent, hint.textContent];
    expect([...copy.querySelectorAll(".dconnect-copy-swap > span")].map((face) => face.textContent)).toEqual(["Copy", "Copied"]);
    expect(shown()).toEqual([false, "Copy", "", ""]);

    copy.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith("dusk1abcdefghijklmnop");
    expect(shown()).toEqual([true, "Copied", "Copied", ""]);
    await vi.advanceTimersByTimeAsync(1499);
    expect(copy.hasAttribute("data-copied")).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(shown()).toEqual([false, "Copy", "", ""]);

    vi.mocked(navigator.clipboard.writeText).mockRejectedValueOnce(new Error("denied"));
    copy.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(shown()).toEqual([false, "Copy", "", "Copy failed"]);
  });

  it("shows a provider's name over its own short account and still copies the account", async () => {
    const first = "dusk1abcdefghijklmnopqrstuvwxyz";
    const second = "dusk1zyxwvutsrqponmlkjihgfedcba";
    const provider = createMockProvider({ authorized: true, accounts: [first], name: "alice.dusk" });
    const wallet = createDuskWallet({ provider, waitForProvider: false, autoRefresh: false });
    const modal = createDuskConnectModal(wallet, { closeOnConnect: false });
    onTestFinished(() => { modal.destroy(); wallet.destroy(); });
    modal.open();

    const name = document.querySelector<HTMLElement>("#dwcName")!;
    const account = document.querySelector<HTMLElement>("#dwcAccount")!;
    expect([name.hidden, name.textContent, name.title]).toEqual([false, "alice.dusk", "alice.dusk"]);
    expect(name.nextElementSibling).toBe(account);
    expect(account.textContent).toBe("dusk1abcde…stuvwxyz");
    document.querySelector<HTMLButtonElement>("#dwcCopy")!.click();
    await Promise.resolve();
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(first);

    // A new account never keeps the old name; one that Connect drops shows the account alone.
    provider.setProfiles([{ profileId: "profile:1", account: second, name: "Bob.dusk" }]);
    expect([name.hidden, name.textContent, account.textContent]).toEqual([true, "", "dusk1zyxwv…hgfedcba"]);

    provider.setProfiles([{ profileId: "profile:1", account: second, name: "bob.dusk" }]);
    expect([name.hidden, name.textContent, account.textContent]).toEqual([false, "bob.dusk", "dusk1zyxwv…hgfedcba"]);
    document.querySelector<HTMLButtonElement>("#dwcCopy")!.click();
    await Promise.resolve();
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(second);
  });

  it("renders transport badges (Installed, Web, Mobile) and prepares gesture before connect", async () => {
    const prepareProviderGesture = vi.fn(() => true);
    const connect = vi.fn(async () => []);
    const wallet = Object.assign(
      createMockUiWallet({
        installed: true,
        authorized: false,
        accounts: [],
        providerId: "web-1",
        availableProviders: [
          { uuid: "ext-1", name: "Dusk Wallet", rdns: "network.dusk.wallet", icon: "" },
          { uuid: "web-1", name: "Dusk Web Wallet", rdns: "network.dusk.web-wallet", icon: "", transport: "web" },
          { uuid: "mob-1", name: "Dusk Mobile", rdns: "network.dusk.mobile", icon: "", transport: "mobile" },
        ],
      }),
      { prepareProviderGesture, connect }
    );
    const modal = createDuskConnectModal(wallet as any);
    onTestFinished(() => modal.destroy());
    modal.open();

    const tags = [...document.querySelectorAll(".dconnect-provider-tag")].map((el) => el.textContent);
    expect(tags).toEqual(["Installed", "Selected", "Mobile"]);

    const webRow = document.querySelector<HTMLButtonElement>('[data-provider-id="web-1"]')!;
    expect(webRow.getAttribute("data-selected")).toBe("true");

    const primary = document.querySelector<HTMLButtonElement>("#dwcPrimary")!;
    primary.click();
    await Promise.resolve();
    expect(prepareProviderGesture).toHaveBeenCalledTimes(1);
    expect(prepareProviderGesture).toHaveBeenCalledWith("web-1");
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("publishes selection immediately, disables primary while switching, and labels untagged configured providers as Available", async () => {
    let resolveSlowProfiles!: (v: any) => void;
    const slowMobileProvider = createMockProvider({
      authorized: false,
      accounts: [],
      responses: {
        dusk_profiles: new Promise((resolve) => {
          resolveSlowProfiles = resolve;
        }),
      },
    });
    const prepMobile = vi.fn(() => true);
    (slowMobileProvider as any).prepareFromGesture = prepMobile;
    const untaggedConfigured = {
      info: { uuid: "custom-1", name: "Custom Wallet", rdns: "app.custom", icon: "" },
      provider: createMockProvider({ authorized: false, accounts: [] }),
    };
    const mobileDetail = {
      info: { uuid: "mob-slow", name: "Dusk Mobile", rdns: "network.dusk.mobile", icon: "", transport: "mobile" as const },
      provider: slowMobileProvider,
    };
    const wallet = createDuskWallet({
      waitForProvider: false,
      providers: [untaggedConfigured, mobileDetail],
    });
    onTestFinished(() => wallet.destroy());
    await wallet.ready();
    await wallet.selectProvider("custom-1");

    const modal = createDuskConnectModal(wallet);
    onTestFinished(() => modal.destroy());
    modal.open();

    // Untagged configured provider gets transport "custom" -> labeled "Available" when unselected.
    const mobRow = document.querySelector<HTMLButtonElement>('[data-provider-id="mob-slow"]')!;
    mobRow.click();
    await Promise.resolve();

    // Selection is published immediately and primary button is disabled until selectProvider finishes.
    expect(document.querySelector('[data-selected="true"]')?.getAttribute("data-provider-id")).toBe("mob-slow");
    expect(document.querySelector('[data-provider-id="custom-1"] .dconnect-provider-tag')?.textContent).toBe("Available");
    const primary = document.querySelector<HTMLButtonElement>("#dwcPrimary")!;
    expect(primary.disabled).toBe(true);
    primary.click();
    expect(prepMobile).not.toHaveBeenCalled();

    resolveSlowProfiles([]);
    await new Promise((r) => setTimeout(r, 0));
    expect(primary.disabled).toBe(false);
  });

  it("unblocks primary when a faster selection supersedes a slower one and reflects explicit refresh adoption on timeout", async () => {
    let resolveSlow!: (v: any) => void;
    const slow = {
      info: { uuid: "slow-1", name: "Slow Wallet", rdns: "app.slow", icon: "" },
      provider: createMockProvider({
        authorized: false,
        accounts: [],
        responses: { dusk_profiles: new Promise((r) => { resolveSlow = r; }) },
      }),
    };
    const fast = {
      info: { uuid: "fast-1", name: "Fast Wallet", rdns: "app.fast", icon: "" },
      provider: createMockProvider({ authorized: false, accounts: [] }),
    };
    const wallet = createDuskWallet({ waitForProvider: false, rememberLastUsedProvider: false, providers: [slow, fast] });
    onTestFinished(() => wallet.destroy());
    await wallet.ready();
    const modal = createDuskConnectModal(wallet);
    onTestFinished(() => modal.destroy());
    modal.open();

    const slowRow = document.querySelector<HTMLButtonElement>('[data-provider-id="slow-1"]')!;
    const fastRow = document.querySelector<HTMLButtonElement>('[data-provider-id="fast-1"]')!;
    const primary = document.querySelector<HTMLButtonElement>("#dwcPrimary")!;

    slowRow.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(primary.disabled).toBe(true);
    // Even if disabled attribute is bypassed, click handler ignores primary while selection is active.
    primary.disabled = false;
    primary.click();
    expect(slow.provider.request).not.toHaveBeenCalledWith(expect.objectContaining({ method: "dusk_requestProfiles" }));

    // Superseding with fast wallet re-enables primary as soon as fast finishes, without waiting for slow.
    document.querySelector<HTMLButtonElement>('[data-provider-id="fast-1"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(wallet.provider).toBe(fast.provider);
    expect(document.querySelector('[data-provider-id="fast-1"]')?.getAttribute("data-selected")).toBe("true");
    expect(primary.disabled).toBe(false);
    resolveSlow([]);
    modal.destroy();

    // Explicit refresh adoption notifies the modal even if dusk_chainId subsequently times out.
    const ext = {
      info: { uuid: "ext-refresh-timeout", name: "Ext", rdns: "app.ext", icon: "" },
      provider: createMockProvider({
        authorized: true,
        accounts: ["dusk1abc"],
        responses: { dusk_chainId: new Promise(() => {}) },
      }),
    };
    const wallet2 = createDuskWallet({
      waitForProvider: false,
      rememberLastUsedProvider: false,
      autoRefresh: false,
      providerReadTimeoutMs: 30,
      providers: [fast],
    });
    onTestFinished(() => wallet2.destroy());
    await wallet2.ready();
    const modal2 = createDuskConnectModal(wallet2);
    onTestFinished(() => modal2.destroy());
    modal2.open();

    const { announceDuskProvider } = await import("../discovery.js");
    announceDuskProvider(ext);
    await expect(wallet2.refresh()).rejects.toMatchObject({ name: "DuskWalletRequestTimeoutError" });
    expect(wallet2.state.providerId).toBe("ext-refresh-timeout");
    expect(document.querySelector('[data-provider-id="ext-refresh-timeout"]')?.getAttribute("data-selected")).toBe("true");
    modal2.destroy();

    // Reentrant subscriber switch during late adoption does not leave modal displaying the superseded wallet.
    const slow3 = {
      info: { uuid: "slow-reent", name: "Slow Mobile", rdns: "app.slow3", icon: "", transport: "mobile" as const },
      provider: createMockProvider({
        authorized: false,
        accounts: ["dusk1slow"],
        responses: { dusk_profiles: new Promise(() => {}) },
      }),
    };
    const fast3 = {
      info: { uuid: "fast-reent", name: "Fast Web", rdns: "app.fast3", icon: "", transport: "web" as const },
      provider: createMockProvider({ authorized: false, accounts: [] }),
    };
    const ext3 = {
      info: { uuid: "ext-reent", name: "Ext", rdns: "app.ext3", icon: "" },
      provider: createMockProvider({ authorized: true, accounts: ["dusk1ext"] }),
    };
    const wallet3 = createDuskWallet({
      waitForProvider: false,
      rememberLastUsedProvider: false,
      providers: [slow3, fast3],
      providerReadTimeoutMs: 40,
    });
    onTestFinished(() => wallet3.destroy());
    await wallet3.ready();
    let redirected: Promise<string> | undefined;
    wallet3.subscribe((st) => {
      if (st.providerId === "ext-reent" && !redirected) {
        redirected = wallet3.selectProvider("slow-reent").then(
          () => "ok",
          (e: Error) => e.name
        );
      }
    });
    const modal3 = createDuskConnectModal(wallet3, { closeOnConnect: false });
    onTestFinished(() => modal3.destroy());
    modal3.open();
    announceDuskProvider(ext3);
    await new Promise((r) => setTimeout(r, 5));
    await expect(redirected).resolves.toBe("DuskWalletRequestTimeoutError");
    expect(wallet3.state.providerId).toBe("slow-reent");
    expect(document.querySelector('[data-selected="true"]')?.getAttribute("data-provider-id")).toBe("slow-reent");
    const primary3 = document.querySelector<HTMLButtonElement>("#dwcPrimary")!;
    expect(primary3.textContent).toBe("Connect wallet");
    primary3.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(slow3.provider.request).toHaveBeenCalledWith(expect.objectContaining({ method: "dusk_requestProfiles" }));
  });
});
