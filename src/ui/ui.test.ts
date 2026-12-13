// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createDuskWallet } from "../wallet.js";
import {
  DUSK_CONNECT_BUTTON_TAG,
  createDuskConnectKit,
  createDuskConnectModal,
  defineDuskConnectButton,
} from "../ui.js";
import { createMockProvider } from "../test/fixture.js";

describe("side-effect-free UI (modal, connect button, appkit)", () => {
  it("pins Bug #6: importing @dusk/connect/ui does NOT auto-register custom elements", () => {
    expect(customElements.get(DUSK_CONNECT_BUTTON_TAG)).toBeUndefined();
    expect(defineDuskConnectButton()).toBe(true);
    expect(customElements.get(DUSK_CONNECT_BUTTON_TAG)).toBeDefined();
    // Idempotent second call
    expect(defineDuskConnectButton()).toBe(true);
  });

  it("modal renders session states, custom installTargets, and connects on single provider click", async () => {
    const ext = createMockProvider({
      uuid: "ext-1",
      name: "Dusk Extension",
      rdns: "network.dusk.extension",
      handler: (req) => {
        if (req.method === "dusk_requestProfiles") {
          const p = [{ profileId: "p0", account: "acct0", name: "alice.dusk" }];
          ext.setState({
            isAuthorized: true,
            chainId: "dusk:2",
            node: { chainId: "dusk:2", nodeUrl: "https://testnet.nodes.dusk.network", networkName: "Testnet" },
            profiles: p,
          });
          return p;
        }
        return null;
      },
    });

    // Missing wallets -> renders custom installTargets without external icons
    const emptyWallet = createDuskWallet({ autoRefresh: false, storageKey: null });
    const emptyModal = createDuskConnectModal(emptyWallet, {
      installTargets: [{ id: "custom", name: "Custom Wallet", url: "https://example.com" }],
    });
    emptyModal.open();
    const emptyHost = document.querySelector("[data-dusk-connect-modal]");
    expect(emptyHost?.shadowRoot?.textContent).toContain("Custom Wallet");
    emptyModal.destroy();
    emptyWallet.destroy();

    // Provider click connects in 1 gesture and auto-closes modal
    const kit = createDuskConnectKit({
      wallet: { providers: [ext.detail], autoRefresh: false, storageKey: null },
      modal: { appName: "Demo", closeOnConnect: true },
    });
    kit.open();
    expect(kit.modal.isOpen()).toBe(true);
    const modalHost = document.querySelector("[data-dusk-connect-modal]");
    const itemBtn = modalHost?.shadowRoot?.querySelector<HTMLButtonElement>('[data-provider-id="ext-1"]');
    expect(itemBtn).toBeTruthy();
    itemBtn?.click();

    await new Promise((r) => setTimeout(r, 10));
    expect(kit.wallet.state.session.status).toBe("connected");
    expect(kit.modal.isOpen()).toBe(false);
    kit.destroy();
  });

  it("connect button renders connected profile name and network badge cleanly", () => {
    defineDuskConnectButton();
    const ext = createMockProvider({
      uuid: "ext-1",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialNode: {
        chainId: "dusk:2",
        nodeUrl: "https://testnet.nodes.dusk.network",
        networkName: "Testnet",
      },
      initialProfiles: [{ profileId: "p0", account: "acct0", name: "alice.dusk" }],
    });
    const wallet = createDuskWallet({ provider: ext.provider, autoRefresh: false });
    const el = document.createElement(DUSK_CONNECT_BUTTON_TAG) as HTMLElement & { wallet: unknown };
    el.wallet = wallet;
    document.body.appendChild(el);

    expect(el.shadowRoot?.querySelector(".label")?.textContent).toBe("alice.dusk");
    expect(el.shadowRoot?.querySelector(".net")?.textContent).toBe("Testnet");

    el.remove();
    wallet.destroy();
  });

  it("closes modal when switching from an already-connected wallet A to wallet B", async () => {
    const provA = createMockProvider({
      uuid: "ext-a",
      name: "Wallet A",
      rdns: "wallet.a",
      initialAuthorized: true,
      initialChainId: "dusk:2",
      initialProfiles: [{ profileId: "p0", account: "acct0" }],
    });
    const provB = createMockProvider({
      uuid: "ext-b",
      name: "Wallet B",
      rdns: "wallet.b",
      handler: (req) => {
        if (req.method === "dusk_requestProfiles") {
          const next = [{ profileId: "p1", account: "acct1" }];
          provB.setState({ isAuthorized: true, chainId: "dusk:2", profiles: next });
          return next;
        }
        return null;
      },
    });
    const wallet = createDuskWallet({
      providers: [provA.detail, provB.detail],
      autoRefresh: false,
      storageKey: null,
    });
    wallet.selectProvider("ext-a");
    const modal = createDuskConnectModal(wallet, { closeOnConnect: true });
    modal.open();
    expect(modal.isOpen()).toBe(true);

    const root = document.querySelector<HTMLElement>("[data-dusk-connect-modal]")!.shadowRoot!;
    root.querySelector<HTMLButtonElement>('[data-provider-id="ext-b"]')!.click();
    await new Promise((r) => setTimeout(r, 10));

    expect(wallet.state.selectedProvider?.uuid).toBe("ext-b");
    expect(wallet.state.session.status === "connected" && wallet.state.session.profile.account).toBe("acct1");
    expect(modal.isOpen()).toBe(false);

    // If A is connected and clicking B resolves [] unauthorized, A stays selected and the modal stays open.
    wallet.selectProvider("ext-a");
    provB.setHandler((req) => {
      if (req.method === "dusk_requestProfiles") {
        provB.setState({ isAuthorized: false, profiles: [] });
        return [];
      }
      return null;
    });
    modal.open();
    const root2 = document.querySelector<HTMLElement>("[data-dusk-connect-modal]")!.shadowRoot!;
    root2.querySelector<HTMLButtonElement>('[data-provider-id="ext-b"]')!.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(wallet.state.selectedProvider?.uuid).toBe("ext-a");
    expect(modal.isOpen()).toBe(true);

    modal.destroy();
    wallet.destroy();
  });
});
