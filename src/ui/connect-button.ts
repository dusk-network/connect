import type { ConnectOptions, DuskWalletState } from "../types.js";
import { createDuskWallet, type DuskWallet, type DuskWalletOptions } from "../wallet.js";
import { createDuskConnectModal, type DuskConnectModal } from "./modal.js";
import { DCONNECT_UI_BASE_CSS } from "./styles.js";

/** Default custom-element tag registered by {@link defineDuskConnectButton}. */
export const DUSK_CONNECT_BUTTON_TAG = "dusk-connect-button";

function shortenMiddle(s: string, left = 6, right = 4): string {
  if (!s || s.length <= left + right + 3) return s;
  return `${s.slice(0, left)}…${s.slice(-right)}`;
}

const BUTTON_CSS = `
${DCONNECT_UI_BASE_CSS}
:host{display:inline-block}
button{appearance:none;display:inline-flex;align-items:center;gap:8px;cursor:pointer;user-select:none;white-space:nowrap;border-radius:var(--dconnect-radius);padding:10px 14px;font-family:var(--dconnect-font-sans);font-weight:500;font-size:13px;line-height:1;border:1px solid var(--dconnect-button-border);background:var(--dconnect-button-bg);color:var(--dconnect-foreground)}
button:hover{background:var(--dconnect-button-hover);border-color:var(--dconnect-border-strong)}
button:focus-visible{outline:none;box-shadow:var(--dconnect-shadow-focus)}
.dot{width:8px;height:8px;border-radius:999px;background:var(--dconnect-muted-foreground)}
button[data-status="connected"] .dot{background:var(--dconnect-ok)}
button[data-status="locked"] .dot{background:var(--dconnect-warn)}
.net{font-family:var(--dconnect-font-mono);font-size:11px;padding:2px 6px;border-radius:var(--dconnect-radius-sm);background:var(--dconnect-muted);color:var(--dconnect-muted-foreground)}
`;

const BaseHTMLElement: typeof HTMLElement =
  typeof HTMLElement !== "undefined" ? HTMLElement : (class {} as typeof HTMLElement);

/**
 * Custom element rendering a Dusk wallet connect button.
 * Register explicitly via {@link defineDuskConnectButton} (zero import-time side effects).
 */
export class DuskConnectButtonElement extends BaseHTMLElement {
  static get observedAttributes(): string[] {
    return ["app-name", "connect-text", "locked-text", "install-text", "hide-network", "theme"];
  }

  private _shadow: ShadowRoot | null = null;
  private _wallet: DuskWallet | null = null;
  private _ownsWallet = false;
  private _teardownQueued = false;
  private _modal: DuskConnectModal | null = null;
  private _unsub: (() => void) | null = null;
  private _walletOptions: DuskWalletOptions | undefined = undefined;
  private _connectOptions: Omit<ConnectOptions, "providerId"> | undefined = undefined;

  get wallet(): DuskWallet | null {
    return this._wallet;
  }

  set wallet(w: DuskWallet | null) {
    if (w === this._wallet) return;
    this._teardown();
    this._wallet = w;
    this._ownsWallet = false;
    if (this.isConnected && w) this._attach(w);
  }

  get walletOptions(): DuskWalletOptions | undefined {
    return this._walletOptions;
  }

  set walletOptions(opts: DuskWalletOptions | undefined) {
    this._walletOptions = opts;
  }

  get connectOptions(): Omit<ConnectOptions, "providerId"> | undefined {
    return this._connectOptions;
  }

  set connectOptions(opts: Omit<ConnectOptions, "providerId"> | undefined) {
    this._connectOptions = opts;
    this._rebuildModal();
  }

  open(): void {
    this._ensureReady();
    this._modal?.open();
  }

  close(): void {
    this._modal?.close();
  }

  connectedCallback(): void {
    this._teardownQueued = false;
    if (!this._shadow) {
      this._shadow = this.attachShadow({ mode: "open" });
    }
    this._ensureReady();
  }

  disconnectedCallback(): void {
    this._teardownQueued = true;
    queueMicrotask(() => {
      if (!this._teardownQueued || this.isConnected) return;
      this._teardownQueued = false;
      this._teardown();
    });
  }

  attributeChangedCallback(): void {
    if (this._wallet) this._render(this._wallet.state);
    this._rebuildModal();
  }

  private _ensureReady(): void {
    if (!this._wallet) {
      this._wallet = createDuskWallet(this._walletOptions);
      this._ownsWallet = true;
    }
    if (!this._unsub) this._attach(this._wallet);
  }

  private _attach(w: DuskWallet): void {
    this._rebuildModal();
    this._unsub = w.subscribe((st) => this._render(st));
  }

  private _rebuildModal(): void {
    this._modal?.destroy();
    this._modal = null;
    if (!this._wallet) return;
    const themeAttr = this.getAttribute("theme");
    const theme = themeAttr === "dark" || themeAttr === "light" ? themeAttr : "auto";
    const appName = this.getAttribute("app-name");
    this._modal = createDuskConnectModal(this._wallet, {
      ...(appName ? { appName } : {}),
      theme,
      ...(this._connectOptions ? { connectOptions: this._connectOptions } : {}),
    });
  }

  private _render(st: DuskWalletState): void {
    if (!this._shadow) return;
    const status = st.providers.length === 0 ? "missing" : st.session.status;
    let label = this.getAttribute("connect-text") || "Connect wallet";
    if (status === "missing") label = this.getAttribute("install-text") || "Install wallet";
    else if (status === "locked") label = this.getAttribute("locked-text") || "Unlock wallet";
    else if (st.session.status === "connected") {
      label = st.session.profile.name || shortenMiddle(st.session.profile.account);
    }

    const hideNet = this.hasAttribute("hide-network") && this.getAttribute("hide-network") !== "false";
    const net =
      !hideNet && st.session.status !== "disconnected" && st.session.network
        ? st.session.network.networkName || st.session.network.chainId
        : "";

    this._shadow.innerHTML = `<style>${BUTTON_CSS}</style>
      <button type="button" data-status="${status}">
        <span class="dot" aria-hidden="true"></span>
        <span class="label"></span>
        ${net ? `<span class="net"></span>` : ""}
      </button>`;

    const labelEl = this._shadow.querySelector(".label");
    if (labelEl) labelEl.textContent = label;
    const netEl = this._shadow.querySelector(".net");
    if (netEl) netEl.textContent = net;
    this._shadow.querySelector("button")?.addEventListener("click", () => this.open());
  }

  private _teardown(): void {
    this._unsub?.();
    this._unsub = null;
    this._modal?.destroy();
    this._modal = null;
    if (this._ownsWallet && this._wallet) {
      this._wallet.destroy();
      this._wallet = null;
      this._ownsWallet = false;
    }
  }
}

/**
 * Explicitly register the `<dusk-connect-button>` custom element in the browser's registry.
 * Calling this is idempotent and safe in SSR/Node environments (no-op when `customElements` is absent).
 */
export function defineDuskConnectButton(tagName: string = DUSK_CONNECT_BUTTON_TAG): boolean {
  if (typeof customElements === "undefined") return false;
  if (!customElements.get(tagName)) {
    customElements.define(tagName, DuskConnectButtonElement);
  }
  return true;
}
