import {
  DUSK_REQUEST_PROVIDER_EVENT,
  DUSK_SELECTED_PROVIDER_STORAGE_KEY,
  isDuskProvider,
  subscribeDuskProviders,
} from "./discovery.js";
import {
  DEFAULT_OUTCOME_UNKNOWN_MESSAGE,
  DuskError,
  ERROR_CODES,
  asNotSent,
  changedError,
  inspectOutcomeUncertainty,
  invalidParams,
  outcomeUnknownError,
  plainRecord,
  toDuskError,
  type DuskErrorReason,
} from "./errors.js";
import { createDuskNodeClient, type DuskNodeClient } from "./node.js";
import {
  isWebPopupProvider,
  type DuskWebPopupProvider,
  type PrepareFromGestureOptions,
} from "./popup/provider.js";
import {
  ProviderRegistry,
  chooseProvider,
  readStoredPreference,
  writeStoredPreference,
  type RegisteredProvider,
  type StoredPreference,
} from "./registry.js";
import type {
  AccountId,
  ChainId,
  ConnectOptions,
  DuskNetwork,
  DuskNodePayload,
  DuskProfile,
  DuskProvider,
  DuskProviderCapabilities,
  DuskProviderDetail,
  DuskProviderInfo,
  DuskRpcRequest,
  DuskSession,
  DuskWalletState,
  ExpectedContext,
  GasPriceStats,
  OpenPaymentLinkParams,
  PublicBalanceResult,
  SendTransactionParams,
  ShieldedAddressResult,
  SignAuthParams,
  SignAuthResult,
  SignMessageParams,
  SignMessageResult,
  SignTypedDataParams,
  SignTypedDataResult,
  SwitchChainParams,
  TxResult,
  WatchAssetParams,
} from "./types.js";
import {
  PINNABLE_METHODS,
  bytesToHex,
  normalizeBalance,
  normalizeChainId,
  normalizeContractId,
  normalizeExpectedContext,
  normalizeGasPrice,
  normalizeNetwork,
  normalizeNodeUrl,
  normalizeProfiles,
  normalizeTransactionParams,
  normalizeTxHash,
  toBytes,
  trimmed,
} from "./values.js";

/** Configuration options for {@link DuskWallet} / {@link createDuskWallet}. */
export type DuskWalletOptions = {
  /** Additional configured wallet transports (e.g. Web Wallet popup, mobile relay). */
  providers?: readonly DuskProviderDetail[];
  /** Direct single provider override (disables window discovery). */
  provider?: DuskProvider;
  /** `localStorage` key for persisting user-selected provider RDNS, or `null` to disable. */
  storageKey?: string | null;
  /** Automatically query capabilities/session when binding a provider. Default: `true`. */
  autoRefresh?: boolean;
  /** Automatically attach window discovery listeners in the constructor. Set `false` to defer until `discoverProviders()` (e.g. React StrictMode). Default: `true`. */
  autoDiscover?: boolean;
  /** Timeout in ms for read-only provider RPCs (`dusk_profiles`, `dusk_chainId`, etc.). Default: `10_000`. */
  providerReadTimeoutMs?: number;
  /** Optional Dusk node URL for `getPublicBalance` / `estimateGas` when the transport omits node reads. */
  nodeUrl?: string;
  /** Optional expected chain ID verified before answering node read fallbacks. */
  expectedChainId?: ChainId;
  /** Optional `fetch` implementation for node read fallbacks. */
  fetch?: typeof fetch;
};

const DISCONNECTED_SESSION: DuskSession = Object.freeze({ status: "disconnected" });
const DEFAULT_READ_TIMEOUT_MS = 10_000;

/** Failures that prove a send was never broadcast, by reason and by code. */
const NOT_SENT_REASONS: ReadonlySet<DuskErrorReason> = new Set([
  "user_rejected",
  "unauthorized",
  "unsupported",
  "invalid_params",
  "request_pending",
  "context_changed",
  "popup_blocked",
  "popup_blocked_cancelled",
  "not_installed",
]);
const NOT_SENT_CODES: ReadonlySet<number | undefined> = new Set([
  ERROR_CODES.USER_REJECTED,
  ERROR_CODES.UNAUTHORIZED,
  ERROR_CODES.UNSUPPORTED,
  ERROR_CODES.METHOD_NOT_FOUND,
  ERROR_CODES.INVALID_PARAMS,
  ERROR_CODES.REQUEST_PENDING,
]);

const LIMIT_KEYS = ["maxFnArgsBytes", "maxFnNameChars", "maxMemoBytes"] as const;
const FEATURE_FLAGS = [
  "shieldedRead",
  "shieldedRecipients",
  "shieldedReceiveAddress",
  "signMessage",
  "signTypedData",
  "signAuth",
  "contractCallPrivacy",
  "watchAsset",
] as const;

/** Copy the listed keys of `raw` whose values have primitive type `type`. */
function pickTyped<K extends string, T extends "number" | "boolean">(
  raw: Record<string, unknown>,
  keys: readonly K[],
  type: T
): { [P in K]?: T extends "number" ? number : boolean } {
  return Object.fromEntries(
    keys.filter((key) => typeof raw[key] === type).map((key) => [key, raw[key]])
  ) as ReturnType<typeof pickTyped<K, T>>;
}

function freezeCapabilities(raw: unknown): DuskProviderCapabilities | null {
  const r = plainRecord(raw);
  if (!r) return null;
  const walletVersion = trimmed(r.walletVersion);
  const chainId = normalizeChainId(r.chainId);
  const nodeUrl = normalizeNodeUrl(r.nodeUrl);
  const networkName = trimmed(r.networkName);
  const limits = plainRecord(r.limits);
  const features = plainRecord(r.features);
  const versions = features?.signTypedDataVersions;

  return Object.freeze({
    provider: trimmed(r.provider) || "unknown",
    ...(walletVersion ? { walletVersion } : {}),
    ...(chainId ? { chainId } : {}),
    ...(nodeUrl ? { nodeUrl } : {}),
    ...(networkName ? { networkName } : {}),
    ...(Array.isArray(r.methods)
      ? { methods: Object.freeze(r.methods.filter((m): m is string => typeof m === "string")) }
      : {}),
    ...(Array.isArray(r.txKinds)
      ? {
          txKinds: Object.freeze(
            r.txKinds.filter((k): k is "transfer" | "contract_call" => k === "transfer" || k === "contract_call")
          ),
        }
      : {}),
    ...(limits ? { limits: Object.freeze(pickTyped(limits, LIMIT_KEYS, "number")) } : {}),
    ...(features
      ? {
          features: Object.freeze({
            ...pickTyped(features, FEATURE_FLAGS, "boolean"),
            ...(Array.isArray(versions)
              ? {
                  signTypedDataVersions: Object.freeze(
                    versions.filter((n): n is number => typeof n === "number")
                  ),
                }
              : {}),
          }),
        }
      : {}),
  });
}

/** Session of an authorized site: connected with at least one profile, otherwise locked. */
function authorizedSession(
  profiles: readonly DuskProfile[],
  network: DuskNetwork | null
): DuskSession {
  const first = profiles[0];
  if (!first) return Object.freeze({ status: "locked", network });
  return Object.freeze({
    status: "connected",
    profile: first,
    profiles: Object.freeze([first, ...profiles.slice(1)] as const),
    network,
  });
}

const NETWORK_KEYS = ["chainId", "nodeUrl", "networkName"] as const;
const PROFILE_KEYS = ["profileId", "account", "name", "shieldedAddress"] as const;

function sameFields<K extends string>(
  a: Partial<Record<K, unknown>> | null,
  b: Partial<Record<K, unknown>> | null,
  keys: readonly K[]
): boolean {
  return a === b || (a !== null && b !== null && keys.every((key) => a[key] === b[key]));
}

function sameItems<T>(a: readonly T[], b: readonly T[], same: (x: T, y: T) => boolean): boolean {
  return a === b || (a.length === b.length && a.every((item, i) => same(item, b[i]!)));
}

function reconcileCapsWithNetwork(
  caps: DuskProviderCapabilities,
  liveNet: DuskNetwork | null
): DuskProviderCapabilities {
  if (!liveNet || sameFields(caps, liveNet, NETWORK_KEYS)) return caps;
  const { chainId: _c, nodeUrl: _n, networkName: _nn, ...rest } = caps;
  return Object.freeze({ ...rest, ...liveNet });
}

function sessionsEqual(a: DuskSession, b: DuskSession): boolean {
  if (a === b) return true;
  if (a.status === "disconnected" || b.status === "disconnected") return a.status === b.status;
  if (!sameFields(a.network, b.network, NETWORK_KEYS)) return false;
  if (a.status === "locked" || b.status === "locked") return a.status === b.status;
  return sameItems(a.profiles, b.profiles, (x, y) => sameFields(x, y, PROFILE_KEYS));
}

function snapshotsEqual(a: DuskWalletState, b: DuskWalletState): boolean {
  return (
    a.ready === b.ready &&
    a.preferredProviderMissing === b.preferredProviderMissing &&
    a.selectedProvider?.uuid === b.selectedProvider?.uuid &&
    a.capabilities === b.capabilities &&
    sameItems(a.providers, b.providers, Object.is) &&
    sessionsEqual(a.session, b.session)
  );
}

function withReadTimeout<T>(promise: Promise<T>, method: string, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new DuskError("timeout", `${method} timed out after ${timeoutMs}ms`, {
          code: ERROR_CODES.DISCONNECTED,
          data: { reason: "request_timeout", method, timeoutMs },
        })
      );
    }, timeoutMs);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * Multi-transport Dusk wallet session controller.
 *
 * Exposes a single immutable {@link DuskWalletState} snapshot with a discriminated
 * {@link DuskSession}, atomic provider selection, and `expected` context pinning.
 */
export class DuskWallet {
  private readonly _registry = new ProviderRegistry();
  private readonly _subs = new Set<(state: DuskWalletState) => void>();
  private readonly _storageKey: string | null;
  private readonly _autoRefresh: boolean;
  private readonly _readTimeoutMs: number;
  private readonly _nodeUrl: string | null;
  private readonly _expectedChainId: ChainId | null;
  private readonly _fetch: typeof fetch | undefined;
  private readonly _fixedProvider: boolean;

  private _ready = false;
  private _destroyed = false;
  private _selected: RegisteredProvider | null = null;
  private _userPinned = false;
  private _savedPref: StoredPreference | null = null;
  private _preferredMissing = false;

  private _session: DuskSession = DISCONNECTED_SESSION;
  private _capabilities: DuskProviderCapabilities | null = null;

  private _gen = 0;
  private _profilesRev = 0;
  private _networkRev = 0;
  private _notifySeq = 0;
  private _disconnectSeq = 0;
  private _connectingCount = 0;
  private _disconnectPendingCount = 0;
  private _deferredDisconnectEvents: Array<() => void> = [];
  private _liveNodeUrl: string | null = null;
  private _liveNodePropSnapshot: string | null = null;
  private _refreshInFlight: Promise<DuskWalletState> | null = null;
  private _unsubDiscovery: (() => void) | null = null;
  private _unsubProvider: (() => void) | null = null;
  private _snapshot: DuskWalletState;

  constructor(options: DuskWalletOptions = {}) {
    const timeout = options.providerReadTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
    if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) {
      throw new TypeError("providerReadTimeoutMs must be a positive finite number");
    }
    this._readTimeoutMs = timeout;
    this._autoRefresh = options.autoRefresh !== false;
    this._storageKey =
      options.storageKey === undefined ? DUSK_SELECTED_PROVIDER_STORAGE_KEY : options.storageKey;
    this._nodeUrl = options.nodeUrl !== undefined ? normalizeNodeUrl(options.nodeUrl) : null;
    if (options.nodeUrl !== undefined && !this._nodeUrl) {
      throw new TypeError("DuskWalletOptions.nodeUrl must be a valid HTTPS or loopback HTTP URL");
    }
    this._expectedChainId =
      options.expectedChainId !== undefined ? normalizeChainId(options.expectedChainId) : null;
    if (options.expectedChainId !== undefined && !this._expectedChainId) {
      throw new TypeError(`Invalid expectedChainId: ${options.expectedChainId}`);
    }
    this._fetch = options.fetch;
    this._fixedProvider = Boolean(options.provider);

    if (options.provider) {
      if (!isDuskProvider(options.provider)) {
        throw new TypeError("DuskWalletOptions.provider must be a valid DuskProvider");
      }
      const entry = this._registry.register(
        {
          info: {
            uuid: "direct-provider",
            name: "Dusk Wallet",
            icon: "",
            rdns: "network.dusk.direct",
            transport: "custom",
          },
          provider: options.provider,
        },
        "configured"
      )!;
      this._userPinned = true;
      this._ready = true;
      this._snapshot = this._buildSnapshot();
      this._bindProvider(entry);
      return;
    }

    for (const detail of options.providers ?? []) {
      this._registry.register(detail, "configured");
    }
    this._savedPref = readStoredPreference(this._storageKey);
    this._snapshot = this._buildSnapshot();

    if (options.autoDiscover !== false) {
      this._ensureDiscoverySubscribed(true);
    }

    this._reconcileSelection();
    if (typeof window === "undefined") {
      this._ready = true;
      this._snapshot = this._buildSnapshot();
    } else {
      queueMicrotask(() => {
        if (this._destroyed || this._ready) return;
        this._ready = true;
        this._notify();
      });
    }
  }

  /** Current immutable wallet snapshot. */
  get state(): DuskWalletState {
    return this._snapshot;
  }

  /** Currently selected low-level provider, or `null` if none is selected. */
  get provider(): DuskProvider | null {
    return this._selected?.provider ?? null;
  }

  /** Subscribe to wallet state changes. Immediately invokes `listener` with the current snapshot. */
  subscribe(listener: (state: DuskWalletState) => void): () => void {
    this._subs.add(listener);
    try {
      listener(this._snapshot);
    } catch {
      // isolate subscriber errors
    }
    return () => {
      this._subs.delete(listener);
    };
  }

  /** Re-dispatch window discovery to pick up late-injecting browser extensions. */
  discoverProviders(): readonly DuskProviderInfo[] {
    if (!this._destroyed && !this._fixedProvider && typeof window !== "undefined") {
      this._ensureDiscoverySubscribed(false);
      window.dispatchEvent(new Event(DUSK_REQUEST_PROVIDER_EVENT));
    }
    return this._snapshot.providers;
  }

  /** Explicitly select a registered provider by UUID and persist its RDNS preference. */
  selectProvider(providerId: string): boolean {
    if (this._destroyed) return false;
    const entry = this._registry.get(providerId);
    if (!entry) return false;

    this._rememberProvider(entry);
    if (this._isSelected(entry)) {
      this._notify();
      return true;
    }
    this._bindProvider(entry);
    return true;
  }

  /** Clear any saved provider preference and re-run provider selection. */
  clearPreferredProvider(): void {
    if (this._destroyed) return;
    this._savedPref = null;
    this._userPinned = false;
    this._preferredMissing = false;
    writeStoredPreference(this._storageKey, null);
    this._reconcileSelection();
  }

  /**
   * Synchronously prepare a web-wallet popup window inside a user click/tap gesture
   * before running async preflight work (e.g. balance checks or contract encoding).
   */
  prepareProviderGesture(providerId?: string, opts?: PrepareFromGestureOptions): boolean {
    return this._popupProvider(providerId)?.prepareFromGesture(opts) ?? false;
  }

  /**
   * Idempotently close an idle web-wallet popup opened by {@link prepareProviderGesture}
   * or `keepOpenForFlow` when preflight aborts before submitting. Never disturbs an active request.
   */
  closePreparedPopup(providerId?: string): void {
    this._popupProvider(providerId)?.closePreparedPopup();
  }

  /** Refresh capabilities and session state from the selected provider. Coalesces concurrent calls. */
  async refresh(): Promise<DuskWalletState> {
    if (this._destroyed || !this._selected) return this._snapshot;
    if (this._refreshInFlight) return this._refreshInFlight;

    const gen = this._gen;
    const profilesRev = this._profilesRev;
    const networkRev = this._networkRev;
    const provider = this._selected.provider;

    let run!: Promise<DuskWalletState>;
    run = (async (): Promise<DuskWalletState> => {
      try {
        const read = (method: string) => this._read(provider, method).catch(() => null);
        const [capsRes, profilesRes, chainRes] = await Promise.all([
          read("dusk_getCapabilities"),
          read("dusk_profiles"),
          read("dusk_chainId"),
        ]);

        if (this._destroyed || this._gen !== gen || this._disconnectPendingCount > 0) {
          return this._snapshot;
        }

        const profilesFresh = this._profilesRev === profilesRev;
        const networkFresh = this._networkRev === networkRev;

        const caps = freezeCapabilities(capsRes);
        if (caps) this._cacheCapabilities(caps, networkRev);

        // Protect against stale reads overwriting newer live profile or network events.
        if (profilesFresh || networkFresh) {
          const profiles = profilesFresh
            ? normalizeProfiles(Array.isArray(profilesRes) ? profilesRes : provider.profiles)
            : this._currentProfiles();

          const network: DuskNetwork | null = networkFresh
            ? this._resolveProviderNetwork(provider, {
                chainIdHint: normalizeChainId(chainRes),
                caps,
              })
            : this._currentNetwork();

          const authorized = profilesFresh
            ? provider.isAuthorized === true ||
              (provider.isAuthorized !== false && (profiles.length > 0 || network !== null))
            : this._session.status !== "disconnected";

          this._session = authorized ? authorizedSession(profiles, network) : DISCONNECTED_SESSION;
        }
        this._notify();
        return this._snapshot;
      } finally {
        if (this._refreshInFlight === run) this._refreshInFlight = null;
      }
    })();

    this._refreshInFlight = run;
    return run;
  }

  /**
   * Connect to the selected wallet (or provisionally connect `options.providerId` and open its popup
   * in the same synchronous user gesture without disturbing an already-connected wallet on cancel).
   */
  async connect(options: ConnectOptions = {}): Promise<readonly DuskProfile[]> {
    const entry = this._resolveProvider(options.providerId);

    // Must remain synchronous before any `await` to preserve transient popup user activation.
    // Only invoke prepareFromGesture here when keepOpenForFlow is explicitly specified; otherwise
    // `entry.provider.request()` opens the popup synchronously in this exact tick (single window.open).
    if (isWebPopupProvider(entry.provider) && options.keepOpenForFlow !== undefined) {
      entry.provider.prepareFromGesture({ keepOpenForFlow: options.keepOpenForFlow });
    }

    return this._interactive(
      entry,
      {
        method: "dusk_requestProfiles",
        ...(options.shieldedReceiveAddress ? { params: { shieldedReceiveAddress: true } } : {}),
      },
      {
        providerChanged: "Wallet provider changed while connecting",
        sessionChanged: "Wallet locked or disconnected while connecting",
      },
      (raw) => this._commitConnect(entry, raw)
    );
  }

  private _commitConnect(entry: RegisteredProvider, raw: unknown): readonly DuskProfile[] {
    const gen = this._gen;
    const isProvisional = !this._isSelected(entry);

    // Prefer the provider's synchronous profile snapshot when exposed (updated atomically from
    // response.state before promise resolution, and populated by v0.4.1 inpage.js as well),
    // but never let a stale retained provider.profiles unmask an explicit empty [] RPC reply.
    const propProfiles = Array.isArray(entry.provider.profiles)
      ? normalizeProfiles(entry.provider.profiles)
      : null;
    const returnedProfiles = normalizeProfiles(raw);
    const profiles =
      Array.isArray(raw) && returnedProfiles.length === 0
        ? returnedProfiles
        : (propProfiles ?? returnedProfiles);

    // If the provider explicitly reports unauthorized with no visible profiles, stay disconnected.
    if (profiles.length === 0 && entry.provider.isAuthorized === false) {
      if (!isProvisional) {
        this._profilesRev++;
        this._networkRev++;
        this._session = DISCONNECTED_SESSION;
        this._notify();
      }
      if (!this._destroyed && this._gen === gen) this._reconcileSelection();
      return profiles;
    }

    if (isProvisional) {
      this._bindProvider(entry, { skipAutoRefresh: true, silent: true });
    }
    const boundGen = this._gen;
    const network = this._resolveProviderNetwork(entry.provider);

    this._profilesRev++;
    this._networkRev++;
    this._session = authorizedSession(profiles, network);
    this._syncCachedCapabilitiesNetwork(network);
    this._rememberProvider(entry);
    this._notify();

    // Fetch static capabilities once if not yet cached, without re-querying profiles.
    if (!this._destroyed && this._gen === boundGen && !this._capabilities) {
      const capsNetRev = this._networkRev;
      void this._read(entry.provider, "dusk_getCapabilities")
        .then((res) => {
          if (this._destroyed || this._gen !== boundGen) return;
          const caps = freezeCapabilities(res);
          if (!caps) return;
          const networkFresh = this._networkRev === capsNetRev;
          this._cacheCapabilities(caps, capsNetRev);
          if (networkFresh && this._session.status !== "disconnected" && !this._session.network) {
            const net = normalizeNetwork(caps);
            if (net) this._session = authorizedSession(this._currentProfiles(), net);
          }
          this._notify();
        })
        .catch(() => {});
    }

    return profiles;
  }

  /**
   * Disconnect the current site from the selected wallet.
   * Only clears local session state if the wallet confirms disconnection (`true`).
   */
  async disconnect(): Promise<boolean> {
    const entry = this._resolveProvider();
    const gen = this._gen;
    if (this._disconnectPendingCount === 0) {
      this._deferredDisconnectEvents = [];
    }
    this._disconnectPendingCount++;
    let confirmed = false;
    try {
      const res = await (isWebPopupProvider(entry.provider)
        ? entry.provider.request<boolean>({ method: "dusk_disconnect" })
        : this._read<boolean>(entry.provider, "dusk_disconnect"));
      if (this._destroyed || this._gen !== gen) return Boolean(res);
      confirmed = Boolean(res);
      if (confirmed) this._markDisconnected();
      return confirmed;
    } catch (err) {
      throw toDuskError(err);
    } finally {
      if (this._gen === gen) {
        if (this._disconnectPendingCount > 0) this._disconnectPendingCount--;
        if (this._disconnectPendingCount === 0) {
          const deferred = this._deferredDisconnectEvents;
          this._deferredDisconnectEvents = [];
          if (!confirmed && !this._destroyed && deferred.length > 0) {
            for (const replay of deferred) replay();
          }
        }
      }
    }
  }

  /** Request explicit disclosure of the connected profile's shielded receive address. */
  async requestShieldedAddress(): Promise<ShieldedAddressResult> {
    const entry = this._resolveProvider();
    const wasAuthorized = entry.provider.isAuthorized === true;
    return this._interactive(
      entry,
      { method: "dusk_requestShieldedAddress" },
      {
        providerChanged: "Wallet provider changed during shielded address request",
        sessionChanged: "Wallet disconnected during shielded address request",
        revoked: () => entry.provider.isAuthorized === false && wasAuthorized,
      },
      (raw) => this._commitShieldedAddress(entry, raw)
    );
  }

  private _commitShieldedAddress(entry: RegisteredProvider, raw: unknown): ShieldedAddressResult {
    const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    const address = trimmed(rec ? rec.address : raw);
    if (!address) {
      this._reconcileSelection();
      throw new DuskError("internal", "Wallet returned an invalid shielded address response");
    }

    const propProfiles =
      Array.isArray(entry.provider.profiles) && entry.provider.profiles.length > 0
        ? normalizeProfiles(entry.provider.profiles)
        : null;
    const current = this._session.status === "connected" ? this._session.profile : null;
    const account = trimmed(rec?.account) || propProfiles?.[0]?.account || current?.account || "";
    const profileId =
      trimmed(rec?.profileId) ||
      propProfiles?.[0]?.profileId ||
      (current ? current.profileId : `account:0:${account}`);
    const chainId = normalizeChainId(rec?.chainId) ?? this._currentNetwork()?.chainId ?? undefined;

    if (propProfiles) {
      const updated = propProfiles.map((p) =>
        p.account === account && !p.shieldedAddress ? Object.freeze({ ...p, shieldedAddress: address }) : p
      );
      this._profilesRev++;
      this._session = authorizedSession(updated, this._resolveProviderNetwork(entry.provider));
    } else if (account) {
      const merged: DuskProfile = Object.freeze({
        ...(current?.account === account ? current : { profileId, account }),
        shieldedAddress: address,
      });
      this._profilesRev++;
      this._session = authorizedSession([merged], this._resolveProviderNetwork(entry.provider));
    }

    this._rememberProvider(entry);
    this._notify();
    return Object.freeze({ address, account, profileId, ...(chainId ? { chainId } : {}) });
  }

  /** Fetch capabilities from the selected provider. */
  async getCapabilities(): Promise<DuskProviderCapabilities> {
    const entry = this._resolveProvider();
    const gen = this._gen;
    const networkRev = this._networkRev;
    try {
      const caps = freezeCapabilities(await this._read(entry.provider, "dusk_getCapabilities"));
      if (!caps) throw new DuskError("internal", "Invalid capabilities response");
      if (this._destroyed || this._gen !== gen) return caps;
      const reconciled = this._cacheCapabilities(caps, networkRev);
      this._notify();
      return reconciled;
    } catch (err) {
      throw toDuskError(err);
    }
  }

  /**
   * Ensure the wallet is on `target`, switching if needed and verifying the final active chain.
   * Throws `DuskError("network_changed")` if the wallet did not confirm the requested target.
   */
  async ensureChain(target: SwitchChainParams): Promise<DuskNetwork> {
    const entry = this._resolveProvider();
    const params = this._normalizeSwitchTarget(target);
    const matches = (net: DuskNetwork | null): net is DuskNetwork => {
      if (!net) return false;
      if (params.chainId) return net.chainId === params.chainId;
      return Boolean(params.nodeUrl && net.nodeUrl === params.nodeUrl);
    };

    const current = this._currentNetwork();
    if (matches(current)) return current;

    const switched = await this._switchNetwork(entry, params);
    if (!matches(switched)) {
      throw new DuskError(
        "network_changed",
        `Wallet did not switch to requested network (${params.chainId ?? params.nodeUrl})`
      );
    }
    return switched;
  }

  private async _switchNetwork(
    entry: RegisteredProvider,
    params: { chainId?: ChainId; nodeUrl?: string }
  ): Promise<DuskNetwork | null> {
    const gen = this._gen;
    const networkRevBefore = this._networkRev;

    let switchRes: unknown;
    try {
      switchRes = await entry.provider.request({ method: "dusk_switchNetwork", params });
    } catch (err) {
      throw toDuskError(err);
    }
    if (this._destroyed || this._gen !== gen) {
      throw new DuskError("provider_changed", "Wallet provider changed during network switch");
    }

    const parsedSwitchRes = normalizeNetwork(switchRes as DuskNodePayload);
    const liveNet = this._resolveProviderNetwork(entry.provider);
    // If live network events arrived during dusk_switchNetwork (e.g. switch to A then back to B
    // before the RPC reply resolved), keep the fresher live state instead of an obsolete reply.
    let nextNet: DuskNetwork | null =
      this._networkRev !== networkRevBefore
        ? parsedSwitchRes && liveNet && parsedSwitchRes.chainId === liveNet.chainId && !liveNet.nodeUrl
          ? parsedSwitchRes
          : (liveNet ?? parsedSwitchRes)
        : (parsedSwitchRes ?? liveNet);
    const needsChainCheck = !nextNet || (params.chainId && nextNet.chainId !== params.chainId);
    const needsNodeCheck = Boolean(params.nodeUrl && nextNet?.nodeUrl !== params.nodeUrl);

    if (needsChainCheck || needsNodeCheck) {
      const checkNetRev = this._networkRev;
      const [liveChain, capsRaw] = await Promise.all([
        this._read(entry.provider, "dusk_chainId").catch(() => null),
        needsNodeCheck ? this._read(entry.provider, "dusk_getCapabilities").catch(() => null) : null,
      ]);
      if (this._destroyed || this._gen !== gen) {
        throw new DuskError("provider_changed", "Wallet provider changed during network switch");
      }
      const caps = freezeCapabilities(capsRaw);
      const liveAfterCheck = this._resolveProviderNetwork(entry.provider);
      if (caps) this._cacheCapabilities(caps, checkNetRev, liveAfterCheck);
      if (this._networkRev !== checkNetRev && liveAfterCheck) {
        nextNet = liveAfterCheck;
      } else {
        const cid = normalizeChainId(liveChain) ?? normalizeChainId(caps?.chainId) ?? nextNet?.chainId;
        if (cid) {
          const fromCapsMatch =
            params.nodeUrl &&
            caps?.nodeUrl === params.nodeUrl &&
            (!caps.chainId || caps.chainId === cid)
              ? normalizeNetwork({ ...caps, chainId: cid })
              : null;
          nextNet =
            fromCapsMatch ??
            this._resolveProviderNetwork(entry.provider, { chainIdHint: cid, caps }) ??
            (nextNet && nextNet.chainId === cid ? nextNet : Object.freeze({ chainId: cid }));
        }
      }
    }

    if (nextNet && this._session.status !== "disconnected") {
      this._networkRev++;
      const propNodeUrl = normalizeNodeUrl(entry.provider.node?.nodeUrl);
      if (nextNet.nodeUrl && nextNet.nodeUrl !== propNodeUrl) {
        this._liveNodeUrl = nextNet.nodeUrl;
        this._liveNodePropSnapshot = propNodeUrl;
      } else if (!nextNet.nodeUrl) {
        this._clearLiveNode();
      }
      this._session = authorizedSession(this._currentProfiles(), nextNet);
      this._syncCachedCapabilitiesNetwork(nextNet);
      this._notify();
    }
    return this._currentNetwork();
  }

  /**
   * Read the connected account's public balance in Lux.
   * Falls back to querying the Dusk node directly if the transport does not support `dusk_getPublicBalance`.
   */
  async getPublicBalance(account?: AccountId): Promise<PublicBalanceResult> {
    return this._readOrNode(
      "dusk_getPublicBalance",
      account ? { account } : undefined,
      "Wallet returned an invalid public balance",
      (res) => normalizeBalance(res.value, res.nonce),
      (node, ownAccount) => node.getPublicBalance(account?.trim() || ownAccount)
    );
  }

  /**
   * Read mempool gas-price statistics in Lux.
   * Falls back to querying the Dusk node directly if the transport does not support `dusk_estimateGas`.
   */
  async estimateGas(params?: { maxTransactions?: number }): Promise<GasPriceStats> {
    return this._readOrNode(
      "dusk_estimateGas",
      params || undefined,
      "Wallet returned an invalid gas price estimate",
      normalizeGasPrice,
      (node) => node.getGasPrice(params)
    );
  }

  /** Submit a transfer or contract call through the wallet with automatic + optional explicit `expected` pinning. */
  async sendTransaction(params: SendTransactionParams): Promise<TxResult> {
    let wireParams: Record<string, unknown>;
    try {
      wireParams = normalizeTransactionParams(params);
    } catch (err) {
      throw this._classifySendError(err, false);
    }
    return this._dispatchSendTransaction(wireParams, params.expected);
  }

  /** Sign an arbitrary message with automatic + optional explicit `expected` context pinning. */
  async signMessage(params: SignMessageParams): Promise<SignMessageResult> {
    const messageHex =
      typeof params.message === "string" ? params.message : `0x${bytesToHex(toBytes(params.message))}`;
    const wireParams = {
      message: messageHex,
      ...(params.domain !== undefined ? { domain: params.domain } : {}),
    };
    return this._request<SignMessageResult>("dusk_signMessage", wireParams, params.expected);
  }

  /** Sign EIP-712-style Dusk Typed Data v1 with automatic + optional explicit `expected` context pinning. */
  async signTypedData(params: SignTypedDataParams): Promise<SignTypedDataResult> {
    const { expected, ...wireParams } = params;
    return this._request<SignTypedDataResult>("dusk_signTypedData", wireParams, expected);
  }

  /** Sign an authentication challenge with automatic + optional explicit `expected` context pinning. */
  async signAuth(params: SignAuthParams): Promise<SignAuthResult> {
    const { expected, ...wireParams } = params;
    return this._request<SignAuthResult>("dusk_signAuth", wireParams, expected);
  }

  /** Suggest adding a DRC-20 / DRC-721 asset to the user's wallet. */
  async watchAsset(params: WatchAssetParams): Promise<boolean> {
    this._resolveProvider();
    let contractId: string;
    try {
      contractId = normalizeContractId(params.options.contractId);
    } catch (err) {
      throw invalidParams(err instanceof Error ? err.message : "Invalid contractId", err);
    }
    const wireParams = {
      type: params.type,
      options: {
        ...params.options,
        contractId,
        ...(typeof params.options.tokenId === "bigint"
          ? { tokenId: params.options.tokenId.toString() }
          : {}),
      },
    };
    return Boolean(await this._request("dusk_watchAsset", wireParams));
  }

  /** Hand a Dusk payment request link over to the wallet extension (requires user gesture). */
  async openPaymentLink(params: OpenPaymentLinkParams): Promise<boolean> {
    const entry = this._resolveProvider();
    try {
      return Boolean(
        await entry.provider.request({ method: "dusk_openPaymentLink", params: { link: params.link } })
      );
    } catch (err) {
      throw toDuskError(err);
    }
  }

  /**
   * Low-level RPC escape hatch (also used by ecosystem SDKs such as `@duskdomains/sdk`).
   * Routes `dusk_getPublicBalance` and `dusk_estimateGas` through the node fallback when needed.
   */
  async request<T = unknown>(
    method: string,
    params?: unknown,
    expected?: ExpectedContext
  ): Promise<T> {
    const cleanMethod = String(method ?? "").trim();
    if (!cleanMethod) throw invalidParams("RPC method must be a non-empty string");
    if (cleanMethod === "dusk_getPublicBalance") {
      const account =
        typeof params === "string"
          ? params
          : Array.isArray(params) && typeof params[0] === "string"
            ? params[0]
            : params && typeof params === "object" && typeof (params as { account?: unknown }).account === "string"
              ? (params as { account: string }).account
              : undefined;
      return (await this.getPublicBalance(account)) as T;
    }
    if (cleanMethod === "dusk_estimateGas") {
      const p =
        params && typeof params === "object" && !Array.isArray(params)
          ? (params as { maxTransactions?: number })
          : undefined;
      return (await this.estimateGas(p)) as T;
    }
    if (cleanMethod === "dusk_sendTransaction") {
      let wireParams = params;
      let mergedExpected: ExpectedContext | undefined;
      try {
        const normArg = normalizeExpectedContext(expected);
        if (params && typeof params === "object" && !Array.isArray(params) && "expected" in params) {
          const { expected: paramExpected, ...rest } = params as Record<string, unknown>;
          wireParams = rest;
          const normParam = normalizeExpectedContext(paramExpected as ExpectedContext | undefined);
          if (
            (normParam?.chainId && normArg?.chainId && normParam.chainId !== normArg.chainId) ||
            (normParam?.account && normArg?.account && normParam.account !== normArg.account)
          ) {
            throw new DuskError(
              "invalid_params",
              "Conflicting expected context in transaction params and request options",
              { code: ERROR_CODES.INVALID_PARAMS, submission: "not_sent" }
            );
          }
          mergedExpected =
            normParam || normArg ? Object.freeze({ ...(normParam ?? {}), ...(normArg ?? {}) }) : undefined;
        } else {
          mergedExpected = normArg;
        }
      } catch (err) {
        throw this._classifySendError(err, false);
      }
      return (await this._dispatchSendTransaction(wireParams, mergedExpected)) as T;
    }
    return this._request<T>(cleanMethod, params, expected);
  }

  /**
   * Release all listeners, subscriptions, and any configured web-wallet popup providers
   * supplied via `options.providers`.
   */
  destroy(): void {
    if (this._destroyed) return;
    this._destroyed = true;
    this._gen++;
    this._profilesRev++;
    this._networkRev++;
    this._unsubDiscovery?.();
    this._unsubDiscovery = null;
    this._unsubProvider?.();
    this._unsubProvider = null;
    this._subs.clear();
    if (!this._fixedProvider) {
      for (const entry of this._registry.entries()) {
        if (entry.source === "configured" && isWebPopupProvider(entry.provider)) {
          entry.provider.destroy();
        }
      }
    }
  }

  private _ensureDiscoverySubscribed(requestOnStart: boolean): void {
    if (this._unsubDiscovery || this._destroyed || this._fixedProvider) return;
    this._unsubDiscovery = subscribeDuskProviders(
      (detail) => {
        if (this._destroyed) return;
        const added = this._registry.register(detail, "discovered");
        if (!added) return;
        this._reconcileSelection();
      },
      { requestOnStart }
    );
  }

  // ------------------------------
  // Internals
  // ------------------------------

  private _requireAlive(): void {
    if (this._destroyed) {
      throw new DuskError("disconnected", "DuskWallet has been destroyed", {
        code: ERROR_CODES.DISCONNECTED,
      });
    }
  }

  private _resolveProvider(providerId?: string): RegisteredProvider {
    this._requireAlive();
    if (providerId) {
      const found = this._registry.get(providerId);
      if (!found) {
        throw new DuskError("not_installed", `Wallet provider not found: ${providerId}`);
      }
      return found;
    }
    if (!this._selected) {
      throw new DuskError(
        "not_installed",
        this._registry.entries().length > 0
          ? "No wallet selected; select a provider first"
          : "No Dusk wallet provider is available"
      );
    }
    return this._selected;
  }

  private _isSelected(entry: RegisteredProvider): boolean {
    return this._selected?.info.uuid === entry.info.uuid;
  }

  /** Popup transport of `providerId` or the selected provider, or `null` when it is not one. */
  private _popupProvider(providerId?: string): DuskWebPopupProvider | null {
    if (this._destroyed) return null;
    const target = providerId ? this._registry.get(providerId) : this._selected;
    return target && isWebPopupProvider(target.provider) ? target.provider : null;
  }

  /** Pin `entry` as the user's choice and persist it. */
  private _rememberProvider(entry: RegisteredProvider): void {
    this._userPinned = true;
    this._savedPref = Object.freeze({ rdns: entry.info.rdns });
    this._preferredMissing = false;
    if (!this._fixedProvider) writeStoredPreference(this._storageKey, entry.info);
  }

  /** Read-only provider RPC bounded by `providerReadTimeoutMs`. */
  private _read<T = unknown>(provider: DuskProvider, method: string, params?: unknown): Promise<T> {
    return withReadTimeout(
      provider.request<T>({ method, ...(params !== undefined ? { params } : {}) }),
      method,
      this._readTimeoutMs
    );
  }

  /**
   * Run an interactive account request, holding off automatic provider re-selection until it settles.
   * `commit` runs in the same tick as the staleness checks, so no event can land between them.
   */
  private async _interactive<T>(
    entry: RegisteredProvider,
    request: DuskRpcRequest,
    guard: { providerChanged: string; sessionChanged: string; revoked?: () => boolean },
    commit: (raw: unknown) => T
  ): Promise<T> {
    const gen = this._gen;
    const disconnectBefore = this._disconnectSeq;
    // A provider that is not selected yet has no bound listeners, so watch its disconnects here.
    const isProvisional = !this._isSelected(entry);
    let provisionalDisconnected = false;
    const onProvisionalDisconnect = () => {
      provisionalDisconnected = true;
    };
    if (isProvisional) entry.provider.on("disconnect", onProvisionalDisconnect);
    this._connectingCount++;

    /** Release the hold; returns false when the wallet was destroyed or rebound meanwhile. */
    const settle = (): boolean => {
      if (isProvisional) entry.provider.off("disconnect", onProvisionalDisconnect);
      if (this._gen !== gen) return false;
      if (this._connectingCount > 0) this._connectingCount--;
      return !this._destroyed;
    };

    let raw: unknown;
    try {
      raw = await entry.provider.request(request);
    } catch (err) {
      if (settle()) this._reconcileSelection();
      throw toDuskError(err);
    }
    if (!settle()) throw new DuskError("provider_changed", guard.providerChanged);
    if (
      provisionalDisconnected ||
      (!isProvisional && this._disconnectSeq !== disconnectBefore) ||
      guard.revoked?.()
    ) {
      this._reconcileSelection();
      throw changedError("session_changed", guard.sessionChanged);
    }
    return commit(raw);
  }

  private _currentProfiles(): readonly DuskProfile[] {
    return this._session.status === "connected" ? this._session.profiles : [];
  }

  private _currentNetwork(): DuskNetwork | null {
    return this._session.status === "disconnected" ? null : this._session.network;
  }

  /** Cache capabilities fetched at `networkRev`, keeping any network the session has moved to since. */
  private _cacheCapabilities(
    caps: DuskProviderCapabilities,
    networkRev: number,
    liveNet: DuskNetwork | null = this._currentNetwork()
  ): DuskProviderCapabilities {
    this._capabilities =
      this._networkRev === networkRev ? caps : reconcileCapsWithNetwork(caps, liveNet);
    return this._capabilities;
  }

  private _clearLiveNode(): void {
    this._liveNodeUrl = null;
    this._liveNodePropSnapshot = null;
  }

  private _markDisconnected(): void {
    this._disconnectSeq++;
    this._profilesRev++;
    this._networkRev++;
    this._deferredDisconnectEvents = [];
    this._clearLiveNode();
    this._session = DISCONNECTED_SESSION;
    this._notify();
  }

  private _syncCachedCapabilitiesNetwork(net: DuskNetwork | null): void {
    if (!this._capabilities || !net) return;
    this._capabilities = reconcileCapsWithNetwork(this._capabilities, net);
  }

  private _resolveProviderNetwork(
    provider: DuskProvider,
    opts: { chainIdHint?: ChainId | null; caps?: DuskProviderCapabilities | null } = {}
  ): DuskNetwork | null {
    const prevNet = this._currentNetwork();
    const propNode = normalizeNetwork(provider.node);
    const propChainId = normalizeChainId(provider.chainId);
    const capsChainId = normalizeChainId(opts.caps?.chainId);
    const chainId =
      opts.chainIdHint ??
      propChainId ??
      propNode?.chainId ??
      capsChainId ??
      prevNet?.chainId ??
      null;

    // Keep the live duskNodeChanged URL while provider.node still holds the pre-event snapshot.
    if (
      this._liveNodeUrl &&
      prevNet &&
      (!chainId || prevNet.chainId === chainId) &&
      (!propNode || propNode.nodeUrl === this._liveNodePropSnapshot)
    ) {
      return prevNet;
    }

    if (propNode && (!chainId || propNode.chainId === chainId)) {
      return propNode;
    }

    if (opts.caps?.nodeUrl && chainId && (!opts.caps.chainId || opts.caps.chainId === chainId)) {
      const fromCaps = normalizeNetwork({ ...opts.caps, chainId });
      if (fromCaps) return fromCaps;
    }

    if (prevNet && (!chainId || prevNet.chainId === chainId) && prevNet.nodeUrl) {
      return prevNet;
    }

    if (chainId) return Object.freeze({ chainId });
    return prevNet;
  }

  private _normalizeSwitchTarget(target: SwitchChainParams): { chainId?: ChainId; nodeUrl?: string } {
    if (target && typeof target === "object") {
      if (target.chainId !== undefined) {
        const chainId = normalizeChainId(target.chainId);
        if (!chainId) throw invalidParams(`Invalid chainId: ${String(target.chainId)}`);
        return { chainId };
      }
      if (target.nodeUrl !== undefined) {
        const nodeUrl = normalizeNodeUrl(target.nodeUrl);
        if (!nodeUrl) throw invalidParams(`Invalid nodeUrl: ${String(target.nodeUrl)}`);
        return { nodeUrl };
      }
    }
    throw invalidParams("switchNetwork requires { chainId } or { nodeUrl }");
  }

  private _assertExpectedLocally(expected: ExpectedContext): void {
    const currentNet = this._currentNetwork();
    if (expected.chainId) {
      if (this._session.status === "disconnected") {
        throw changedError("context_changed", `Wallet is disconnected, expected ${expected.chainId}`);
      }
      if (currentNet && currentNet.chainId !== expected.chainId) {
        throw changedError(
          "context_changed",
          `Wallet is on ${currentNet.chainId}, expected ${expected.chainId}`
        );
      }
    }
    if (expected.account) {
      if (this._session.status !== "connected") {
        throw changedError("context_changed", "Wallet is not connected to the expected account");
      }
      if (this._session.profile.account !== expected.account) {
        throw changedError("context_changed", "Connected wallet profile changed before signing");
      }
    }
  }

  private _resolvePinnedExpected(explicit?: ExpectedContext): ExpectedContext | undefined {
    const normalized = normalizeExpectedContext(explicit);
    if (this._session.status !== "connected") return normalized;
    return Object.freeze({
      ...(this._session.network ? { chainId: this._session.network.chainId } : {}),
      account: this._session.profile.account,
      ...(normalized ?? {}),
    });
  }

  /**
   * Classify a failed send. Any uncertainty signal wins; otherwise the failure is `"not_sent"` only
   * when it happened before dispatch or proves nothing was broadcast, and unknown in every other case.
   */
  private _classifySendError(err: unknown, dispatched: boolean): DuskError {
    const uncertainty = inspectOutcomeUncertainty(err);
    const dErr = toDuskError(err);
    const data = plainRecord(dErr.data);
    const uncertain =
      uncertainty.uncertain || dErr.submission === "unknown" || dErr.reason === "outcome_unknown";
    if (
      !uncertain &&
      (!dispatched ||
        data?.sent === false ||
        dErr.submission === "not_sent" ||
        NOT_SENT_REASONS.has(dErr.reason) ||
        NOT_SENT_CODES.has(dErr.code))
    ) {
      return asNotSent(dErr);
    }
    const hash = uncertainty.hash || trimmed(data?.hash);
    return outcomeUnknownError(
      uncertainty.message ?? DEFAULT_OUTCOME_UNKNOWN_MESSAGE,
      { ...data, ...uncertainty.data, ...(hash ? { hash } : {}) },
      dErr
    );
  }

  /** Resolve the provider and the context a request must run in, failing closed on a local mismatch. */
  private _prepareRequest(
    expected: ExpectedContext | undefined,
    autoPin: boolean
  ): { provider: DuskProvider; pinned: { expected?: ExpectedContext } } {
    const { provider } = this._resolveProvider();
    const context = autoPin ? this._resolvePinnedExpected(expected) : normalizeExpectedContext(expected);
    if (!context) return { provider, pinned: {} };
    this._assertExpectedLocally(context);
    return { provider, pinned: { expected: context } };
  }

  private async _dispatchSendTransaction(
    wireParams: unknown,
    explicitExpected?: ExpectedContext
  ): Promise<TxResult> {
    let ready: ReturnType<DuskWallet["_prepareRequest"]>;
    try {
      ready = this._prepareRequest(explicitExpected, true);
    } catch (err) {
      throw this._classifySendError(err, false);
    }

    let res: Record<string, unknown>;
    try {
      // Never discard a completed transaction hash if selection changes after dispatch.
      res = await ready.provider.request<Record<string, unknown>>({
        method: "dusk_sendTransaction",
        params: wireParams,
        ...ready.pinned,
      });
    } catch (err) {
      throw this._classifySendError(err, true);
    }

    let hash: string;
    try {
      if (typeof res?.hash !== "string" || !res.hash.trim()) {
        throw new TypeError("Missing transaction hash");
      }
      hash = normalizeTxHash(res.hash);
    } catch (parseErr) {
      throw outcomeUnknownError(
        "Wallet returned an invalid transaction result. Check your wallet activity before trying again.",
        null,
        parseErr
      );
    }
    // Never let malformed optional metadata discard a valid completed transaction hash.
    const nonce =
      typeof res.nonce === "string" || typeof res.nonce === "number" || typeof res.nonce === "bigint"
        ? String(res.nonce)
        : undefined;
    let nullifiers: readonly string[] | undefined;
    if (Array.isArray(res.nullifiers)) {
      const valid = res.nullifiers.filter((item): item is string => typeof item === "string");
      if (valid.length === res.nullifiers.length) {
        nullifiers = Object.freeze(valid);
      }
    }
    return Object.freeze({
      hash,
      ...(nonce !== undefined ? { nonce } : {}),
      ...(nullifiers ? { nullifiers } : {}),
    });
  }

  /** Dispatch one RPC, pinning the session context on the methods that sign or send. */
  private async _request<T>(
    method: string,
    params: unknown,
    explicitExpected?: ExpectedContext
  ): Promise<T> {
    const { provider, pinned } = this._prepareRequest(explicitExpected, PINNABLE_METHODS.has(method));
    try {
      // Never discard a completed signature if selection changes after dispatch.
      return await provider.request<T>({
        method,
        ...(params !== undefined ? { params } : {}),
        ...pinned,
      });
    } catch (err) {
      throw toDuskError(err);
    }
  }

  /** Read through the wallet, or directly from the Dusk node when the transport lacks `method`. */
  private async _readOrNode<T>(
    method: string,
    params: unknown,
    invalidMessage: string,
    parse: (res: Record<string, unknown>) => T,
    fromNode: (node: DuskNodeClient, ownAccount: AccountId) => Promise<T>
  ): Promise<T> {
    const { provider } = this._resolveProvider();
    const methods = this._capabilities?.methods;
    if (!isWebPopupProvider(provider) && (!methods || methods.includes(method))) {
      try {
        const res = await this._read<Record<string, unknown>>(provider, method, params);
        if (!res || typeof res !== "object") throw new DuskError("internal", invalidMessage);
        try {
          return parse(res);
        } catch (cause) {
          throw new DuskError("internal", invalidMessage, { cause });
        }
      } catch (err) {
        const dErr = toDuskError(err);
        if (dErr.reason !== "unsupported") throw dErr;
      }
    }
    this._requireAlive();
    const { node, ownAccount } = this._fallbackNode();
    try {
      return await fromNode(node, ownAccount);
    } catch (err) {
      throw toDuskError(err);
    }
  }

  /** Node client for reads the transport omits; requires a connected session on the expected chain. */
  private _fallbackNode(): { node: DuskNodeClient; ownAccount: AccountId } {
    if (this._session.status !== "connected") {
      throw new DuskError("unauthorized", "Site is not connected to a Dusk wallet", {
        code: ERROR_CODES.UNAUTHORIZED,
      });
    }
    const { network, profile } = this._session;
    if (this._expectedChainId && network?.chainId !== this._expectedChainId) {
      throw new DuskError(
        "disconnected",
        `Wallet is connected to ${network?.chainId ?? "an unknown network"}, expected ${this._expectedChainId}`,
        { code: ERROR_CODES.DISCONNECTED }
      );
    }
    const baseUrl = this._nodeUrl ?? network?.nodeUrl;
    if (!baseUrl) {
      throw new DuskError(
        "unsupported",
        "No Dusk node URL is available for node read fallback; pass nodeUrl to createDuskWallet",
        { code: ERROR_CODES.UNSUPPORTED }
      );
    }
    const node = createDuskNodeClient({ baseUrl, ...(this._fetch ? { fetch: this._fetch } : {}) });
    return { node, ownAccount: profile.account };
  }

  private _reconcileSelection(): void {
    const entries = this._registry.entries();

    if (
      this._connectingCount > 0 ||
      (this._selected && (this._userPinned || this._session.status !== "disconnected"))
    ) {
      this._notify();
      return;
    }

    const choice = chooseProvider(entries, this._savedPref);
    if (choice.kind === "matched") {
      this._preferredMissing = false;
      if (this._savedPref) this._userPinned = true;
      if (this._isSelected(choice.entry)) this._notify();
      else this._bindProvider(choice.entry);
      return;
    }

    this._preferredMissing = choice.kind === "missing";
    if (this._selected) this._resetBinding();
    this._notify();
  }

  /** Drop the current provider with its listeners and session, and invalidate all pending work. */
  private _resetBinding(): void {
    this._gen++;
    this._profilesRev++;
    this._networkRev++;
    this._connectingCount = 0;
    this._refreshInFlight = null;
    this._disconnectPendingCount = 0;
    this._deferredDisconnectEvents = [];
    this._clearLiveNode();
    this._unsubProvider?.();
    this._unsubProvider = null;
    this._selected = null;
    this._session = DISCONNECTED_SESSION;
    this._capabilities = null;
  }

  private _bindProvider(
    entry: RegisteredProvider,
    opts: { skipAutoRefresh?: boolean; silent?: boolean } = {}
  ): void {
    this._resetBinding();
    this._selected = entry;
    const gen = this._gen;
    const p = entry.provider;

    const isCurrent = () => !this._destroyed && this._gen === gen;
    /** Ignore events of a stale binding, and queue the rest while a disconnect is undecided. */
    const deferrable = (handle: (payload: unknown) => void) => {
      const run = (payload: unknown): void => {
        if (!isCurrent()) return;
        if (this._disconnectPendingCount > 0) {
          this._deferredDisconnectEvents.push(() => run(payload));
          return;
        }
        handle(payload);
      };
      return run;
    };
    const applyLiveNetwork = (net: DuskNetwork) => {
      const profiles = Array.isArray(p.profiles) ? normalizeProfiles(p.profiles) : this._currentProfiles();
      this._session = authorizedSession(profiles, net);
      this._syncCachedCapabilitiesNetwork(net);
      this._notify();
    };

    const handlers: readonly [event: string, handler: (payload: unknown) => void][] = [
      [
        "connect",
        deferrable((payload) => {
          const hintChain =
            payload && typeof payload === "object"
              ? normalizeChainId((payload as { chainId?: unknown }).chainId)
              : null;
          const net = this._resolveProviderNetwork(p, { chainIdHint: hintChain });
          const profiles = normalizeProfiles(p.profiles);
          this._profilesRev++;
          this._networkRev++;
          this._session = authorizedSession(profiles.length > 0 ? profiles : this._currentProfiles(), net);
          this._syncCachedCapabilitiesNetwork(net);
          this._notify();
          // Only trigger a refresh for legacy providers that do not expose synchronous profiles.
          if (this._autoRefresh && p.profiles === undefined && !this._refreshInFlight) {
            void this.refresh().catch(() => {});
          }
        }),
      ],
      [
        "disconnect",
        () => {
          if (isCurrent()) this._markDisconnected();
        },
      ],
      [
        "profilesChanged",
        deferrable((raw) => {
          this._profilesRev++;
          if (p.isAuthorized === false) {
            this._session = DISCONNECTED_SESSION;
            this._notify();
            return;
          }
          const profiles = normalizeProfiles(raw);
          const net = this._resolveProviderNetwork(p);
          if (profiles.length > 0 || p.isAuthorized === true || this._session.status !== "disconnected") {
            this._session = authorizedSession(profiles, net);
          }
          this._notify();
        }),
      ],
      [
        "chainChanged",
        deferrable((rawChainId) => {
          const chainId = normalizeChainId(rawChainId);
          if (!chainId) return;
          if (this._session.status === "disconnected" && p.isAuthorized !== true) return;
          this._networkRev++;
          this._clearLiveNode();
          const nodeFromProp = normalizeNetwork(p.node);
          applyLiveNetwork(nodeFromProp?.chainId === chainId ? nodeFromProp : Object.freeze({ chainId }));
        }),
      ],
      [
        "duskNodeChanged",
        deferrable((payload) => {
          const net = normalizeNetwork(payload as DuskNodePayload);
          if (!net) return;
          if (this._session.status === "disconnected" && p.isAuthorized !== true) return;
          this._networkRev++;
          this._liveNodeUrl = net.nodeUrl ?? null;
          this._liveNodePropSnapshot = normalizeNodeUrl(p.node?.nodeUrl);
          applyLiveNetwork(net);
        }),
      ],
    ];
    for (const [event, handler] of handlers) p.on(event, handler);
    this._unsubProvider = () => {
      for (const [event, handler] of handlers) p.off(event, handler);
    };

    // Hydrate immediately if provider properties are already populated synchronously.
    if (p.isAuthorized === true) {
      this._session = authorizedSession(normalizeProfiles(p.profiles), this._resolveProviderNetwork(p));
    }

    if (!opts.silent) {
      this._notify();
    }
    if (this._autoRefresh && !opts.skipAutoRefresh) {
      void this.refresh().catch(() => {});
    }
  }

  private _buildSnapshot(): DuskWalletState {
    return Object.freeze({
      ready: this._ready,
      providers: this._registry.infos(),
      selectedProvider: this._selected?.info ?? null,
      preferredProviderMissing: this._preferredMissing,
      session: this._session,
      capabilities: this._capabilities,
    });
  }

  private _notify(): void {
    const next = this._buildSnapshot();
    if (snapshotsEqual(this._snapshot, next)) return;
    this._snapshot = next;
    const seq = ++this._notifySeq;
    for (const fn of [...this._subs]) {
      if (this._notifySeq !== seq) return;
      if (!this._subs.has(fn)) continue;
      try {
        fn(next);
      } catch {
        // isolate subscriber errors
      }
    }
  }
}

/** Create a new {@link DuskWallet} session controller. */
export function createDuskWallet(options?: DuskWalletOptions): DuskWallet {
  return new DuskWallet(options);
}
