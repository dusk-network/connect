import type {
  AccountId,
  BalanceResult,
  ByteLike,
  ChainId,
  ConnectOptions,
  DuskProfile,
  DuskProvider,
  DuskProviderCapabilities,
  DuskProviderDetail,
  DuskProviderEventMap,
  DuskProviderInfo,
  DuskWalletState,
  GasPriceResult,
  Address,
  RequestShieldedAddressParams,
  RequestShieldedAddressResponse,
  SendTransactionParams,
  SignAuthParams,
  SignAuthResult,
  SignMessageResult,
  SwitchChainParams,
  WatchAssetParams,
  TxResult,
} from "./types.js";

import {
  DuskSdkError,
  DuskWalletDisconnectedError,
  DuskWalletNotInstalledError,
  DuskWalletOutcomeUnknownError,
  DuskWalletProviderChangedError,
  DuskWalletProviderNotFoundError,
  DuskWalletProviderSelectionError,
  DuskWalletRequestTimeoutError,
  DuskWalletUnauthorizedError,
  DuskWalletUnsupportedMethodError,
  DuskWalletUserRejectedError,
  ERROR_CODES,
  normalizeError,
  type RpcErrorLike,
} from "./errors.js";

import {
  DUSK_SELECTED_PROVIDER_STORAGE_KEY,
  isDuskProvider,
  isDuskProviderDetail,
  normalizeDuskProviderDetail,
  registerDiscoveredProvider,
  requestDuskProviders,
  subscribeDuskProviders,
  waitForDuskProviders,
  type RequestDuskProvidersOptions,
  type WaitForDuskProvidersOptions,
} from "./discovery.js";

import { normalizeContractId0x } from "./internal/contractId.js";
import { normalizeBaseUrl, normalizeDuskName, normalizeNodeUrl } from "./internal/normalize.js";
import { bytesToHex, toBytes } from "./bytes.js";
import { type PrepareFromGestureOptions } from "./popup/provider.js";

/** Provider discovery wait options used by {@link DuskWallet}. */
export type WaitForProviderOptions = WaitForDuskProvidersOptions;

/** Options for constructing a {@link DuskWallet} wrapper. */
export type DuskWalletOptions = {
  /** Provide a provider explicitly (useful for tests or custom integrations). */
  provider?: DuskProvider | null;

  /** Metadata for an explicitly provided provider. */
  providerInfo?: DuskProviderInfo | null;

  /**
   * Additional first-class wallet providers (e.g., standalone Dusk Web Wallet from
   * {@link createWebPopupProviderDetail}, or a mobile relay/QR provider) always registered
   * alongside discovered browser extensions so users can choose between them.
   */
  providers?: readonly DuskProviderDetail[] | null;

  /**
   * @deprecated Use `providers` to expose non-extension transports (such as Dusk Web Wallet
   * or mobile wallets) alongside installed extensions. Kept for backwards compatibility:
   * activates only when neither extensions nor `providers` are present, and never persists
   * into `rememberLastUsedProvider`.
   */
  fallbackProvider?: DuskProviderDetail | null;

  /** Preferred current-page provider UUID; an unmatched ID requires explicit selection. */
  preferredProviderId?: string | null;

  /** If no provider is selected synchronously, wait briefly for discovery. Default: true. */
  waitForProvider?: boolean;

  /** Discovery polling options (only used if `waitForProvider !== false`). */
  providerWaitOptions?: WaitForProviderOptions;

  /** Immediately fetch `dusk_chainId` and `dusk_profiles` on init. Default: true. */
  autoRefresh?: boolean;

  /** Deadline for capabilities, chain, profiles, balance and gas reads. Positive integer ms; default: 10_000. */
  providerReadTimeoutMs?: number;

  /** Remember the selected product's rdns; restore only a unique match. Default: true. */
  rememberLastUsedProvider?: boolean;

  /** localStorage key used for provider persistence. */
  providerStorageKey?: string;
};

/** Subscriber callback invoked when wallet state changes. */
export type DuskWalletSubscriber = (state: DuskWalletState) => void;

const EMPTY_PROVIDERS: DuskProviderInfo[] = [];
const PROVIDER_READ_METHODS = new Set([
  "dusk_getCapabilities", "dusk_chainId", "dusk_profiles", "dusk_getPublicBalance", "dusk_estimateGas",
]);

const initialState = (installed: boolean): DuskWalletState => ({
  installed,
  providerId: null,
  providerInfo: null,
  availableProviders: EMPTY_PROVIDERS,
  preferredProviderMissing: false,
  authorized: false,
  accounts: [],
  profiles: [],
  chainId: null,
  selectedAddress: null,
  selectedProfile: null,
  node: null,
  capabilities: null,
  lastUpdated: Date.now(),
});

function cloneProviderInfo(info: DuskProviderInfo): DuskProviderInfo {
  return {
    uuid: info.uuid,
    name: info.name,
    icon: info.icon,
    rdns: info.rdns,
    ...(info.transport ? { transport: info.transport } : {}),
  };
}

function cloneState(st: DuskWalletState): DuskWalletState {
  return {
    ...st,
    providerInfo: st.providerInfo ? cloneProviderInfo(st.providerInfo) : null,
    availableProviders: st.availableProviders.map(cloneProviderInfo),
    accounts: [...st.accounts],
    profiles: st.profiles.map((profile) => ({ ...profile })),
    selectedProfile: st.selectedProfile ? { ...st.selectedProfile } : null,
    node: st.node ? { ...st.node } : null,
  };
}

function shallowArrayEq(a: readonly unknown[], b: readonly unknown[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function providerInfoEq(a: DuskProviderInfo | null, b: DuskProviderInfo | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.uuid === b.uuid && a.name === b.name && a.icon === b.icon && a.rdns === b.rdns && a.transport === b.transport;
}

function providerInfoArrayEq(a: readonly DuskProviderInfo[], b: readonly DuskProviderInfo[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!providerInfoEq(a[i] ?? null, b[i] ?? null)) return false;
  }
  return true;
}

function isOutcomeUnknownError(err: unknown): boolean {
  if (err instanceof DuskWalletOutcomeUnknownError) return true;
  const e = normalizeError(err);
  return (
    e.code === ERROR_CODES.DISCONNECTED &&
    typeof e.data === "object" &&
    e.data !== null &&
    (e.data as { reason?: unknown }).reason === "outcome_unknown"
  );
}

function translateProviderError(err: unknown): RpcErrorLike {
  const e = normalizeError(err);
  const meta = e.data !== undefined ? { data: e.data } : undefined;
  switch (e.code) {
    case ERROR_CODES.UNSUPPORTED:
      return new DuskWalletUnsupportedMethodError(e.message, meta);
    case ERROR_CODES.DISCONNECTED:
      if (isOutcomeUnknownError(e)) {
        return new DuskWalletOutcomeUnknownError(e.message, meta);
      }
      return new DuskWalletDisconnectedError(e.message, meta);
    case ERROR_CODES.UNAUTHORIZED:
      return new DuskWalletUnauthorizedError(e.message, meta);
    case ERROR_CODES.USER_REJECTED:
      return new DuskWalletUserRejectedError(e.message, meta);
    default:
      return e;
  }
}

/**
 * Wrapper around a discovered Dusk provider with a small reactive state store.
 */
export class DuskWallet {
  private _provider: DuskProvider | null = null;
  private _state: DuskWalletState = initialState(false);
  private _subs = new Set<DuskWalletSubscriber>();
  private _providers = new Map<string, DuskProviderDetail>();
  private _boundProvider: DuskProvider | null = null;
  private _boundEvents: Array<[keyof DuskProviderEventMap, (payload: any) => void]> = [];
  private _destroyed = false;
  private _readyPromise: Promise<void>;
  private readonly _providerReadTimeoutMs: number;
  private readonly _autoRefresh: boolean;
  private _stopDiscovery: (() => void) | null = null;
  private readonly _explicitProvider: boolean;
  private readonly _initialExplicitProvider: DuskProvider | null = null;
  private readonly _configuredDetails: DuskProviderDetail[] = [];
  private readonly _configuredIds = new Set<string>();
  private _configuredAutoSelected = false;
  private readonly _fallbackProvider: DuskProviderDetail | null = null;
  private _fallbackManuallySelected = false;
  private _interactiveInFlight = 0;
  private _suppressAutoReconnect = false;
  private _preparedGestureProvider: DuskProvider | null = null;
  private _preparedGestureEpoch = 0;
  private _notifyGen = 0;
  private _reconnectWatchCleanups = new Set<() => void>();
  private _capWaitCancelers = new Set<() => void>();
  private _disconnectedProviders = new WeakSet<DuskProvider>();
  private _disconnectingProviders = new WeakMap<DuskProvider, number>();
  private _providerGrantEpoch = new WeakMap<DuskProvider, number>();
  private _extensionProbes = new WeakMap<
    DuskProvider,
    Promise<{ profiles: DuskProfile[] | null; authorized: boolean; error: unknown | null }>
  >();
  private _rememberLastUsed = true;
  private _providerStorageKey = DUSK_SELECTED_PROVIDER_STORAGE_KEY;
  private _preferredProviderId: string | null = null;
  private _preferredProviderRdns: string | null = null;
  private _readySettled = false;
  private _selectionEpoch = 0;
  private _sessionEpoch = 0;
  private _profilesEpoch = 0;
  private _networkEpoch = 0;
  private _networkSwitchEpoch = 0;
  private _knownChain = "";
  private _knownNode = "";
  private _refreshing: {
    provider: DuskProvider;
    epoch: number;
    sessionEpoch: number;
    profilesEpoch: number;
    networkEpoch: number;
    promise: Promise<{ state: DuskWalletState; profilesEpoch: number }>;
  } | null = null;
  private _appEventHandlers = new Map<keyof DuskProviderEventMap, Set<(payload: any) => void>>();

  private _profilesFrom(value: unknown): DuskProfile[] {
    if (!Array.isArray(value)) return [];
    return value
      .map((item, index) => {
        if (!item || typeof item !== "object") return null;
        const raw = item as Partial<DuskProfile>;
        const account = typeof raw.account === "string" ? raw.account.trim() : "";
        if (!account) return null;
        const shieldedAddress =
          typeof raw.shieldedAddress === "string" && raw.shieldedAddress.trim()
            ? raw.shieldedAddress.trim()
            : undefined;
        // Unlike the profile id, a name never carries over from an earlier profile.
        const name = normalizeDuskName(raw.name);
        const previous = this._state.profiles.find((profile) => profile.account === account);
        return {
          profileId:
            typeof raw.profileId === "string" && raw.profileId.trim()
              ? raw.profileId.trim()
              : (previous?.profileId ?? `profile:${index}`),
          account,
          ...(shieldedAddress ? { shieldedAddress } : {}),
          ...(name ? { name } : {}),
        };
      })
      .filter(Boolean) as DuskProfile[];
  }

  private _setProfiles(value: unknown, opts: { notify?: boolean } = {}) {
    const profiles = this._state.authorized ? this._profilesFrom(value) : [];
    const accounts = profiles.map((profile) => profile.account);
    const selectedProfile = profiles[0] ?? null;
    const selectedAddress = accounts[0] ?? null;
    const sameProfiles = JSON.stringify(this._state.profiles) === JSON.stringify(profiles);
    const sameAccounts = shallowArrayEq(this._state.accounts, accounts);
    const sameSelectedProfile =
      JSON.stringify(this._state.selectedProfile ?? null) === JSON.stringify(selectedProfile ?? null);
    if (sameProfiles && sameAccounts && sameSelectedProfile && this._state.selectedAddress === selectedAddress) return;
    this._patch(
      {
        profiles,
        accounts,
        selectedProfile,
        selectedAddress,
      },
      opts
    );
  }

  private _setDisconnected() {
    if (
      !this._state.authorized &&
      this._state.accounts.length === 0 &&
      this._state.profiles.length === 0 &&
      this._state.selectedAddress === null &&
      this._state.selectedProfile === null
    )
      return;
    this._patch({ authorized: false, accounts: [], profiles: [], selectedAddress: null, selectedProfile: null });
  }

  private _hydrateFromProvider(p: DuskProvider, opts: { notify?: boolean } = {}) {
    const authorized = p.isAuthorized === true;
    this._patch(
      {
        installed: this._providers.size > 0 || Boolean(this._provider),
        chainId: p.chainId ?? this._state.chainId,
        authorized,
      },
      { notify: false }
    );
    if (!authorized) {
      this._setProfiles([], { notify: false });
    } else if (Array.isArray(p.profiles)) {
      this._setProfiles(p.profiles, { notify: false });
    }
    if (opts.notify !== false) this._notify();
  }

  private _onConnect = () => {
    if (!this._provider) return;
    if (this._provider.isAuthorized === true && !(this._disconnectingProviders.get(this._provider) ?? 0)) {
      this._disconnectedProviders.delete(this._provider);
    }
    // The event is a hint, not a permission grant or authoritative chain snapshot.
    this._hydrateFromProvider(this._provider, { notify: false });
    this._notify();
    void this.refresh().catch(() => {});
  };

  private _onDisconnect = (_payload: DuskProviderEventMap["disconnect"]) => {
    this._suppressAutoReconnect = true;
    if (this._provider) this._disconnectedProviders.add(this._provider);
    this._clearReconnectWatchers();
    this._sessionEpoch++;
    if (this._preparedGestureProvider === this._provider) {
      this._preparedGestureProvider = null;
    }
    this._setDisconnected();
  };

  private _onProfilesChanged = (profiles: DuskProviderEventMap["profilesChanged"]) => {
    // A locked provider may clear profiles without revoking site permission.
    if (
      Array.isArray(profiles) && profiles.length === 0 &&
      (this._state.authorized || this._provider?.isAuthorized === true)
    ) {
      this._sessionEpoch++;
    }
    if (
      !this._state.authorized &&
      this._provider &&
      this._provider.isAuthorized === true &&
      !(this._disconnectingProviders.get(this._provider) ?? 0)
    ) {
      this._disconnectedProviders.delete(this._provider);
      this._patch({ authorized: true }, { notify: false });
      this._setProfiles(profiles, { notify: false });
      this._notify();
      return;
    }
    this._setProfiles(profiles);
  };

  private _onChainChanged = (chainId: DuskProviderEventMap["chainChanged"]) => {
    if (typeof chainId === "string" && chainId !== this._state.chainId) {
      this._patch({ chainId });
    }
  };

  private _onNodeChanged = (payload: DuskProviderEventMap["duskNodeChanged"]) => {
    if (payload && typeof payload === "object") {
      this._patch({ node: payload as any, chainId: (payload as any).chainId ?? this._state.chainId });
    }
  };

  private _events: Array<[keyof DuskProviderEventMap, (payload: any) => void]> = [
    ["connect", this._onConnect],
    ["disconnect", this._onDisconnect],
    ["profilesChanged", this._onProfilesChanged],
    ["chainChanged", this._onChainChanged],
    ["duskNodeChanged", this._onNodeChanged],
  ];

  constructor(opts: DuskWalletOptions = {}) {
    this._providerReadTimeoutMs = opts.providerReadTimeoutMs === undefined ? 10_000 : opts.providerReadTimeoutMs;
    if (!Number.isInteger(this._providerReadTimeoutMs) || this._providerReadTimeoutMs <= 0 || this._providerReadTimeoutMs > 2_147_483_647) {
      throw new TypeError("providerReadTimeoutMs must be an integer between 1 and 2147483647");
    }
    const autoRefresh = opts.autoRefresh !== false;
    this._autoRefresh = autoRefresh;
    const explicitProvider = Boolean(opts.provider);
    this._explicitProvider = explicitProvider;
    this._initialExplicitProvider = opts.provider && isDuskProvider(opts.provider) ? opts.provider : null;
    if (Array.isArray(opts.providers)) {
      const seenConfigured = new Set<string>();
      for (const entry of opts.providers) {
        if (!isDuskProviderDetail(entry)) continue;
        const normalized = normalizeDuskProviderDetail(entry);
        if (!normalized.info.transport) normalized.info.transport = "custom";
        if (seenConfigured.has(normalized.info.uuid)) continue;
        seenConfigured.add(normalized.info.uuid);
        this._configuredDetails.push(normalized);
      }
    }
    this._fallbackProvider =
      this._configuredDetails.length === 0 && opts.fallbackProvider && isDuskProviderDetail(opts.fallbackProvider)
        ? normalizeDuskProviderDetail(opts.fallbackProvider)
        : null;
    this._rememberLastUsed = opts.rememberLastUsedProvider !== false;
    this._providerStorageKey = opts.providerStorageKey || DUSK_SELECTED_PROVIDER_STORAGE_KEY;
    this._preferredProviderId = (opts.preferredProviderId && String(opts.preferredProviderId).trim()) || null;
    if (!this._explicitProvider && !this._preferredProviderId && this._rememberLastUsed) {
      const stored = this._readStoredProvider();
      this._preferredProviderId = stored?.uuid ?? null;
      this._preferredProviderRdns = stored?.rdns ?? null;
    }

    this._state = initialState(false);
    // Register before subscribing: its initial request elicits synchronous announcements.
    if (this._initialExplicitProvider) {
      this._provider = this._initialExplicitProvider;
      this._registerExplicitProvider(this._initialExplicitProvider, opts.providerInfo ?? null, { notify: false, persist: false });
    }

    // Configured providers (e.g. web wallet / mobile relay) are available immediately from
    // construction; only automatic selection waits for extension discovery to settle.
    for (const detail of this._configuredDetails) {
      if (this._registerDiscoveredProvider(detail, { notify: false })) {
        this._configuredIds.add(detail.info.uuid);
      }
    }

    this._stopDiscovery = subscribeDuskProviders((detail) => {
      if (this._configuredIds.has(detail.info.uuid)) return;
      if (!this._registerDiscoveredProvider(detail, { notify: false })) return;
      if (this._maybePromoteFromFallback()) return;
      if (this._maybeReleaseConfiguredAutoSelection()) return;
      if (this._readySettled && !this._provider && !this._explicitProvider) {
        this._autoSelectDiscoveredProvider({ notify: false });
        if (this._provider) {
          this._notify();
          if (autoRefresh) {
            void this._refresh().catch(() => {});
          }
          return;
        }
        if (autoRefresh && !this._preferredProviderId && !this._preferredProviderRdns) {
          void this._maybeReconnectSingleAuthorizedExtension({ notify: true, refresh: true });
        }
      }
      this._notify();
    });

    this._readyPromise = (async () => {
      let preloadedProfiles:
        | { provider: DuskProvider; profiles: DuskProfile[]; epoch: number; sessionEpoch: number; profilesEpoch: number }
        | undefined;
      if (!this._provider) {
        const details =
          opts.waitForProvider !== false
            ? await waitForDuskProviders(opts.providerWaitOptions)
            : await requestDuskProviders({ timeoutMs: 0 });

        if (this._destroyed) return;
        for (const detail of details) {
          if (this._configuredIds.has(detail.info.uuid)) continue;
          this._registerDiscoveredProvider(detail, { notify: false });
        }

        this._autoSelectDiscoveredProvider({ notify: false });

        if (autoRefresh && !this._provider && !this._preferredProviderId && !this._preferredProviderRdns) {
          const reconnected = await this._maybeReconnectSingleAuthorizedExtension({
            notify: false,
            refresh: false,
          });
          if (this._destroyed) return;
          if (reconnected) preloadedProfiles = reconnected;
        }

        if (!this._provider && this._providers.size === 0 && this._fallbackProvider) {
          this._registerDiscoveredProvider(this._fallbackProvider, { notify: false });
          const fallback = this._providers.get(this._fallbackProvider.info.uuid);
          // Respect unmatched explicit preferredProviderId or saved product preference:
          // keep fallback available for explicit selection without overriding user preference.
          const hasPreference = Boolean(this._preferredProviderId || this._preferredProviderRdns);
          if (fallback && !hasPreference) {
            this._applySelectedProvider(fallback, { notify: false, persist: false });
          }
        }
      }

      if (this._destroyed) return;
      const hadProviderBeforeRefresh = Boolean(this._provider);
      if (this._provider) {
        this._bindProviderEvents();
        this._hydrateFromProvider(this._provider, { notify: false });
        if (autoRefresh) {
          await this._refresh(preloadedProfiles).catch(error => {
            if (error instanceof DuskWalletRequestTimeoutError) throw error;
          });
        }
      }
      if (this._destroyed) return;
      if (
        hadProviderBeforeRefresh &&
        !this._provider &&
        autoRefresh &&
        !explicitProvider &&
        !this._preferredProviderId &&
        !this._preferredProviderRdns
      ) {
        const reconnected = await this._maybeReconnectSingleAuthorizedExtension({
          notify: false,
          refresh: false,
        });
        if (this._destroyed) return;
        if (this._provider) {
          this._bindProviderEvents();
          this._hydrateFromProvider(this._provider, { notify: false });
          await this._refresh(reconnected ?? undefined).catch(error => {
            if (error instanceof DuskWalletRequestTimeoutError) throw error;
          });
        }
      }
      if (!this._provider) {
        this._syncAvailableProviders({ notify: false });
      }
    })().finally(() => {
      this._readySettled = true;
      this._state = {
        ...this._state,
        preferredProviderMissing: this._isPreferredProviderMissing(this._state.availableProviders.length),
      };
      this._notify();
    });
    // Initialization starts eagerly; keep its rejection observable through ready()
    // without an unhandled rejection when the application has not awaited it yet.
    void this._readyPromise.catch(() => {});
  }

  private _transportOrder(detail: DuskProviderDetail): number {
    const transport = detail.info.transport ?? "extension";
    switch (transport) {
      case "extension":
        return 0;
      case "web":
        return 1;
      case "mobile":
        return 2;
      default:
        return 3;
    }
  }

  private _availableProviderInfos(): DuskProviderInfo[] {
    return [...this._providers.values()]
      .sort((a, b) => this._transportOrder(a) - this._transportOrder(b) || a.info.name.localeCompare(b.info.name))
      .map((detail) => cloneProviderInfo(detail.info));
  }

  private _syncAvailableProviders(opts: { notify?: boolean } = {}) {
    const availableProviders = this._availableProviderInfos();
    const installed = availableProviders.length > 0 || Boolean(this._provider);
    const changed =
      installed !== this._state.installed || !providerInfoArrayEq(this._state.availableProviders, availableProviders);
    if (!changed) return;
    this._patch({ installed, availableProviders }, opts);
  }

  private _registerExplicitProvider(
    provider: DuskProvider,
    providerInfo: DuskProviderInfo | null,
    opts: { notify?: boolean; persist?: boolean } = {}
  ) {
    if (providerInfo?.uuid) {
      registerDiscoveredProvider(this._providers, { info: cloneProviderInfo(providerInfo), provider });
      const detail = this._providers.get(providerInfo.uuid)!;
      this._applySelectedProvider(detail, opts);
      this._syncAvailableProviders({ notify: false });
      return;
    }

    this._provider = provider;
    this._patch(
      {
        installed: true,
        providerId: null,
        providerInfo: null,
        availableProviders: this._availableProviderInfos(),
        authorized: false,
        accounts: [],
        profiles: [],
        selectedAddress: null,
        selectedProfile: null,
        chainId: provider.chainId ?? null,
        node: null,
        capabilities: null,
      },
      { notify: false }
    );
    this._hydrateFromProvider(provider, { notify: false });
    this._syncAvailableProviders({ notify: false });
    if (opts.notify !== false) this._notify();
  }

  private _registerDiscoveredProvider(detail: DuskProviderDetail, opts: { notify?: boolean } = {}): boolean {
    if (!registerDiscoveredProvider(this._providers, detail)) return false;
    if (!this._provider && this._reconnectWatchCleanups.size > 0 && this._providers.size - this._configuredIds.size > 1) {
      this._clearReconnectWatchers();
    }
    const retained = this._providers.get(detail.info.uuid)!;
    if (retained.provider === this._provider && !this._state.providerInfo) {
      this._patch(
        { providerId: retained.info.uuid, providerInfo: cloneProviderInfo(retained.info) },
        { notify: false }
      );
    }
    this._syncAvailableProviders({ notify: false });

    if (opts.notify !== false) this._notify();
    return true;
  }

  private _readStoredProvider(): { uuid?: string; rdns?: string } | null {
    try {
      if (typeof localStorage === "undefined") return null;
      const value = localStorage.getItem(this._providerStorageKey)?.trim();
      if (!value) return null;
      try {
        const stored = JSON.parse(value);
        if (stored?.version === 1 && typeof stored.rdns === "string" && stored.rdns.trim()) {
          return { rdns: stored.rdns.trim().toLowerCase() };
        }
      } catch {
        // Not a structured preference; preserve the legacy raw ID below.
      }
      return { uuid: value };
    } catch {
      // Unavailable storage must not prevent discovery.
    }
    return null;
  }

  private _writeStoredProvider(info: DuskProviderInfo | null) {
    if (!this._rememberLastUsed) return;
    try {
      if (typeof localStorage === "undefined") return;
      if (info?.rdns) localStorage.setItem(this._providerStorageKey,
        JSON.stringify({ version: 1, rdns: info.rdns.trim().toLowerCase() }));
      else localStorage.removeItem(this._providerStorageKey);
    } catch {
      // ignore
    }
  }

  private _applySelectedProvider(
    detail: DuskProviderDetail | null,
    opts: { notify?: boolean; persist?: boolean } = {}
  ) {
    const nextProvider = detail?.provider ?? null;
    const nextInfo = detail ? cloneProviderInfo(detail.info) : null;
    const nextProviderId = nextInfo?.uuid ?? null;
    const sameProvider = this._provider === nextProvider;
    const sameInfo = providerInfoEq(this._state.providerInfo, nextInfo);

    if (!sameProvider) {
      this._clearReconnectWatchers();
      this._unbindProviderEvents();
      if (this._preparedGestureProvider !== nextProvider) {
        this._preparedGestureProvider = null;
      }
      this._provider = nextProvider;
      this._selectionEpoch++;
      this._knownChain = this._knownNode = ""; // A new provider's first reports aren't switches.
      if (this._provider) this._bindProviderEvents();
    }

    this._patch(
      sameProvider
        ? {
            installed: this._providers.size > 0 || Boolean(nextProvider),
            providerId: nextProviderId,
            providerInfo: nextInfo,
            availableProviders: this._availableProviderInfos(),
          }
        : {
            installed: this._providers.size > 0 || Boolean(nextProvider),
            providerId: nextProviderId,
            providerInfo: nextInfo,
            authorized: false,
            accounts: [],
            profiles: [],
            selectedAddress: null,
            selectedProfile: null,
            chainId: null, // Hydrate only after clearing the previous provider's chain.
            node: null,
            capabilities: null,
            availableProviders: this._availableProviderInfos(),
          },
      { notify: false }
    );

    if (nextProvider && !sameProvider) {
      this._hydrateFromProvider(nextProvider, { notify: false });
    }

    if (opts.persist !== false) {
      this._preferredProviderId = nextProviderId;
      this._preferredProviderRdns = null;
      this._writeStoredProvider(nextInfo);
    }

    if (opts.notify !== false && (!sameProvider || !sameInfo)) {
      this._notify();
    }
  }

  private _autoSelectDiscoveredProvider(opts: { notify?: boolean } = {}) {
    if (this._explicitProvider || this._provider) return;
    const providers = [...this._providers.values()];

    if (this._preferredProviderId || this._preferredProviderRdns) {
      const matches = providers.filter(detail => detail.info.rdns === this._preferredProviderRdns);
      const preferred = this._preferredProviderId
        ? this._providers.get(this._preferredProviderId)
        : matches.length === 1 ? matches[0] : undefined;
      if (preferred) {
        const applyOpts: { notify?: boolean; persist?: boolean } = { persist: false };
        if (opts.notify !== undefined) applyOpts.notify = opts.notify;
        this._applySelectedProvider(preferred, applyOpts);
      }
      return; // Never substitute another provider for an unmatched preference.
    }

    if (this._providers.size === 1) {
      const only = [...this._providers.values()][0] ?? null;
      if (only) {
        const applyOpts: { notify?: boolean; persist?: boolean } = { persist: false };
        if (opts.notify !== undefined) applyOpts.notify = opts.notify;
        this._configuredAutoSelected = this._configuredIds.has(only.info.uuid);
        this._applySelectedProvider(only, applyOpts);
      }
    }
  }

  private _clearReconnectWatchers(): void {
    for (const cleanup of [...this._reconnectWatchCleanups]) {
      this._reconnectWatchCleanups.delete(cleanup);
      try {
        cleanup();
      } catch {
        // ignore
      }
    }
  }

  private _clearCapWaitCancelers(): void {
    for (const cancel of [...this._capWaitCancelers]) {
      this._capWaitCancelers.delete(cancel);
      try {
        cancel();
      } catch {
        // ignore
      }
    }
  }

  private _isTrustedGestureProvider(provider: DuskProvider, providerId?: string | null): boolean {
    if (providerId && this._configuredIds.has(providerId)) return true;
    for (const id of this._configuredIds) {
      if (this._providers.get(id)?.provider === provider) return true;
    }
    if (this._fallbackProvider !== null && this._fallbackProvider.provider === provider) return true;
    if (this._initialExplicitProvider !== null && this._initialExplicitProvider === provider) return true;
    return false;
  }

  private _isProviderBusyOrPrepared(provider: DuskProvider): boolean {
    if (this._interactiveInFlight > 0) return true;
    const busy = (provider as DuskProvider & { isBusy?: unknown }).isBusy;
    if (typeof busy === "boolean") return busy;
    return this._preparedGestureProvider === provider;
  }

  private _hasActiveConfiguredGesture(): boolean {
    if (this._preparedGestureProvider !== null) return true;
    for (const id of this._configuredIds) {
      const p = this._providers.get(id)?.provider;
      if (p && (p as DuskProvider & { isBusy?: unknown }).isBusy === true) return true;
    }
    return false;
  }

  private _canReconnectExtension(candidate: DuskProviderDetail): boolean {
    if (
      this._destroyed ||
      this._explicitProvider ||
      this._provider ||
      this._configuredIds.size === 0 ||
      this._preferredProviderId ||
      this._preferredProviderRdns ||
      this._suppressAutoReconnect ||
      this._hasActiveConfiguredGesture()
    ) {
      return false;
    }
    const discovered = [...this._providers.values()].filter((d) => !this._configuredIds.has(d.info.uuid));
    return discovered.length === 1 && discovered[0]?.info.uuid === candidate.info.uuid;
  }

  private _probeExtensionAuthorization(
    candidate: DuskProviderDetail
  ): Promise<{ profiles: DuskProfile[] | null; authorized: boolean; error: unknown | null }> {
    const existing = this._extensionProbes.get(candidate.provider);
    if (existing) return existing;

    const probe = this._requestProvider<DuskProfile[]>(candidate.provider, "dusk_profiles")
      .then((raw) => {
        const profiles = Array.isArray(raw) ? raw : [];
        return {
          profiles,
          authorized: profiles.length > 0 || candidate.provider.isAuthorized === true,
          error: null as unknown | null,
        };
      })
      .catch((error: unknown) => ({
        profiles: null as DuskProfile[] | null,
        authorized: candidate.provider.isAuthorized === true,
        error,
      }))
      .finally(() => {
        if (this._extensionProbes.get(candidate.provider) === probe) {
          this._extensionProbes.delete(candidate.provider);
        }
      });

    this._extensionProbes.set(candidate.provider, probe);
    return probe;
  }

  private _watchDelayedExtensionAuth(candidate: DuskProviderDetail, forceWatch = false): void {
    if ((!this._autoRefresh && !forceWatch) || this._destroyed || !this._canReconnectExtension(candidate)) return;
    this._clearReconnectWatchers();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      try {
        candidate.provider.off("connect", onConnect);
      } catch {
        // ignore
      }
      this._reconnectWatchCleanups.delete(cleanup);
    };
    const adoptFresh = () => {
      cleanup();
      if (!this._canReconnectExtension(candidate)) return;
      if (candidate.provider.isAuthorized !== true) return;
      this._configuredAutoSelected = false;
      this._applySelectedProvider(candidate, { notify: false, persist: false });
      const epoch = this._selectionEpoch;
      const sessionEpoch = this._sessionEpoch;
      this._notify();
      if (
        this._destroyed ||
        this._provider !== candidate.provider ||
        this._selectionEpoch !== epoch ||
        this._sessionEpoch !== sessionEpoch
      ) {
        return;
      }
      if (this._autoRefresh || forceWatch) {
        void this._refresh().catch(() => {});
      }
    };
    const onConnect = () => {
      adoptFresh();
    };
    try {
      candidate.provider.on("connect", onConnect);
    } catch {
      // ignore providers without working event registration
    }
    // Bounded zero-RPC backoff catches real inpage.js DUSK_PROVIDER_STATE hydration
    // (which sets isAuthorized silently and suppresses the subsequent "connect" event).
    const delays = [50, 100, 200, 400, 800];
    let step = 0;
    const poll = () => {
      if (settled) return;
      if (candidate.provider.isAuthorized === true) {
        adoptFresh();
        return;
      }
      if (!this._canReconnectExtension(candidate)) {
        cleanup();
        return;
      }
      if (step >= delays.length) {
        timer = undefined;
        return;
      }
      timer = setTimeout(poll, delays[step++]!);
    };
    timer = setTimeout(poll, delays[step++]!);
    this._reconnectWatchCleanups.add(cleanup);
  }

  private _isDiscoveredExtensionProvider(p: DuskProvider): boolean {
    for (const [id, detail] of this._providers) {
      if (detail.provider === p) {
        return !this._configuredIds.has(id) && this._fallbackProvider?.provider !== p;
      }
    }
    return false;
  }

  private _watchSelectedExtensionAuth(p: DuskProvider, epoch: number, sessionEpoch: number): void {
    if (
      this._destroyed ||
      this._suppressAutoReconnect ||
      this._disconnectedProviders.has(p) ||
      this._provider !== p ||
      this._selectionEpoch !== epoch ||
      this._sessionEpoch !== sessionEpoch ||
      p.isAuthorized === true ||
      !this._isDiscoveredExtensionProvider(p)
    ) {
      return;
    }
    this._clearReconnectWatchers();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      this._reconnectWatchCleanups.delete(cleanup);
    };
    const isStillValid = () =>
      !this._destroyed &&
      !this._suppressAutoReconnect &&
      !this._disconnectedProviders.has(p) &&
      this._provider === p &&
      this._selectionEpoch === epoch &&
      this._sessionEpoch === sessionEpoch;
    const delays = [50, 100, 200, 400, 800];
    let step = 0;
    const poll = () => {
      if (settled) return;
      if (!isStillValid()) {
        cleanup();
        return;
      }
      if (p.isAuthorized === true) {
        cleanup();
        this._hydrateFromProvider(p, { notify: false });
        this._notify();
        void this._refresh().catch(() => {});
        return;
      }
      if (step >= delays.length) {
        cleanup();
        return;
      }
      timer = setTimeout(poll, delays[step++]!);
    };
    timer = setTimeout(poll, delays[step++]!);
    this._reconnectWatchCleanups.add(cleanup);
  }

  /**
   * When a single discovered browser extension coexists with dApp-configured providers
   * (e.g., Dusk Web Wallet or a mobile wallet) and no saved preference exists, silently
   * reconnect that extension if it is already authorized for this origin (unlocked or locked).
   */
  private async _maybeReconnectSingleAuthorizedExtension(opts: {
    waitMs?: number;
    notify?: boolean;
    refresh?: boolean;
    surfaceTimeout?: boolean;
    watch?: boolean;
  } = {}): Promise<{
    provider: DuskProvider;
    profiles: DuskProfile[];
    epoch: number;
    sessionEpoch: number;
    profilesEpoch: number;
  } | null> {
    const discovered = [...this._providers.values()].filter((d) => !this._configuredIds.has(d.info.uuid));
    if (discovered.length !== 1) return null;
    const candidate = discovered[0]!;
    if (!this._canReconnectExtension(candidate)) return null;

    const probe = this._probeExtensionAuthorization(candidate);
    const adopt = (
      result: { profiles: DuskProfile[] | null; authorized: boolean; error: unknown | null },
      isBackground: boolean
    ): {
      provider: DuskProvider;
      profiles: DuskProfile[];
      epoch: number;
      sessionEpoch: number;
      profilesEpoch: number;
    } | null => {
      if (!this._canReconnectExtension(candidate)) return null;
      const authorized = result.authorized || candidate.provider.isAuthorized === true;
      if (!authorized) {
        if (!isBackground && opts.surfaceTimeout && result.error instanceof DuskWalletRequestTimeoutError) {
          throw result.error;
        }
        // Real extensions push DUSK_PROVIDER_STATE on a separate message from dusk_profiles
        // (and inpage.js suppresses the following "connect" event); watch both when autoRefresh
        // is enabled or after an explicit refresh().
        this._watchDelayedExtensionAuth(candidate, Boolean(opts.watch));
        return null;
      }

      this._configuredAutoSelected = false;
      const shouldNotify = isBackground || opts.notify !== false;
      const shouldRefresh = isBackground || opts.refresh !== false;
      this._applySelectedProvider(candidate, { notify: false, persist: false });
      const epoch = this._selectionEpoch;
      const sessionEpoch = this._sessionEpoch;
      const profilesEpoch = this._profilesEpoch;
      if (shouldNotify) {
        this._notify();
      }
      if (!isBackground && opts.surfaceTimeout && result.error instanceof DuskWalletRequestTimeoutError) {
        throw result.error;
      }
      if (
        this._destroyed ||
        this._provider !== candidate.provider ||
        this._selectionEpoch !== epoch ||
        this._sessionEpoch !== sessionEpoch ||
        this._profilesEpoch !== profilesEpoch
      ) {
        return null;
      }
      const preloaded =
        result.profiles !== null
          ? { provider: candidate.provider, profiles: result.profiles, epoch, sessionEpoch, profilesEpoch }
          : null;
      if (shouldRefresh && this._autoRefresh && !(result.error instanceof DuskWalletRequestTimeoutError)) {
        void this._refresh(preloaded ?? undefined).catch(() => {});
      }
      return preloaded;
    };

    const waitMs = opts.waitMs ?? Math.min(this._providerReadTimeoutMs, 500);
    const hasCapTimer = waitMs < this._providerReadTimeoutMs;

    let settledWithinCap = false;
    let cancelCapWait: (() => void) | undefined;
    const raceResult = await Promise.race([
      probe.then((res) => {
        settledWithinCap = true;
        return res;
      }),
      new Promise<null>((resolve) => {
        const timer = hasCapTimer
          ? setTimeout(() => {
              cancelCapWait?.();
            }, waitMs)
          : undefined;
        cancelCapWait = () => {
          if (timer !== undefined) clearTimeout(timer);
          if (cancelCapWait) this._capWaitCancelers.delete(cancelCapWait);
          resolve(null);
        };
        this._capWaitCancelers.add(cancelCapWait);
      }),
    ]);
    cancelCapWait?.();

    if (this._destroyed) return null;
    if (settledWithinCap && raceResult) {
      return adopt(raceResult, false);
    }
    // Cap startup latency without abandoning slow authorized extensions: adopt if the probe
    // answers later while nothing has been selected and no preference exists.
    if (hasCapTimer && this._autoRefresh && !this._destroyed) {
      void probe.then((lateResult) => {
        adopt(lateResult, true);
      });
    }
    return null;
  }

  /**
   * Release an idle, unauthorized auto-selected configured provider once another provider
   * (e.g., a late-announcing browser extension) joins, so pickers show all choices instead
   * of keeping the lone-provider auto-selection pinned.
   */
  private _maybeReleaseConfiguredAutoSelection(opts: { notify?: boolean; reconnect?: boolean } = {}): boolean {
    if (
      this._destroyed ||
      this._explicitProvider ||
      !this._configuredAutoSelected ||
      !this._provider ||
      this._state.authorized ||
      this._isProviderBusyOrPrepared(this._provider) ||
      this._providers.size <= 1
    ) {
      return false;
    }
    this._configuredAutoSelected = false;
    this._applySelectedProvider(null, { notify: false, persist: false });
    if (opts.notify !== false) this._notify();
    if (
      this._readySettled &&
      opts.reconnect !== false &&
      !this._suppressAutoReconnect &&
      this._autoRefresh &&
      !this._preferredProviderId &&
      !this._preferredProviderRdns
    ) {
      void this._maybeReconnectSingleAuthorizedExtension({ notify: true, refresh: true });
    }
    return true;
  }

  private _settleIdleAutoSelection(opts: { notify?: boolean; reconnect?: boolean } = {}): boolean {
    if (opts.reconnect === false) this._suppressAutoReconnect = true;
    if (this._interactiveInFlight > 0) return false;
    const reconnect = opts.reconnect !== false && !this._suppressAutoReconnect;
    if (reconnect && this._maybePromoteFromFallback()) return true;
    return this._maybeReleaseConfiguredAutoSelection(
      opts.notify !== undefined ? { notify: opts.notify, reconnect } : { reconnect }
    );
  }

  private async _withInteractive<T>(
    provider: DuskProvider,
    fn: () => Promise<T>,
    opts: { reconnectOnSettle?: boolean } = {}
  ): Promise<T> {
    this._interactiveInFlight++;
    if (opts.reconnectOnSettle === false) this._suppressAutoReconnect = true;
    try {
      return await fn();
    } finally {
      this._interactiveInFlight = Math.max(0, this._interactiveInFlight - 1);
      if (this._interactiveInFlight === 0) {
        if (this._preparedGestureProvider === provider) {
          this._preparedGestureProvider = null;
        }
        this._settleIdleAutoSelection();
      }
    }
  }

  private _getProvider(): DuskProvider | null {
    if (!this._provider && (this._readySettled || this._configuredIds.size === 0)) {
      this._autoSelectDiscoveredProvider({ notify: false });
    }
    return this._provider;
  }

  private _requireProvider(): DuskProvider {
    if (this._destroyed) throw new DuskWalletProviderChangedError("Dusk wallet has been destroyed");
    const p = this._getProvider();
    if (p) return p;
    if (this._state.availableProviders.length > 0) {
      throw new DuskWalletProviderSelectionError();
    }
    throw new DuskWalletNotInstalledError();
  }

  private _captureSelection(): { provider: DuskProvider; epoch: number } {
    return { provider: this._requireProvider(), epoch: this._selectionEpoch };
  }

  private _assertCurrentSelection(
    provider: DuskProvider, epoch: number, sessionEpoch?: number, profilesEpoch?: number
  ): void {
    if (this._destroyed || provider !== this._provider || epoch !== this._selectionEpoch) {
      throw new DuskWalletProviderChangedError();
    }
    if (
      (sessionEpoch !== undefined && sessionEpoch !== this._sessionEpoch) ||
      (profilesEpoch !== undefined && profilesEpoch !== this._profilesEpoch)
    ) {
      throw new DuskSdkError("Wallet session changed during request", { data: { reason: "session_changed" } });
    }
  }

  private async _requestProvider<T>(provider: DuskProvider, method: string, params?: unknown): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!PROVIDER_READ_METHODS.has(method)) return await provider.request<T>({ method, params });
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DuskWalletRequestTimeoutError(method, this._providerReadTimeoutMs)), this._providerReadTimeoutMs);
      });
      return await Promise.race([provider.request<T>({ method, params }), deadline]);
    } catch (err) {
      throw translateProviderError(err);
    } finally {
      clearTimeout(timer);
    }
  }

  private async _requestForSelection<T>(
    provider: DuskProvider,
    epoch: number,
    method: string,
    params?: unknown
  ): Promise<T> {
    const run = async (): Promise<T> => {
      try {
        const result = await this._requestProvider<T>(provider, method, params);
        this._assertCurrentSelection(provider, epoch);
        return result;
      } catch (error) {
        this._assertCurrentSelection(provider, epoch);
        throw error;
      }
    };
    return PROVIDER_READ_METHODS.has(method)
      ? await run()
      : await this._withInteractive(provider, run);
  }

  private async _submitForSelection<T>(
    provider: DuskProvider,
    epoch: number,
    params: unknown
  ): Promise<T> {
    return await this._withInteractive(provider, async () => {
      try {
        return await this._requestProvider<T>(provider, "dusk_sendTransaction", params);
      } catch (error) {
        // Never mask an unknown-outcome send error with ProviderChangedError.
        if (isOutcomeUnknownError(error)) throw error;
        this._assertCurrentSelection(provider, epoch);
        throw error;
      }
    });
  }

  /** Promote an idle, unauthorized auto-fallback to a discovered browser extension. */
  private _maybePromoteFromFallback(): boolean {
    if (
      this._destroyed ||
      this._explicitProvider ||
      this._suppressAutoReconnect ||
      this._fallbackProvider === null ||
      this._provider !== this._fallbackProvider.provider ||
      this._fallbackManuallySelected ||
      this._state.authorized ||
      this._isProviderBusyOrPrepared(this._provider)
    ) {
      return false;
    }
    const fallbackUuid = this._fallbackProvider.info.uuid;
    if (!Array.from(this._providers.keys()).some((uuid) => uuid !== fallbackUuid)) return false;

    this._providers.delete(fallbackUuid);
    this._unbindProviderEvents();
    this._provider = null;
    this._selectionEpoch++;
    this._autoSelectDiscoveredProvider({ notify: false });
    if (this._provider) {
      this._bindProviderEvents();
      this._hydrateFromProvider(this._provider, { notify: false });
      if (this._autoRefresh) void this.refresh().catch(() => {});
    } else {
      this._syncAvailableProviders({ notify: false });
    }
    this._notify();
    return true;
  }

  private _emitAppEvent<E extends keyof DuskProviderEventMap>(
    handlers: Array<(payload: DuskProviderEventMap[E]) => void>,
    payload: DuskProviderEventMap[E],
    provider: DuskProvider,
    epoch: number
  ): void {
    for (const handler of handlers) {
      if (this._provider !== provider || this._selectionEpoch !== epoch) return;
      try {
        handler(payload);
      } catch {
        // ignore application handler errors
      }
    }
  }

  /** Resolves after initial discovery/refresh; rejects if a provider read times out. Retry with refresh(). */
  async ready(): Promise<this> {
    await this._readyPromise;
    return this;
  }

  /** Whether initial discovery/refresh is pending; false after either success or failure. */
  get initializing(): boolean {
    return !this._readySettled;
  }

  /** The currently selected provider, if any. */
  get provider(): DuskProvider | null {
    return this._provider;
  }

  /** Monotonic generation of the selected provider. */
  get selectionEpoch(): number {
    return this._selectionEpoch;
  }

  /** Monotonic generation of the selected chain or node. */
  get networkEpoch(): number {
    return this._networkEpoch;
  }

  /** Monotonic generation of the site session; it advances when the site disconnects or the wallet locks. */
  get sessionEpoch(): number {
    return this._sessionEpoch;
  }

  /** Monotonic generation of the authorization and the approved profiles. */
  get profilesEpoch(): number {
    return this._profilesEpoch;
  }

  /** Monotonic count of switches from one known chain or node to another; learning one isn't a switch. */
  get networkSwitchEpoch(): number {
    return this._networkSwitchEpoch;
  }

  /** Metadata for the currently selected provider, if any. */
  get providerInfo(): DuskProviderInfo | null {
    return this._state.providerInfo ? cloneProviderInfo(this._state.providerInfo) : null;
  }

  /** All discovered wallet providers. */
  get providers(): DuskProviderInfo[] {
    return this._state.availableProviders.map(cloneProviderInfo);
  }

  /** Current reactive state (copy). */
  get state(): DuskWalletState {
    return cloneState(this._state);
  }

  /** Actively request wallet announcements and update the discovered provider list. */
  async discoverProviders(options: RequestDuskProvidersOptions = {}): Promise<DuskProviderInfo[]> {
    if (this._destroyed) throw new DuskWalletProviderChangedError("Dusk wallet has been destroyed");
    const gestureEpochAtStart = this._preparedGestureEpoch;
    const details = await requestDuskProviders(options);
    if (this._destroyed) throw new DuskWalletProviderChangedError("Dusk wallet has been destroyed");
    for (const detail of details) {
      if (this._configuredIds.has(detail.info.uuid)) continue;
      this._registerDiscoveredProvider(detail, { notify: false });
    }
    // Explicit rediscovery clears only gestures that existed before rediscovery started.
    if (
      this._preparedGestureProvider &&
      this._preparedGestureEpoch === gestureEpochAtStart &&
      this._interactiveInFlight === 0 &&
      (this._preparedGestureProvider as DuskProvider & { isBusy?: unknown }).isBusy !== true
    ) {
      this._preparedGestureProvider = null;
    }
    this._settleIdleAutoSelection({ notify: false });
    if ((this._readySettled || this._configuredIds.size === 0) && !this._provider && !this._explicitProvider) {
      this._autoSelectDiscoveredProvider({ notify: false });
      if (this._readySettled && this._autoRefresh && !this._provider && !this._preferredProviderId && !this._preferredProviderRdns) {
        void this._maybeReconnectSingleAuthorizedExtension({ notify: true, refresh: true });
      }
    }
    this._notify();
    return this.providers;
  }

  /**
   * Synchronously prepare a gesture-gated provider (such as {@link DuskWebPopupProvider}
   * or a dApp-configured mobile deep-link provider) inside a user click/tap handler before
   * calling `selectProvider(providerId)` + `connect()`, preserving browser transient activation.
   */
  prepareProviderGesture(providerId?: string | null, options?: PrepareFromGestureOptions): boolean {
    if (this._destroyed) return false;
    const id = typeof providerId === "string" ? providerId.trim() : "";
    const resolvedId = id || this._state.providerId || null;
    const target = id ? (this._providers.get(id)?.provider ?? null) : this._provider;
    if (!target || !this._isTrustedGestureProvider(target, resolvedId)) return false;
    const gestureTarget = target as DuskProvider & {
      prepareFromGesture?: (o?: PrepareFromGestureOptions) => boolean;
    };
    if (typeof gestureTarget.prepareFromGesture !== "function") return false;
    const prepared = Boolean(gestureTarget.prepareFromGesture(options));
    if (prepared && typeof (target as DuskProvider & { isBusy?: unknown }).isBusy !== "boolean") {
      this._preparedGestureProvider = target;
      this._preparedGestureEpoch++;
    }
    return prepared;
  }

  /** Select one of the discovered or configured providers by id. */
  async selectProvider(providerId: string): Promise<DuskWalletState> {
    if (this._destroyed) throw new DuskWalletProviderChangedError("Dusk wallet has been destroyed");
    const id = String(providerId || "").trim();
    if (!id) throw new DuskWalletProviderNotFoundError();

    let detail = this._providers.get(id);
    if (!detail) {
      await this.discoverProviders({ timeoutMs: 50 });
      detail = this._providers.get(id);
    }

    if (!detail) throw new DuskWalletProviderNotFoundError(`Unknown Dusk wallet provider: ${id}`);
    const isFallback = this._fallbackProvider !== null && detail.provider === this._fallbackProvider.provider;
    this._fallbackManuallySelected = isFallback;
    this._configuredAutoSelected = false;
    this._suppressAutoReconnect = false;
    // Capture selection before notifying subscribers so a reentrant switch rejects this call cleanly.
    // Never persist the deprecated fallback RDNS; DO persist explicitly chosen first-class providers.
    this._applySelectedProvider(detail, { notify: false, persist: !isFallback });
    const { provider, epoch } = this._captureSelection();
    this._notify();
    this._assertCurrentSelection(provider, epoch);
    await this.refresh();
    this._notify();
    this._assertCurrentSelection(provider, epoch);
    return this.state;
  }

  /** Subscribe to state updates. Returns an unsubscribe function. */
  subscribe(fn: DuskWalletSubscriber): () => void {
    if (this._destroyed) return () => {};
    this._subs.add(fn);
    try {
      fn(this.state);
    } catch {
      // ignore
    }
    return () => {
      this._subs.delete(fn);
    };
  }

  /** Low-level request wrapper. */
  async request<T = unknown>(method: string, params?: unknown): Promise<T> {
    const { provider, epoch } = this._captureSelection();
    return method === "dusk_sendTransaction"
      ? await this._submitForSelection<T>(provider, epoch, params)
      : await this._requestForSelection<T>(provider, epoch, method, params);
  }

  /**
   * Refresh capabilities, chain id, and approved profiles without prompting.
   * Overlapping refreshes share requests within the same provider/session/profile/network context.
   */
  async refresh(): Promise<DuskWalletState> {
    return await this._refresh();
  }

  private async _refresh(
    preloaded?: {
      provider: DuskProvider;
      profiles: DuskProfile[];
      epoch: number;
      sessionEpoch: number;
      profilesEpoch: number;
    }
  ): Promise<DuskWalletState> {
    if (this._destroyed) throw new DuskWalletProviderChangedError("Dusk wallet has been destroyed");
    let p = this._getProvider();
    let preloadedProfiles = preloaded;
    if (
      !p &&
      !this._explicitProvider &&
      !this._preferredProviderId &&
      !this._preferredProviderRdns &&
      this._configuredIds.size > 0
    ) {
      const reconnected = await this._maybeReconnectSingleAuthorizedExtension({
        waitMs: this._providerReadTimeoutMs,
        notify: true,
        refresh: false,
        surfaceTimeout: true,
        watch: true,
      });
      if (this._destroyed) throw new DuskWalletProviderChangedError("Dusk wallet has been destroyed");
      if (reconnected) preloadedProfiles = reconnected;
      p = this._getProvider();
    }
    if (!p) {
      this._syncAvailableProviders({ notify: false });
      this._patch(
        {
          providerId: null,
          providerInfo: null,
          authorized: false,
          accounts: [],
          profiles: [],
          selectedAddress: null,
          selectedProfile: null,
          chainId: null,
          node: null,
          capabilities: null,
        },
        { notify: false }
      );
      this._notify();
      return this.state;
    }

    const epoch = this._selectionEpoch;
    const sessionEpoch = this._sessionEpoch;
    const profilesEpoch = this._profilesEpoch;
    const networkEpoch = this._networkEpoch;
    let pending = this._refreshing;
    if (
      !pending ||
      pending.provider !== p || pending.epoch !== epoch ||
      pending.sessionEpoch !== sessionEpoch || pending.profilesEpoch !== profilesEpoch ||
      pending.networkEpoch !== networkEpoch
    ) {
      const initialProfiles =
        preloadedProfiles &&
        preloadedProfiles.provider === p &&
        preloadedProfiles.epoch === epoch &&
        preloadedProfiles.sessionEpoch === sessionEpoch &&
        preloadedProfiles.profilesEpoch === profilesEpoch
          ? preloadedProfiles.profiles
          : undefined;
      let start!: () => void;
      const promise = new Promise<{ state: DuskWalletState; profilesEpoch: number }>((resolve, reject) => {
        start = () => {
          this._refreshState(p, epoch, sessionEpoch, profilesEpoch, networkEpoch, initialProfiles).then(resolve, reject);
        };
      });
      // Register the refresh before provider calls can synchronously emit events.
      pending = this._refreshing = { provider: p, epoch, sessionEpoch, profilesEpoch, networkEpoch, promise };
      start();
    }
    try {
      const result = await pending.promise;
      // Publishing fresh profiles can advance the revision; validate the returned snapshot's revision.
      this._assertCurrentSelection(p, epoch, sessionEpoch, result.profilesEpoch);
      return cloneState(result.state);
    } finally {
      if (this._refreshing === pending) this._refreshing = null;
    }
  }

  private async _refreshState(
    p: DuskProvider,
    epoch: number,
    sessionEpoch: number,
    profilesEpoch: number,
    networkEpoch: number,
    preloadedProfiles?: DuskProfile[]
  ): Promise<{ state: DuskWalletState; profilesEpoch: number }> {
    const optionalRead = (error: unknown) => {
      if (error instanceof DuskWalletRequestTimeoutError) {
        this._assertCurrentSelection(p, epoch, sessionEpoch, profilesEpoch);
        throw error;
      }
      return null;
    };
    const [caps, chainId, profiles] = await Promise.all([
      this._requestProvider<DuskProviderCapabilities>(p, "dusk_getCapabilities").catch(optionalRead),
      this._requestProvider<ChainId>(p, "dusk_chainId").catch(optionalRead),
      preloadedProfiles !== undefined
        ? Promise.resolve(preloadedProfiles)
        : this._requestProvider<DuskProfile[]>(p, "dusk_profiles").catch(optionalRead),
    ]);
    this._assertCurrentSelection(p, epoch, sessionEpoch, profilesEpoch);
    if (networkEpoch !== this._networkEpoch) {
      throw new DuskSdkError("Wallet network changed during refresh", { data: { reason: "network_changed" } });
    }

    const nextChainId = typeof chainId === "string"
      ? chainId
      : typeof caps?.chainId === "string"
        ? caps.chainId
        : p.chainId ?? null;
    const nextNode = caps
      ? {
          chainId: nextChainId ?? caps.chainId,
          nodeUrl: caps.nodeUrl,
          networkName: caps.networkName,
        }
      : this._state.node;
    const nextProfiles = this._profilesFrom(profiles);
    // Real extensions can answer dusk_profiles before their initial DUSK_PROVIDER_STATE push
    // flips isAuthorized from boolean false to true; non-boolean values are never coerced,
    // and explicit/provider disconnects are never undone by stale profiles even after reselection.
    const disconnecting = (this._disconnectingProviders.get(p) ?? 0) > 0;
    const disconnectedProvider = this._isDisconnected(p);
    const authorized = this._authorizedBy(p, nextProfiles);
    if (p.isAuthorized === true && !disconnecting) {
      this._disconnectedProviders.delete(p);
    }
    this._patch(
      {
        chainId: nextChainId,
        node: nextNode,
        capabilities: caps,
        authorized,
      },
      { notify: false }
    );
    this._setProfiles(nextProfiles, { notify: false });
    this._notify();
    if (!authorized && !disconnectedProvider) {
      this._watchSelectedExtensionAuth(p, epoch, sessionEpoch);
    }

    return { state: this._state, profilesEpoch: this._profilesEpoch };
  }

  private _isDisconnected(p: DuskProvider): boolean {
    return (
      (this._disconnectingProviders.get(p) ?? 0) > 0 ||
      this._suppressAutoReconnect ||
      this._disconnectedProviders.has(p)
    );
  }

  private _authorizedBy(p: DuskProvider, profiles: DuskProfile[]): boolean {
    return p.isAuthorized === true || (!this._isDisconnected(p) && p.isAuthorized === false && profiles.length > 0);
  }

  /** Prompt the user to connect (permission grant). */
  async connect(options?: ConnectOptions): Promise<DuskProfile[]> {
    return await this.requestProfiles(options);
  }

  /** Prompt the user to connect and return approved profile pairs. */
  async requestProfiles(options?: ConnectOptions): Promise<DuskProfile[]> {
    const { provider, epoch } = this._captureSelection();
    return await this._withInteractive(provider, async () => {
      const sessionEpoch = this._sessionEpoch;
      const params = options && Object.keys(options).length > 0 ? options : undefined;
      const profilesRaw = await this._requestForSelection<DuskProfile[]>(
        provider,
        epoch,
        "dusk_requestProfiles",
        params
      );
      this._assertCurrentSelection(provider, epoch, sessionEpoch);
      this._providerGrantEpoch.set(provider, (this._providerGrantEpoch.get(provider) ?? 0) + 1);
      this._suppressAutoReconnect = false;
      this._disconnectedProviders.delete(provider);
      this._clearReconnectWatchers();
      const profiles = this._profilesFrom(profilesRaw);

      this._patch({ authorized: true, chainId: this._provider?.chainId ?? this._state.chainId }, { notify: false });
      this._setProfiles(profiles, { notify: false });
      this._notify();
      this._assertCurrentSelection(provider, epoch, sessionEpoch);

      return profiles;
    });
  }

  /** Revoke the site's connection permission. */
  async disconnect(): Promise<boolean> {
    const { provider, epoch } = this._captureSelection();
    return await this._withInteractive(
      provider,
      async () => {
        const grantEpoch = this._providerGrantEpoch.get(provider) ?? 0;
        this._disconnectingProviders.set(provider, (this._disconnectingProviders.get(provider) ?? 0) + 1);
        this._clearReconnectWatchers();
        // Discard older reads as soon as revocation is requested, even if the RPC
        // later fails. Do not let its delayed completion clear a newer grant.
        ++this._sessionEpoch;
        try {
          let res: boolean;
          try {
            res = await this._requestProvider<boolean>(provider, "dusk_disconnect");
          } catch (error) {
            this._assertCurrentSelection(provider, epoch);
            throw error;
          }
          if (!this._destroyed && (this._providerGrantEpoch.get(provider) ?? 0) === grantEpoch) {
            this._disconnectedProviders.add(provider);
            if (this._provider === provider) {
              this._setDisconnected();
            }
          }
          this._assertCurrentSelection(provider, epoch);
          return Boolean(res);
        } finally {
          const remaining = (this._disconnectingProviders.get(provider) ?? 1) - 1;
          if (remaining > 0) this._disconnectingProviders.set(provider, remaining);
          else this._disconnectingProviders.delete(provider);
        }
      },
      { reconnectOnSettle: false }
    );
  }

  async getProfiles(): Promise<DuskProfile[]> {
    const { provider, epoch } = this._captureSelection();
    const sessionEpoch = this._sessionEpoch;
    const profiles = await this._requestForSelection<DuskProfile[]>(provider, epoch, "dusk_profiles");
    this._assertCurrentSelection(provider, epoch, sessionEpoch);
    const read = this._profilesFrom(profiles);
    if (!this._state.authorized && this._authorizedBy(provider, read)) {
      if (provider.isAuthorized === true && !(this._disconnectingProviders.get(provider) ?? 0)) {
        this._disconnectedProviders.delete(provider);
      }
      this._patch({ authorized: true }, { notify: false });
    }
    const next = this._state.authorized ? read : [];
    this._setProfiles(next, { notify: false });
    this._notify();
    this._assertCurrentSelection(provider, epoch, sessionEpoch);
    return next;
  }

  async getAccounts(): Promise<AccountId[]> {
    const profiles = await this.getProfiles();
    return profiles.map((profile) => profile.account);
  }

  async getChainId(): Promise<ChainId> {
    return await this.request<ChainId>("dusk_chainId");
  }

  /** Request the wallet to switch its selected chain (prompts user). */
  async switchChain(params: SwitchChainParams): Promise<null> {
    return await this.request<null>("dusk_switchNetwork", [params]);
  }

  async getPublicBalance(): Promise<BalanceResult> {
    return await this.request<BalanceResult>("dusk_getPublicBalance");
  }

  /**
   * Prompt the wallet to reveal a shareable shielded receive address.
   *
   * Receive addresses are useful for payment links but should only be
   * disclosed after explicit user intent.
   */
  async requestShieldedAddress(params: RequestShieldedAddressParams = {}): Promise<Address> {
    const { provider, epoch } = this._captureSelection();
    return await this._withInteractive(provider, async () => {
      const sessionEpoch = this._sessionEpoch;
      const result = await this._requestForSelection<RequestShieldedAddressResponse>(
        provider,
        epoch,
        "dusk_requestShieldedAddress",
        params
      );
      this._assertCurrentSelection(provider, epoch, sessionEpoch);
      const address = typeof result === "string" ? result : result?.address;
      const trimmed = typeof address === "string" ? address.trim() : "";
      if (!trimmed) {
        throw new Error("Wallet did not return a shielded receive address");
      }

      const profileId =
        typeof result === "object" && result && typeof result.profileId === "string"
          ? result.profileId.trim()
          : "";
      const account =
        typeof result === "object" && result && typeof result.account === "string"
          ? result.account.trim()
          : (params.account ?? this._state.selectedProfile?.account ?? "");
      const resultChainId =
        typeof result === "object" && result && typeof result.chainId === "string" && result.chainId.trim()
          ? result.chainId.trim()
          : "";
      if (profileId || account) {
        let matched = false;
        const profiles = this._state.profiles.length
          ? this._state.profiles.map((profile, index) => {
              const isMatch = profileId ? profile.profileId === profileId : profile.account === account;
              if (isMatch) matched = true;
              return isMatch
                ? { ...profile, shieldedAddress: trimmed }
                : { ...profile, profileId: profile.profileId || `profile:${index}` };
            })
          : [
              {
                profileId: profileId || this._state.selectedProfile?.profileId || `account:0:${account}`,
                account,
                shieldedAddress: trimmed,
              },
            ];
        const nextProfiles =
          this._state.profiles.length > 0 && !matched && account
            ? [...profiles, { profileId: profileId || `account:${profiles.length}:${account}`, account, shieldedAddress: trimmed }]
            : profiles;
        this._providerGrantEpoch.set(provider, (this._providerGrantEpoch.get(provider) ?? 0) + 1);
        this._disconnectedProviders.delete(provider);
        this._patch(
          {
            authorized: true,
            chainId: resultChainId || this._state.chainId,
          },
          { notify: false }
        );
        this._setProfiles(nextProfiles, { notify: false });
        this._notify();
      }

      this._assertCurrentSelection(provider, epoch, sessionEpoch);
      return trimmed;
    });
  }

  /** Fetch current gas price stats from the node mempool. */
  async getGasPrice(opts?: { maxTransactions?: number }): Promise<GasPriceResult> {
    return await this.request<GasPriceResult>("dusk_estimateGas", opts ?? {});
  }

  async getCapabilities(): Promise<DuskProviderCapabilities> {
    return await this.request<DuskProviderCapabilities>("dusk_getCapabilities");
  }

  async signMessage(message: ByteLike): Promise<SignMessageResult> {
    return await this.request<SignMessageResult>("dusk_signMessage", { message });
  }

  async signAuth(params: SignAuthParams): Promise<SignAuthResult> {
    return await this.request<SignAuthResult>("dusk_signAuth", params);
  }

  async sendTransaction(params: SendTransactionParams): Promise<TxResult> {
    const { provider, epoch } = this._captureSelection();
    const { _sessionEpoch: sessionEpoch, _profilesEpoch: profilesEpoch, _networkEpoch: networkEpoch } = this;
    const normalized = this._normalizeTransactionParams(params);
    // Normalizing reads the caller's values; send only if the session, profiles
    // (and so the authorization) and network are still the ones the call began with.
    this._assertCurrentSelection(provider, epoch, sessionEpoch, profilesEpoch);
    if (networkEpoch !== this._networkEpoch) {
      throw new DuskSdkError("Wallet network changed before sending", { data: { reason: "network_changed" } });
    }
    return await this._submitForSelection<TxResult>(provider, epoch, normalized);
  }

  async sendTransfer(params: Omit<Extract<SendTransactionParams, { kind: "transfer" }>, "kind">): Promise<TxResult> {
    return await this.sendTransaction({ kind: "transfer", ...params });
  }

  async sendContractCall(
    params: Omit<Extract<SendTransactionParams, { kind: "contract_call" }>, "kind">
  ): Promise<TxResult> {
    return await this.sendTransaction({ kind: "contract_call", ...params });
  }

  private _normalizeTransactionParams(params: SendTransactionParams): SendTransactionParams {
    if ((params as any)?.kind === "transfer") {
      const input = params as Extract<SendTransactionParams, { kind: "transfer" }>;
      const privacy = String((input as any).privacy ?? "").trim();
      if (!privacy) {
        throw new TypeError('privacy is required ("public" or "shielded")');
      }
      if (privacy !== "public" && privacy !== "shielded") {
        throw new TypeError('privacy must be "public" or "shielded"');
      }

      return {
        ...input,
        privacy,
      };
    }

    if ((params as any)?.kind !== "contract_call") return params;

    const input = params as Extract<SendTransactionParams, { kind: "contract_call" }>;
    const fnName = String(input.fnName ?? "").trim();
    if (!fnName) throw new TypeError("fnName is required");

    const privacy = String((input as any).privacy ?? "").trim();
    if (!privacy) {
      throw new TypeError('privacy is required ("public" or "shielded")');
    }
    if (privacy !== "public" && privacy !== "shielded") {
      throw new TypeError('privacy must be "public" or "shielded"');
    }

    return {
      ...input,
      privacy,
      contractId: normalizeContractId0x(input.contractId),
      fnName,
      fnArgs: "0x" + bytesToHex(toBytes(input.fnArgs)).toLowerCase(),
    };
  }

  /**
   * Prompt the user to add a standard token/NFT contract to the wallet UI.
   *
   * NOTE: the wallet requires prior profile connection permission.
   * This helper can optionally auto-connect first (default: true).
   */
  async watchAsset(params: WatchAssetParams, opts: { autoConnect?: boolean } = {}): Promise<boolean> {
    const { provider, epoch } = this._captureSelection();
    const autoConnect = opts.autoConnect ?? true;
    if (autoConnect && !this._state.authorized) {
      await this.connect();
      this._assertCurrentSelection(provider, epoch);
    }

    const typeRaw = String((params as any)?.type ?? "").trim();
    const type = typeRaw.toUpperCase();
    const optionsIn: any = (params as any)?.options ?? {};

    const contractId = normalizeContractId0x(optionsIn.contractId);

    const out: any = {
      type,
      options: {
        ...optionsIn,
        contractId,
      },
    };

    if (type === "DRC721") {
      const tid = optionsIn.tokenId;
      out.options.tokenId = typeof tid === "bigint" ? tid.toString() : String(tid ?? "").trim();
    }

    return await this._requestForSelection<boolean>(provider, epoch, "dusk_watchAsset", out);
  }

  /** Proxy provider events (typed). Returns an unsubscribe function. */
  on<E extends keyof DuskProviderEventMap>(
    eventName: E,
    handler: (payload: DuskProviderEventMap[E]) => void
  ): () => void {
    if (this._destroyed) return () => {};
    const handlers = this._appEventHandlers.get(eventName) ?? new Set();
    handlers.add(handler as any);
    this._appEventHandlers.set(eventName, handlers);
    return () => handlers.delete(handler as any);
  }

  /** Stop listening and free resources. */
  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    this._selectionEpoch++;
    this._preparedGestureProvider = null;
    this._clearReconnectWatchers();
    this._clearCapWaitCancelers();
    this._stopDiscovery?.();
    this._stopDiscovery = null;
    this._unbindProviderEvents();
    this._subs.clear();
    this._appEventHandlers.clear();
  }

  private _bindProviderEvents() {
    const provider = this._provider;
    if (this._destroyed || this._boundProvider || !provider) return;
    const epoch = this._selectionEpoch;
    this._boundProvider = provider;
    this._boundEvents = this._events.map(([name, handler]) => [
      name,
      (payload: any) => {
        if (this._destroyed || this._provider !== provider || this._selectionEpoch !== epoch) return;
        const appHandlers = [...(this._appEventHandlers.get(name) ?? [])];
        handler(payload);
        if (this._provider === provider && this._selectionEpoch === epoch) {
          this._emitAppEvent(appHandlers, payload, provider, epoch);
        }
        if (name === "disconnect" && this._provider === provider && this._selectionEpoch === epoch) {
          this._settleIdleAutoSelection({ reconnect: false });
        }
      },
    ]);
    for (const [name, handler] of this._boundEvents) provider.on(name as string, handler as any);
  }

  private _unbindProviderEvents() {
    if (!this._boundProvider) return;
    for (const [name, handler] of this._boundEvents) {
      this._boundProvider.off(name as string, handler as any);
    }
    this._boundProvider = null;
    this._boundEvents = [];
  }

  private _isPreferredProviderMissing(availableCount = this._state.availableProviders.length): boolean {
    if (!this._readySettled || this._provider || availableCount === 0) return false;
    if (this._preferredProviderId) return !this._providers.has(this._preferredProviderId);
    if (this._preferredProviderRdns) {
      for (const detail of this._providers.values()) {
        if (detail.info.rdns === this._preferredProviderRdns) return false;
      }
      return true;
    }
    return false;
  }

  private _patch(partial: Partial<DuskWalletState>, opts: { notify?: boolean } = {}) {
    // Validate at the shared state boundary: RPCs, properties and events are all untrusted.
    if (partial.chainId !== null && typeof partial.chainId !== "string") delete partial.chainId;
    if (partial.node != null) {
      const nodeUrl = normalizeNodeUrl(partial.node.nodeUrl);
      partial.node = nodeUrl && typeof partial.node.chainId === "string"
        ? { chainId: partial.node.chainId, nodeUrl, networkName: typeof partial.node.networkName === "string" ? partial.node.networkName : "" }
        : null;
    }
    const nextAuthorized = partial.authorized !== undefined ? partial.authorized : this._state.authorized;
    if (!nextAuthorized) {
      if (partial.profiles?.length || this._state.profiles.length) {
        partial.profiles = this._state.profiles.length === 0 ? this._state.profiles : [];
      }
      if (partial.accounts?.length || this._state.accounts.length) {
        partial.accounts = this._state.accounts.length === 0 ? this._state.accounts : [];
      }
      if (partial.selectedProfile != null || this._state.selectedProfile !== null) partial.selectedProfile = null;
      if (partial.selectedAddress != null || this._state.selectedAddress !== null) partial.selectedAddress = null;
    }
    // _setProfiles preserves the array for equivalent profile lists.
    if (
      (partial.authorized !== undefined && partial.authorized !== this._state.authorized) ||
      (partial.profiles !== undefined && partial.profiles !== this._state.profiles)
    ) {
      this._profilesEpoch++;
    }
    const chainId = partial.chainId !== undefined ? partial.chainId : this._state.chainId;
    const nodeUrl = normalizeBaseUrl(
      partial.node !== undefined ? partial.node?.nodeUrl ?? "" : this._state.node?.nodeUrl ?? ""
    );
    if (chainId !== this._state.chainId || nodeUrl !== normalizeBaseUrl(this._state.node?.nodeUrl ?? "")) {
      this._networkEpoch++;
    }
    const nextAvailable = partial.availableProviders ?? this._state.availableProviders;
    this._state = {
      ...this._state,
      ...partial,
      preferredProviderMissing: this._isPreferredProviderMissing(nextAvailable.length),
      lastUpdated: Date.now(),
    };
    this._countNetworkSwitch();
    if (opts.notify !== false) this._notify();
  }

  // A chain switch also forgets the node, so the new chain's first node report isn't a second switch.
  private _countNetworkSwitch() {
    const { chainId, node } = this._state;
    const nodeUrl = node && node.chainId === chainId ? normalizeBaseUrl(node.nodeUrl) : "";
    let switched = false;
    if (chainId) {
      if (this._knownChain && chainId !== this._knownChain) {
        switched = true;
        this._knownNode = "";
      }
      this._knownChain = chainId;
    }
    if (nodeUrl) {
      if (this._knownNode && nodeUrl !== this._knownNode) switched = true;
      this._knownNode = nodeUrl;
    }
    if (switched) this._networkSwitchEpoch++;
  }

  private _notify() {
    if (this._destroyed) return;
    const gen = ++this._notifyGen;
    const snapshot = this.state;
    for (const fn of [...this._subs]) {
      if (this._destroyed || this._notifyGen !== gen) return;
      if (!this._subs.has(fn)) continue;
      try {
        fn(snapshot);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Create a {@link DuskWallet} instance.
 *
 * Use this when you only need wallet discovery, connection state, balances,
 * and transaction sending.
 */
export function createDuskWallet(opts?: DuskWalletOptions): DuskWallet {
  return new DuskWallet(opts);
}
