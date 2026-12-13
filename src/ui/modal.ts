import { isDuskError } from "../errors.js";
import type {
  ConnectOptions,
  DuskProviderInfo,
  DuskWalletState,
} from "../types.js";
import type { DuskWallet } from "../wallet.js";
import { DCONNECT_UI_BASE_CSS } from "./styles.js";

/** Optional wallet installation link rendered when no wallets are available. */
export type DuskWalletInstallTarget = Readonly<{
  id: string;
  name: string;
  description?: string;
  url: string;
  /** Optional `data:image/...` icon URI. External icon URLs are ignored for privacy. */
  iconDataUrl?: string;
}>;

/** Options for {@link createDuskConnectModal}. */
export type DuskConnectModalOptions = {
  appName?: string;
  closeOnConnect?: boolean;
  theme?: "auto" | "dark" | "light";
  connectOptions?: Omit<ConnectOptions, "providerId">;
  /** Optional install links displayed when no wallets are detected. */
  installTargets?: readonly DuskWalletInstallTarget[];
};

/** Imperative controller returned by {@link createDuskConnectModal}. */
export type DuskConnectModal = Readonly<{
  open: () => void;
  close: () => void;
  destroy: () => void;
  isOpen: () => boolean;
}>;

type UiStatus = "missing" | "disconnected" | "locked" | "connected";

const DEFAULT_INSTALL_TARGETS: readonly DuskWalletInstallTarget[] = Object.freeze([
  Object.freeze({
    id: "dusk-wallet",
    name: "Dusk Wallet",
    description: "Official Dusk browser & web wallet",
    url: "https://dusk.network",
  }),
]);

const STATUS_TEXT: Record<UiStatus, string> = {
  missing: "No wallet found",
  disconnected: "Not connected",
  locked: "Locked",
  connected: "Connected",
};

const PRIMARY_TEXT: Record<UiStatus, string> = {
  missing: "Refresh wallets",
  disconnected: "Connect wallet",
  locked: "Unlock wallet",
  connected: "Disconnect",
};

function deriveStatus(st: DuskWalletState | null): UiStatus {
  if (!st || st.providers.length === 0) return "missing";
  return st.session.status;
}

function networkLabel(st: DuskWalletState | null): string {
  if (!st || st.session.status === "disconnected" || !st.session.network) return "";
  return st.session.network.networkName || st.session.network.chainId;
}

function shortenMiddle(s: string, left = 6, right = 4): string {
  if (!s || s.length <= left + right + 3) return s;
  return `${s.slice(0, left)}…${s.slice(-right)}`;
}

function escapeHtml(s: string): string {
  return String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function safeHref(raw: string): string {
  try {
    const u = new URL(String(raw || "").trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : "";
  } catch {
    return "";
  }
}

function renderIcon(icon: string | undefined, name: string): string {
  const trimmed = String(icon ?? "").trim();
  if (/^data:image\/[a-z0-9.+-]+(?:;[^,]*)?,/i.test(trimmed)) {
    return `<img class="dconnect-provider-icon" src="${escapeHtml(trimmed)}" alt="" />`;
  }
  const initial = String(name || "W").trim().charAt(0).toUpperCase();
  const mark = /^[A-Z0-9]$/.test(initial) ? initial : "W";
  return `<span class="dconnect-provider-mark" aria-hidden="true">${mark}</span>`;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard?.writeText?.(text);
    return true;
  } catch {
    return false;
  }
}

const MODAL_CSS = `
${DCONNECT_UI_BASE_CSS}
.dconnect-overlay{position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;background:var(--dconnect-overlay-bg);backdrop-filter:blur(2px)}
.dconnect-modal{width:min(440px,calc(100vw - 32px));border-radius:var(--dconnect-radius-lg);border:1px solid var(--dconnect-border);box-shadow:var(--dconnect-shadow);overflow:hidden;color:var(--dconnect-foreground);font-family:var(--dconnect-font-sans);background:var(--dconnect-card)}
.dconnect-header{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 20px;border-bottom:1px solid var(--dconnect-border)}
.dconnect-title{margin:0;font-size:15px;font-weight:600}
.dconnect-sub{margin:4px 0 0;font-size:12px;color:var(--dconnect-muted-foreground)}
.dconnect-close{appearance:none;cursor:pointer;border:1px solid transparent;background:transparent;color:var(--dconnect-foreground);width:32px;height:32px;border-radius:var(--dconnect-radius-sm);font-size:18px;line-height:1}
.dconnect-close:hover{background:var(--dconnect-button-hover);border-color:var(--dconnect-border-strong)}
.dconnect-body{padding:16px 20px 20px;display:grid;gap:12px}
.dconnect-row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:8px 0;border-bottom:1px solid var(--dconnect-border);font-size:13px}
.dconnect-lab{font-family:var(--dconnect-font-mono);font-size:10px;letter-spacing:0.14em;text-transform:uppercase;color:var(--dconnect-muted-foreground)}
.dconnect-val{font-family:var(--dconnect-font-mono);font-size:12px;display:inline-flex;align-items:center;gap:8px}
.dconnect-list{display:grid;gap:8px}
.dconnect-item{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;padding:10px 12px;border-radius:var(--dconnect-radius);border:1px solid var(--dconnect-border);background:var(--dconnect-button-bg);color:var(--dconnect-foreground);cursor:pointer;text-decoration:none;text-align:left;font-family:inherit;font-size:13px}
.dconnect-item:hover{background:var(--dconnect-button-hover);border-color:var(--dconnect-border-strong)}
.dconnect-item[aria-pressed="true"]{border-color:var(--dconnect-primary);background:var(--dconnect-accent)}
.dconnect-item-left{display:flex;align-items:center;gap:10px;min-width:0}
.dconnect-provider-icon,.dconnect-provider-mark{width:28px;height:28px;border-radius:6px;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;background:var(--dconnect-provider-icon-bg);color:var(--dconnect-provider-icon-fg);font-weight:600;font-size:12px}
.dconnect-provider-icon{object-fit:contain}
.dconnect-meta{font-size:11px;color:var(--dconnect-muted-foreground)}
.dconnect-primary{width:100%;padding:11px 16px;border-radius:var(--dconnect-radius);border:none;background:var(--dconnect-control-primary-bg);color:var(--dconnect-control-primary-fg);font-weight:600;font-size:13px;cursor:pointer}
.dconnect-primary:hover{background:var(--dconnect-control-primary-hover-bg)}
.dconnect-primary:disabled{opacity:0.5;cursor:not-allowed}
.dconnect-copy{border:1px solid var(--dconnect-border);background:transparent;color:var(--dconnect-foreground);border-radius:var(--dconnect-radius-sm);padding:4px 8px;font-size:11px;cursor:pointer}
.dconnect-msg{margin:0;font-size:12px;color:var(--dconnect-destructive)}
`;

/** Create a lightweight, framework-agnostic wallet picker and session modal. */
export function createDuskConnectModal(
  wallet: DuskWallet,
  options: DuskConnectModalOptions = {}
): DuskConnectModal {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return Object.freeze({ open: () => {}, close: () => {}, destroy: () => {}, isOpen: () => false });
  }

  const closeOnConnect = options.closeOnConnect !== false;
  const installTargets = options.installTargets ?? DEFAULT_INSTALL_TARGETS;
  const titleText = options.appName?.trim()
    ? /^connect\b/i.test(options.appName.trim())
      ? options.appName.trim()
      : `Connect ${options.appName.trim()}`
    : "Connect wallet";

  let host: HTMLDivElement | null = null;
  let shadow: ShadowRoot | null = null;
  let unsub: (() => void) | null = null;
  let openState = false;
  let lastStatus: UiStatus | null = null;
  let errorText = "";
  let copied = false;

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") close();
  };

  function ensureHost(): ShadowRoot {
    if (shadow) return shadow;
    host = document.createElement("div");
    host.dataset.duskConnectModal = "true";
    shadow = host.attachShadow({ mode: "open" });
    document.body.appendChild(host);
    return shadow;
  }

  function render(st: DuskWalletState): void {
    if (!openState) return;
    const status = deriveStatus(st);
    if (closeOnConnect && lastStatus && lastStatus !== "connected" && status === "connected") {
      lastStatus = status;
      close();
      return;
    }
    lastStatus = status;

    const root = ensureHost();
    const themeAttr = options.theme && options.theme !== "auto" ? ` data-theme="${options.theme}"` : "";
    const profile = st.session.status === "connected" ? st.session.profile : null;
    const net = networkLabel(st);

    const providerListHtml =
      st.providers.length > 0
        ? st.providers
            .map((p: DuskProviderInfo) => {
              const selected = st.selectedProvider?.uuid === p.uuid;
              return `<button type="button" class="dconnect-item" data-provider-id="${escapeHtml(p.uuid)}" aria-pressed="${selected}">
                <span class="dconnect-item-left">
                  ${renderIcon(p.icon, p.name)}
                  <span>
                    <div>${escapeHtml(p.name)}</div>
                    <div class="dconnect-meta">${escapeHtml(p.transport)}</div>
                  </span>
                </span>
                <span class="dconnect-meta">${selected ? "Selected" : "Use"}</span>
              </button>`;
            })
            .join("")
        : installTargets
            .map((t) => {
              const href = safeHref(t.url);
              if (!href) return "";
              return `<a class="dconnect-item" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">
                <span class="dconnect-item-left">
                  ${renderIcon(t.iconDataUrl, t.name)}
                  <span>
                    <div>${escapeHtml(t.name)}</div>
                    ${t.description ? `<div class="dconnect-meta">${escapeHtml(t.description)}</div>` : ""}
                  </span>
                </span>
                <span class="dconnect-meta">Install</span>
              </a>`;
            })
            .join("");

    const rowsHtml =
      status === "connected" && profile
        ? `<div class="dconnect-row"><span class="dconnect-lab">Wallet</span><span class="dconnect-val">${escapeHtml(st.selectedProvider?.name ?? "Dusk Wallet")}</span></div>
           ${profile.name ? `<div class="dconnect-row"><span class="dconnect-lab">Name</span><span class="dconnect-val">${escapeHtml(profile.name)}</span></div>` : ""}
           <div class="dconnect-row">
             <span class="dconnect-lab">Account</span>
             <span class="dconnect-val">
               <span>${escapeHtml(shortenMiddle(profile.account))}</span>
               <button type="button" class="dconnect-copy" data-action="copy">${copied ? "Copied" : "Copy"}</button>
             </span>
           </div>
           ${net ? `<div class="dconnect-row"><span class="dconnect-lab">Network</span><span class="dconnect-val">${escapeHtml(net)}</span></div>` : ""}`
        : "";

    const primaryDisabled =
      (status === "disconnected" || status === "locked") && !st.selectedProvider && st.providers.length > 1;

    root.innerHTML = `<style>${MODAL_CSS}</style>
      <div class="dconnect-overlay"${themeAttr} role="dialog" aria-modal="true" aria-label="${escapeHtml(titleText)}">
        <div class="dconnect-modal">
          <div class="dconnect-header">
            <div>
              <h2 class="dconnect-title">${escapeHtml(titleText)}</h2>
              <p class="dconnect-sub">${escapeHtml(STATUS_TEXT[status])}</p>
            </div>
            <button type="button" class="dconnect-close" data-action="close" aria-label="Close">&times;</button>
          </div>
          <div class="dconnect-body">
            ${rowsHtml}
            <div class="dconnect-list">${providerListHtml}</div>
            ${errorText ? `<p class="dconnect-msg" role="alert">${escapeHtml(errorText)}</p>` : ""}
            <button type="button" class="dconnect-primary" data-action="primary"${primaryDisabled ? " disabled" : ""}>
              ${escapeHtml(PRIMARY_TEXT[status])}
            </button>
          </div>
        </div>
      </div>`;

    root.querySelector(".dconnect-overlay")?.addEventListener("click", (ev) => {
      if (ev.target === ev.currentTarget) close();
    });
    root.querySelector('[data-action="close"]')?.addEventListener("click", () => close());
    root.querySelector('[data-action="copy"]')?.addEventListener("click", async () => {
      if (!profile) return;
      copied = await copyToClipboard(profile.account);
      render(wallet.state);
      if (copied) {
        setTimeout(() => {
          copied = false;
          if (openState) render(wallet.state);
        }, 1500);
      }
    });

    for (const btn of Array.from(root.querySelectorAll<HTMLButtonElement>("[data-provider-id]"))) {
      btn.addEventListener("click", () => {
        const providerId = btn.dataset.providerId;
        if (!providerId) return;
        errorText = "";
        // Connect in the same synchronous user click gesture (works for both extension and web popup).
        void wallet
          .connect({ ...options.connectOptions, providerId })
          .then(() => {
            if (
              closeOnConnect &&
              openState &&
              wallet.state.selectedProvider?.uuid === providerId &&
              deriveStatus(wallet.state) === "connected"
            ) {
              close();
            }
          })
          .catch((err) => {
            errorText =
              isDuskError(err, "user_rejected") || isDuskError(err, "popup_blocked_cancelled")
                ? "Connection cancelled."
                : err instanceof Error
                  ? err.message
                  : "Connection failed.";
            if (openState) render(wallet.state);
          });
      });
    }

    root.querySelector('[data-action="primary"]')?.addEventListener("click", () => {
      errorText = "";
      if (status === "missing") {
        wallet.discoverProviders();
        return;
      }
      if (status === "connected") {
        void wallet.disconnect().catch((err) => {
          errorText = err instanceof Error ? err.message : "Disconnect failed.";
          if (openState) render(wallet.state);
        });
        return;
      }
      void wallet.connect(options.connectOptions).catch((err) => {
        errorText =
          isDuskError(err, "user_rejected") || isDuskError(err, "popup_blocked_cancelled")
            ? "Connection cancelled."
            : err instanceof Error
              ? err.message
              : "Connection failed.";
        if (openState) render(wallet.state);
      });
    });
  }

  function open(): void {
    if (openState) return;
    openState = true;
    errorText = "";
    lastStatus = deriveStatus(wallet.state);
    wallet.discoverProviders();
    window.addEventListener("keydown", onKeyDown);
    unsub = wallet.subscribe((st) => render(st));
  }

  function close(): void {
    if (!openState) return;
    openState = false;
    window.removeEventListener("keydown", onKeyDown);
    unsub?.();
    unsub = null;
    if (shadow) shadow.innerHTML = "";
  }

  function destroy(): void {
    close();
    host?.remove();
    host = null;
    shadow = null;
  }

  return Object.freeze({ open, close, destroy, isOpen: () => openState });
}
