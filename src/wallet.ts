import {
  DUSK_SELECTED_PROVIDER_STORAGE_KEY,
  isDuskProvider,
  subscribeDuskProviders,
} from "./discovery.js";
import {
  DEFAULT_OUTCOME_UNKNOWN_MESSAGE,
  DuskError,
  ERROR_CODES,
  inspectOutcomeUncertainty,
  toDuskError,
} from "./errors.js";
import { createDuskNodeClient } from "./node.js";
import { isWebPopupProvider, type PrepareFromGestureOptions } from "./popup/provider.js";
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
  bytesToHex,
  normalizeChainId,
  normalizeContractId,
  normalizeExpectedContext,
  normalizeNetwork,
  normalizeNodeUrl,
  normalizeProfiles,
  normalizeTransactionParams,
  normalizeTxHash,
  normalizeU64String,
  toBytes,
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
const PINNABLE_RPC_METHODS = new Set([
  "dusk_sendTransaction",
  "dusk_signMessage",
  "dusk_signTypedData",
  "dusk_signAuth",
]);

function freezeCapabilities(raw: unknown): DuskProviderCapabilities | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const provider = typeof r.provider === "string" && r.provider.trim() ? r.provider.trim() : "unknown";
  const chainId = normalizeChainId(r.chainId) ?? undefined;
  const nodeUrl = normalizeNodeUrl(r.nodeUrl) ?? undefined;
  const networkName =
    typeof r.networkName === "string" && r.networkName.trim() ? r.networkName.trim() : undefined;
  const walletVersion =
    typeof r.walletVersion === "string" && r.walletVersion.trim() ? r.walletVersion.trim() : undefined;
  const methods = Array.isArray(r.methods)
    ? Object.freeze(r.methods.filter((m): m is string => typeof m === "string"))
    : undefined;
  const txKinds = Array.isArray(r.txKinds)
    ? Object.freeze(
        r.txKinds.filter((k): k is "transfer" | "contract_call" => k === "transfer" || k === "contract_call")
      )
    : undefined;
  const limitsRaw = r.limits && typeof r.limits === "object" && !Array.isArray(r.limits)
    ? (r.limits as Record<string, unknown>)
    : null;
  const limits = limitsRaw
    ? Object.freeze({
        ...(typeof limitsRaw.maxFnArgsBytes === "number" ? { maxFnArgsBytes: limitsRaw.maxFnArgsBytes } : {}),
        ...(typeof limitsRaw.maxFnNameChars === "number" ? { maxFnNameChars: limitsRaw.maxFnNameChars } : {}),
        ...(typeof limitsRaw.maxMemoBytes === "number" ? { maxMemoBytes: limitsRaw.maxMemoBytes } : {}),
      })
    : undefined;
  const featRaw = r.features && typeof r.features === "object" && !Array.isArray(r.features)
    ? (r.features as Record<string, unknown>)
    : null;
  const features = featRaw
    ? Object.freeze({
        ...(typeof featRaw.shieldedRead === "boolean" ? { shieldedRead: featRaw.shieldedRead } : {}),
        ...(typeof featRaw.shieldedRecipients === "boolean" ? { shieldedRecipients: featRaw.shieldedRecipients } : {}),
        ...(typeof featRaw.shieldedReceiveAddress === "boolean"
          ? { shieldedReceiveAddress: featRaw.shieldedReceiveAddress }
          : {}),
        ...(typeof featRaw.signMessage === "boolean" ? { signMessage: featRaw.signMessage } : {}),
        ...(typeof featRaw.signTypedData === "boolean" ? { signTypedData: featRaw.signTypedData } : {}),
        ...(Array.isArray(featRaw.signTypedDataVersions)
          ? {
              signTypedDataVersions: Object.freeze(
                featRaw.signTypedDataVersions.filter((n): n is number => typeof n === "number")
              ),
            }
          : {}),
        ...(typeof featRaw.signAuth === "boolean" ? { signAuth: featRaw.signAuth } : {}),
        ...(typeof featRaw.contractCallPrivacy === "boolean"
          ? { contractCallPrivacy: featRaw.contractCallPrivacy }
          : {}),
        ...(typeof featRaw.watchAsset === "boolean" ? { watchAsset: featRaw.watchAsset } : {}),
      })
    : undefined;

  return Object.freeze({
    provider,
    ...(walletVersion ? { walletVersion } : {}),
    ...(chainId ? { chainId } : {}),
    ...(nodeUrl ? { nodeUrl } : {}),
    ...(networkName ? { networkName } : {}),
    ...(methods ? { methods } : {}),
    ...(txKinds ? { txKinds } : {}),
    ...(limits ? { limits } : {}),
    ...(features ? { features } : {}),
  });
}

function makeConnectedSession(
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

function reconcileCapsWithNetwork(
  caps: DuskProviderCapabilities,
  liveNet: DuskNetwork | null
): DuskProviderCapabilities {
  if (!liveNet) return caps;
  const nextNodeUrl = liveNet.nodeUrl ?? undefined;
  const nextNetworkName = liveNet.networkName ?? undefined;
  if (
    caps.chainId === liveNet.chainId &&
    caps.nodeUrl === nextNodeUrl &&
    caps.networkName === nextNetworkName
  ) {
    return caps;
  }
  const { chainId: _c, nodeUrl: _n, networkName: _nn, ...rest } = caps;
  return Object.freeze({
    ...rest,
    chainId: liveNet.chainId,
    ...(nextNodeUrl ? { nodeUrl: nextNodeUrl } : {}),
    ...(nextNetworkName ? { networkName: nextNetworkName } : {}),
  });
}

function networksEqual(a: DuskNetwork | null, b: DuskNetwork | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.chainId === b.chainId && a.nodeUrl === b.nodeUrl && a.networkName === b.networkName;
}

function profilesEqual(a: readonly DuskProfile[], b: readonly DuskProfile[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.profileId !== y.profileId ||
      x.account !== y.account ||
      x.name !== y.name ||
      x.shieldedAddress !== y.shieldedAddress
    ) {
      return false;
    }
  }
  return true;
}

function sessionsEqual(a: DuskSession, b: DuskSession): boolean {
  if (a === b) return true;
  if (a.status !== b.status) return false;
  if (a.status === "disconnected") return true;
  if (b.status === "disconnected") return false;
  if (!networksEqual(a.network, b.network)) return false;
  if (a.status === "locked") return true;
  if (b.status === "locked") return false;
  return profilesEqual(a.profiles, b.profiles);
}

function snapshotsEqual(a: DuskWalletState, b: DuskWalletState): boolean {
  if (a === b) return true;
  if (
    a.ready !== b.ready ||
    a.preferredProviderMissing !== b.preferredProviderMissing ||
    a.selectedProvider?.uuid !== b.selectedProvider?.uuid ||
    a.capabilities !== b.capabilities ||
    a.providers.length !== b.providers.length
  ) {
    return false;
  }
  for (let i = 0; i < a.providers.length; i++) {
    if (a.providers[i] !== b.providers[i]) return false;
  }
  return sessionsEqual(a.session, b.session);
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
      window.dispatchEvent(new Event("dusk:requestProvider"));
    }
    return this._snapshot.providers;
  }

  /** Explicitly select a registered provider by UUID and persist its RDNS preference. */
  selectProvider(providerId: string): boolean {
    if (this._destroyed) return false;
    const entry = this._registry.get(providerId);
    if (!entry) return false;

    this._userPinned = true;
    this._savedPref = Object.freeze({ rdns: entry.info.rdns });
    this._preferredMissing = false;
    if (!this._fixedProvider) {
      writeStoredPreference(this._storageKey, entry.info);
    }

    if (this._selected?.info.uuid === entry.info.uuid) {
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
    if (this._destroyed) return false;
    const target = providerId ? this._registry.get(providerId) : this._selected;
    if (!target || !isWebPopupProvider(target.provider)) return false;
    return target.provider.prepareFromGesture(opts);
  }

  /**
   * Idempotently close an idle web-wallet popup opened by {@link prepareProviderGesture}
   * or `keepOpenForFlow` when preflight aborts before submitting. Never disturbs an active request.
   */
  closePreparedPopup(providerId?: string): void {
    if (this._destroyed) return;
    const target = providerId ? this._registry.get(providerId) : this._selected;
    if (target && isWebPopupProvider(target.provider)) {
      target.provider.closePreparedPopup();
    }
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
        const [capsRes, profilesRes, chainRes] = await Promise.all([
          withReadTimeout(
            provider.request({ method: "dusk_getCapabilities" }),
            "dusk_getCapabilities",
            this._readTimeoutMs
          ).catch(() => null),
          withReadTimeout(
            provider.request({ method: "dusk_profiles" }),
            "dusk_profiles",
            this._readTimeoutMs
          ).catch(() => null),
          withReadTimeout(
            provider.request({ method: "dusk_chainId" }),
            "dusk_chainId",
            this._readTimeoutMs
          ).catch(() => null),
        ]);

        if (this._destroyed || this._gen !== gen || this._disconnectPendingCount > 0) {
          return this._snapshot;
        }

        const profilesFresh = this._profilesRev === profilesRev;
        const networkFresh = this._networkRev === networkRev;

        const caps = freezeCapabilities(capsRes);
        if (caps) {
          this._capabilities = networkFresh
            ? caps
            : reconcileCapsWithNetwork(caps, this._currentNetwork());
        }

        // Protect against stale reads overwriting newer live profile or network events.
        if (profilesFresh || networkFresh) {
          const profiles = profilesFresh
            ? (Array.isArray(profilesRes) ? normalizeProfiles(profilesRes) : null) ??
              (Array.isArray(provider.profiles) && provider.profiles.length > 0
                ? normalizeProfiles(provider.profiles)
                : Object.freeze([]))
            : this._session.status === "connected"
              ? this._session.profiles
              : Object.freeze([]);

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

          this._session = !authorized ? DISCONNECTED_SESSION : makeConnectedSession(profiles, network);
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
    const isProvisional = this._selected?.info.uuid !== entry.info.uuid;

    // Must remain synchronous before any `await` to preserve transient popup user activation.
    // Only invoke prepareFromGesture here when keepOpenForFlow is explicitly specified; otherwise
    // `entry.provider.request()` opens the popup synchronously in this exact tick (single window.open).
    if (isWebPopupProvider(entry.provider) && options.keepOpenForFlow !== undefined) {
      entry.provider.prepareFromGesture({ keepOpenForFlow: options.keepOpenForFlow });
    }

    const gen = this._gen;
    const disconnectBefore = this._disconnectSeq;
    const params = options.shieldedReceiveAddress ? { shieldedReceiveAddress: true } : undefined;
    let provisionalDisconnected = false;
    const onProvisionalDisconnect = () => {
      provisionalDisconnected = true;
    };
    if (isProvisional) {
      entry.provider.on("disconnect", onProvisionalDisconnect);
    }

    this._connectingCount++;
    let counted = true;
    const releaseConnecting = () => {
      if (counted && this._gen === gen && this._connectingCount > 0) this._connectingCount--;
      counted = false;
    };
    let raw: unknown;
    try {
      raw = await entry.provider.request({
        method: "dusk_requestProfiles",
        ...(params ? { params } : {}),
      });
    } catch (err) {
      releaseConnecting();
      if (!this._destroyed && this._gen === gen) this._reconcileSelection();
      throw toDuskError(err);
    } finally {
      if (isProvisional) entry.provider.off("disconnect", onProvisionalDisconnect);
      releaseConnecting();
    }

    if (this._destroyed || this._gen !== gen) {
      throw new DuskError("provider_changed", "Wallet provider changed while connecting");
    }
    if ((!isProvisional && this._disconnectSeq !== disconnectBefore) || provisionalDisconnected) {
      if (!this._destroyed && this._gen === gen) this._reconcileSelection();
      throw new DuskError("session_changed", "Wallet locked or disconnected while connecting", {
        code: ERROR_CODES.DISCONNECTED,
        data: { reason: "session_changed" },
      });
    }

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
    this._session = makeConnectedSession(profiles, network);
    this._syncCachedCapabilitiesNetwork(network);
    this._userPinned = true;
    this._savedPref = Object.freeze({ rdns: entry.info.rdns });
    this._preferredMissing = false;
    if (!this._fixedProvider) {
      writeStoredPreference(this._storageKey, entry.info);
    }
    this._notify();

    // Fetch static capabilities once if not yet cached, without re-querying profiles.
    if (!this._destroyed && this._gen === boundGen && !this._capabilities) {
      const capsNetRev = this._networkRev;
      void withReadTimeout(
        entry.provider.request({ method: "dusk_getCapabilities" }),
        "dusk_getCapabilities",
        this._readTimeoutMs
      )
        .then((res) => {
          if (this._destroyed || this._gen !== boundGen) return;
          const caps = freezeCapabilities(res);
          if (!caps) return;
          const networkFresh = this._networkRev === capsNetRev;
          this._capabilities = networkFresh
            ? caps
            : reconcileCapsWithNetwork(caps, this._currentNetwork());
          if (networkFresh && this._session.status !== "disconnected" && !this._session.network) {
            const net = normalizeNetwork({
              chainId: caps.chainId,
              nodeUrl: caps.nodeUrl,
              networkName: caps.networkName,
            });
            if (net) {
              this._session =
                this._session.status === "connected"
                  ? makeConnectedSession(this._session.profiles, net)
                  : Object.freeze({ status: "locked", network: net });
            }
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
    const entry = this._requireProvider();
    const gen = this._gen;
    if (this._disconnectPendingCount === 0) {
      this._deferredDisconnectEvents = [];
    }
    this._disconnectPendingCount++;
    let confirmed = false;
    try {
      const req = entry.provider.request<boolean>({ method: "dusk_disconnect" });
      const res = isWebPopupProvider(entry.provider)
        ? await req
        : await withReadTimeout(req, "dusk_disconnect", this._readTimeoutMs);
      if (this._destroyed || this._gen !== gen) return Boolean(res);
      confirmed = Boolean(res);
      if (confirmed) {
        this._disconnectSeq++;
        this._profilesRev++;
        this._networkRev++;
        this._deferredDisconnectEvents = [];
        this._liveNodeUrl = null;
        this._liveNodePropSnapshot = null;
        this._session = DISCONNECTED_SESSION;
        this._notify();
      }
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
    const entry = this._requireProvider();
    const gen = this._gen;
    const disconnectBefore = this._disconnectSeq;
    const wasAuthorized = entry.provider.isAuthorized === true;
    this._connectingCount++;
    let counted = true;
    const releaseConnecting = () => {
      if (counted && this._gen === gen && this._connectingCount > 0) this._connectingCount--;
      counted = false;
    };
    let raw: unknown;
    try {
      raw = await entry.provider.request({ method: "dusk_requestShieldedAddress" });
    } catch (err) {
      releaseConnecting();
      if (!this._destroyed && this._gen === gen) this._reconcileSelection();
      throw toDuskError(err);
    } finally {
      releaseConnecting();
    }
    if (this._destroyed || this._gen !== gen) {
      throw new DuskError("provider_changed", "Wallet provider changed during shielded address request");
    }
    const isAuthorizedNow: boolean | undefined = entry.provider.isAuthorized;
    if (this._disconnectSeq !== disconnectBefore || (wasAuthorized && isAuthorizedNow === false)) {
      if (!this._destroyed && this._gen === gen) this._reconcileSelection();
      throw new DuskError("session_changed", "Wallet disconnected during shielded address request", {
        code: ERROR_CODES.DISCONNECTED,
        data: { reason: "session_changed" },
      });
    }

    const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
    const address =
      typeof raw === "string"
        ? raw.trim()
        : typeof rec?.address === "string"
          ? rec.address.trim()
          : "";
    if (!address) {
      if (!this._destroyed && this._gen === gen) this._reconcileSelection();
      throw new DuskError("internal", "Wallet returned an invalid shielded address response");
    }

    const propProfiles =
      Array.isArray(entry.provider.profiles) && entry.provider.profiles.length > 0
        ? normalizeProfiles(entry.provider.profiles)
        : null;
    const account =
      (typeof rec?.account === "string" && rec.account.trim()) ||
      propProfiles?.[0]?.account ||
      (this._session.status === "connected" ? this._session.profile.account : "");
    const profileId =
      (typeof rec?.profileId === "string" && rec.profileId.trim()) ||
      propProfiles?.[0]?.profileId ||
      (this._session.status === "connected" ? this._session.profile.profileId : `account:0:${account}`);
    const chainId = normalizeChainId(rec?.chainId) ?? this._currentNetwork()?.chainId ?? undefined;

    if (propProfiles) {
      const updated = propProfiles.map((p) =>
        p.account === account && !p.shieldedAddress ? Object.freeze({ ...p, shieldedAddress: address }) : p
      );
      this._profilesRev++;
      this._session = makeConnectedSession(updated, this._resolveProviderNetwork(entry.provider));
    } else if (account) {
      const merged: DuskProfile = Object.freeze({
        ...(this._session.status === "connected" && this._session.profile.account === account
          ? this._session.profile
          : { profileId, account }),
        shieldedAddress: address,
      });
      this._profilesRev++;
      this._session = makeConnectedSession([merged], this._resolveProviderNetwork(entry.provider));
    }

    this._userPinned = true;
    this._savedPref = Object.freeze({ rdns: entry.info.rdns });
    this._preferredMissing = false;
    if (!this._fixedProvider) {
      writeStoredPreference(this._storageKey, entry.info);
    }
    this._notify();
    return Object.freeze({ address, account, profileId, ...(chainId ? { chainId } : {}) });
  }

  /** Fetch capabilities from the selected provider. */
  async getCapabilities(): Promise<DuskProviderCapabilities> {
    const entry = this._requireProvider();
    const gen = this._gen;
    const networkRev = this._networkRev;
    try {
      const raw = await withReadTimeout(
        entry.provider.request({ method: "dusk_getCapabilities" }),
        "dusk_getCapabilities",
        this._readTimeoutMs
      );
      const caps = freezeCapabilities(raw);
      if (!caps) throw new DuskError("internal", "Invalid capabilities response");
      if (!this._destroyed && this._gen === gen) {
        const reconciled =
          this._networkRev === networkRev
            ? caps
            : reconcileCapsWithNetwork(caps, this._currentNetwork());
        this._capabilities = reconciled;
        this._notify();
        return reconciled;
      }
      return caps;
    } catch (err) {
      throw toDuskError(err);
    }
  }

  /**
   * Ensure the wallet is on `target`, switching if needed and verifying the final active chain.
   * Throws `DuskError("network_changed")` if the wallet did not confirm the requested target.
   */
  async ensureChain(target: SwitchChainParams): Promise<DuskNetwork> {
    this._requireProvider();
    const params = this._normalizeSwitchTarget(target);
    const matches = (net: DuskNetwork | null): net is DuskNetwork => {
      if (!net) return false;
      if (params.chainId) return net.chainId === params.chainId;
      return Boolean(params.nodeUrl && net.nodeUrl === params.nodeUrl);
    };

    const current = this._currentNetwork();
    if (matches(current)) return current;

    const switched = await this._switchNetwork(target);
    if (!matches(switched)) {
      throw new DuskError(
        "network_changed",
        `Wallet did not switch to requested network (${params.chainId ?? params.nodeUrl})`
      );
    }
    return switched;
  }

  private async _switchNetwork(target: SwitchChainParams): Promise<DuskNetwork | null> {
    const entry = this._requireProvider();
    const params = this._normalizeSwitchTarget(target);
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
        withReadTimeout(
          entry.provider.request<string | null>({ method: "dusk_chainId" }),
          "dusk_chainId",
          this._readTimeoutMs
        ).catch(() => null),
        needsNodeCheck
          ? withReadTimeout(
              entry.provider.request({ method: "dusk_getCapabilities" }),
              "dusk_getCapabilities",
              this._readTimeoutMs
            ).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (this._destroyed || this._gen !== gen) {
        throw new DuskError("provider_changed", "Wallet provider changed during network switch");
      }
      const caps = freezeCapabilities(capsRaw);
      const liveAfterCheck = this._resolveProviderNetwork(entry.provider);
      if (caps) {
        this._capabilities =
          this._networkRev === checkNetRev
            ? caps
            : reconcileCapsWithNetwork(caps, liveAfterCheck);
      }
      if (this._networkRev !== checkNetRev && liveAfterCheck) {
        nextNet = liveAfterCheck;
      } else {
        const cid = normalizeChainId(liveChain) ?? normalizeChainId(caps?.chainId) ?? nextNet?.chainId;
        if (cid) {
          const fromCapsMatch =
            params.nodeUrl &&
            caps?.nodeUrl === params.nodeUrl &&
            (!caps.chainId || caps.chainId === cid)
              ? normalizeNetwork({
                  chainId: cid,
                  nodeUrl: caps.nodeUrl,
                  networkName: caps.networkName,
                })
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
        this._liveNodeUrl = null;
        this._liveNodePropSnapshot = null;
      }
      this._session =
        this._session.status === "connected"
          ? makeConnectedSession(this._session.profiles, nextNet)
          : Object.freeze({ status: "locked", network: nextNet });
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
    const entry = this._requireProvider();
    const providerSupports =
      !isWebPopupProvider(entry.provider) &&
      (!this._capabilities?.methods || this._capabilities.methods.includes("dusk_getPublicBalance"));

    if (providerSupports) {
      try {
        const res = await withReadTimeout(
          entry.provider.request<Record<string, unknown>>({
            method: "dusk_getPublicBalance",
            ...(account ? { params: { account } } : {}),
          }),
          "dusk_getPublicBalance",
          this._readTimeoutMs
        );
        if (!res || typeof res !== "object") {
          throw new DuskError("internal", "Wallet returned an invalid public balance");
        }
        let value: string;
        let nonce: string | undefined;
        try {
          value = normalizeU64String(res.value, "balance");
          nonce =
            res.nonce !== undefined && res.nonce !== null
              ? normalizeU64String(res.nonce, "nonce")
              : undefined;
        } catch (parseErr) {
          throw new DuskError("internal", "Wallet returned an invalid public balance", {
            cause: parseErr,
          });
        }
        return Object.freeze({ value, ...(nonce !== undefined ? { nonce } : {}) });
      } catch (err) {
        const dErr = toDuskError(err);
        if (dErr.reason !== "unsupported") throw dErr;
      }
    }
    if (this._destroyed) {
      throw new DuskError("disconnected", "DuskWallet has been destroyed", {
        code: ERROR_CODES.DISCONNECTED,
      });
    }

    return this._nodePublicBalance(account);
  }

  /**
   * Read mempool gas-price statistics in Lux.
   * Falls back to querying the Dusk node directly if the transport does not support `dusk_estimateGas`.
   */
  async estimateGas(params?: { maxTransactions?: number }): Promise<GasPriceStats> {
    const entry = this._requireProvider();
    const providerSupports =
      !isWebPopupProvider(entry.provider) &&
      (!this._capabilities?.methods || this._capabilities.methods.includes("dusk_estimateGas"));

    if (providerSupports) {
      try {
        const res = await withReadTimeout(
          entry.provider.request<Record<string, unknown>>({
            method: "dusk_estimateGas",
            ...(params ? { params } : {}),
          }),
          "dusk_estimateGas",
          this._readTimeoutMs
        );
        if (!res || typeof res !== "object") {
          throw new DuskError("internal", "Wallet returned an invalid gas price estimate");
        }
        try {
          return Object.freeze({
            average: normalizeU64String(res.average, "gasPrice.average"),
            max: normalizeU64String(res.max, "gasPrice.max"),
            median: normalizeU64String(res.median, "gasPrice.median"),
            min: normalizeU64String(res.min, "gasPrice.min"),
          });
        } catch (parseErr) {
          throw new DuskError("internal", "Wallet returned an invalid gas price estimate", {
            cause: parseErr,
          });
        }
      } catch (err) {
        const dErr = toDuskError(err);
        if (dErr.reason !== "unsupported") throw dErr;
      }
    }
    if (this._destroyed) {
      throw new DuskError("disconnected", "DuskWallet has been destroyed", {
        code: ERROR_CODES.DISCONNECTED,
      });
    }

    return this._nodeGasPrice(params);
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
    return this._sendPinned<SignMessageResult>("dusk_signMessage", wireParams, params.expected);
  }

  /** Sign EIP-712-style Dusk Typed Data v1 with automatic + optional explicit `expected` context pinning. */
  async signTypedData(params: SignTypedDataParams): Promise<SignTypedDataResult> {
    const { expected, ...wireParams } = params;
    return this._sendPinned<SignTypedDataResult>("dusk_signTypedData", wireParams, expected);
  }

  /** Sign an authentication challenge with automatic + optional explicit `expected` context pinning. */
  async signAuth(params: SignAuthParams): Promise<SignAuthResult> {
    const { expected, ...wireParams } = params;
    return this._sendPinned<SignAuthResult>("dusk_signAuth", wireParams, expected);
  }

  /** Suggest adding a DRC-20 / DRC-721 asset to the user's wallet. */
  async watchAsset(params: WatchAssetParams): Promise<boolean> {
    const entry = this._requireProvider();
    let contractId: string;
    try {
      contractId = normalizeContractId(params.options.contractId);
    } catch (err) {
      throw new DuskError("invalid_params", err instanceof Error ? err.message : "Invalid contractId", {
        code: ERROR_CODES.INVALID_PARAMS,
        cause: err,
      });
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
    try {
      return Boolean(await entry.provider.request({ method: "dusk_watchAsset", params: wireParams }));
    } catch (err) {
      throw toDuskError(err);
    }
  }

  /** Hand a Dusk payment request link over to the wallet extension (requires user gesture). */
  async openPaymentLink(params: OpenPaymentLinkParams): Promise<boolean> {
    const entry = this._requireProvider();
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
    if (!cleanMethod) {
      throw new DuskError("invalid_params", "RPC method must be a non-empty string", {
        code: ERROR_CODES.INVALID_PARAMS,
      });
    }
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
    if (PINNABLE_RPC_METHODS.has(cleanMethod)) {
      return await this._sendPinned<T>(cleanMethod, params, expected);
    }

    const entry = this._requireProvider();
    const pinned = normalizeExpectedContext(expected);
    if (pinned) this._assertExpectedLocally(pinned);
    try {
      return await entry.provider.request<T>({
        method: cleanMethod,
        ...(params !== undefined ? { params } : {}),
        ...(pinned ? { expected: pinned } : {}),
      });
    } catch (err) {
      throw toDuskError(err);
    }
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

  private _resolveProvider(providerId?: string): RegisteredProvider {
    if (this._destroyed) {
      throw new DuskError("disconnected", "DuskWallet has been destroyed", {
        code: ERROR_CODES.DISCONNECTED,
      });
    }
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

  private _requireProvider(): RegisteredProvider {
    return this._resolveProvider();
  }

  private _currentNetwork(): DuskNetwork | null {
    return this._session.status === "disconnected" ? null : this._session.network;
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
      const fromCaps = normalizeNetwork({
        chainId,
        nodeUrl: opts.caps.nodeUrl,
        networkName: opts.caps.networkName,
      });
      if (fromCaps) return fromCaps;
    }

    if (prevNet && (!chainId || prevNet.chainId === chainId) && prevNet.nodeUrl) {
      return prevNet;
    }

    if (chainId) return Object.freeze({ chainId });
    return prevNet;
  }

  private _normalizeSwitchTarget(target: SwitchChainParams): { chainId?: ChainId; nodeUrl?: string } {
    if (!target || typeof target !== "object") {
      throw new DuskError("invalid_params", "switchNetwork requires { chainId } or { nodeUrl }", {
        code: ERROR_CODES.INVALID_PARAMS,
      });
    }
    if ("chainId" in target && target.chainId !== undefined) {
      const chainId = normalizeChainId(target.chainId);
      if (!chainId) {
        throw new DuskError("invalid_params", `Invalid chainId: ${String(target.chainId)}`, {
          code: ERROR_CODES.INVALID_PARAMS,
        });
      }
      return { chainId };
    }
    if ("nodeUrl" in target && target.nodeUrl !== undefined) {
      const nodeUrl = normalizeNodeUrl(target.nodeUrl);
      if (!nodeUrl) {
        throw new DuskError("invalid_params", `Invalid nodeUrl: ${String(target.nodeUrl)}`, {
          code: ERROR_CODES.INVALID_PARAMS,
        });
      }
      return { nodeUrl };
    }
    throw new DuskError("invalid_params", "switchNetwork requires { chainId } or { nodeUrl }", {
      code: ERROR_CODES.INVALID_PARAMS,
    });
  }

  private _assertExpectedLocally(expected: ExpectedContext): void {
    const currentNet = this._currentNetwork();
    if (expected.chainId) {
      if (this._session.status === "disconnected") {
        throw new DuskError(
          "context_changed",
          `Wallet is disconnected, expected ${expected.chainId}`,
          { code: ERROR_CODES.DISCONNECTED, data: { reason: "context_changed" } }
        );
      }
      if (currentNet && currentNet.chainId !== expected.chainId) {
        throw new DuskError(
          "context_changed",
          `Wallet is on ${currentNet.chainId}, expected ${expected.chainId}`,
          { code: ERROR_CODES.DISCONNECTED, data: { reason: "context_changed" } }
        );
      }
    }
    if (expected.account) {
      if (this._session.status !== "connected") {
        throw new DuskError("context_changed", "Wallet is not connected to the expected account", {
          code: ERROR_CODES.DISCONNECTED,
          data: { reason: "context_changed" },
        });
      }
      if (this._session.profile.account !== expected.account) {
        throw new DuskError("context_changed", "Connected wallet profile changed before signing", {
          code: ERROR_CODES.DISCONNECTED,
          data: { reason: "context_changed" },
        });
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

  private _classifySendError(err: unknown, dispatched: boolean): DuskError {
    const uncertainty = inspectOutcomeUncertainty(err);
    const dErr = toDuskError(err);
    const data =
      dErr.data && typeof dErr.data === "object" && !Array.isArray(dErr.data)
        ? (dErr.data as Record<string, unknown>)
        : null;
    const hash =
      uncertainty.hash ??
      (typeof data?.hash === "string" && data.hash.trim() ? data.hash.trim() : undefined);

    if (uncertainty.uncertain || dErr.submission === "unknown" || dErr.reason === "outcome_unknown") {
      const mergedData: Record<string, unknown> = {
        ...(data ?? {}),
        ...(uncertainty.data ?? {}),
        reason: "outcome_unknown",
        sent: "unknown",
        ...(hash ? { hash } : {}),
      };
      const message = uncertainty.message ?? DEFAULT_OUTCOME_UNKNOWN_MESSAGE;
      return new DuskError("outcome_unknown", message, {
        code: ERROR_CODES.DISCONNECTED,
        data: mergedData,
        submission: "unknown",
        cause: dErr,
      });
    }

    if (!dispatched) {
      return dErr.submission === "not_sent"
        ? dErr
        : new DuskError(dErr.reason, dErr.message, {
            ...(dErr.code !== undefined ? { code: dErr.code } : {}),
            ...(dErr.data !== undefined ? { data: dErr.data } : {}),
            submission: "not_sent",
            cause: dErr,
          });
    }

    const provenNotSent =
      data?.sent === false ||
      dErr.submission === "not_sent" ||
      dErr.reason === "user_rejected" ||
      dErr.reason === "unauthorized" ||
      dErr.reason === "unsupported" ||
      dErr.reason === "invalid_params" ||
      dErr.reason === "request_pending" ||
      dErr.reason === "context_changed" ||
      dErr.reason === "popup_blocked" ||
      dErr.reason === "popup_blocked_cancelled" ||
      dErr.reason === "not_installed" ||
      dErr.code === ERROR_CODES.USER_REJECTED ||
      dErr.code === ERROR_CODES.UNAUTHORIZED ||
      dErr.code === ERROR_CODES.UNSUPPORTED ||
      dErr.code === ERROR_CODES.METHOD_NOT_FOUND ||
      dErr.code === ERROR_CODES.INVALID_PARAMS ||
      dErr.code === ERROR_CODES.REQUEST_PENDING;

    if (provenNotSent) {
      return dErr.submission === "not_sent"
        ? dErr
        : new DuskError(dErr.reason, dErr.message, {
            ...(dErr.code !== undefined ? { code: dErr.code } : {}),
            ...(dErr.data !== undefined ? { data: dErr.data } : {}),
            submission: "not_sent",
            cause: dErr,
          });
    }

    const mergedData: Record<string, unknown> = {
      ...(data ?? {}),
      reason: "outcome_unknown",
      sent: "unknown",
      ...(hash ? { hash } : {}),
    };
    return new DuskError(
      "outcome_unknown",
      "Could not confirm whether this transaction was sent. Check your wallet activity before trying again.",
      {
        code: ERROR_CODES.DISCONNECTED,
        data: mergedData,
        submission: "unknown",
        cause: dErr,
      }
    );
  }

  private async _dispatchSendTransaction(
    wireParams: unknown,
    explicitExpected?: ExpectedContext
  ): Promise<TxResult> {
    let entry: RegisteredProvider;
    let pinned: ExpectedContext | undefined;
    try {
      entry = this._requireProvider();
      pinned = this._resolvePinnedExpected(explicitExpected);
      if (pinned) this._assertExpectedLocally(pinned);
    } catch (err) {
      throw this._classifySendError(err, false);
    }

    let res: Record<string, unknown>;
    try {
      // Never discard a completed transaction hash if selection changes after dispatch.
      res = await entry.provider.request<Record<string, unknown>>({
        method: "dusk_sendTransaction",
        params: wireParams,
        ...(pinned ? { expected: pinned } : {}),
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
      throw new DuskError(
        "outcome_unknown",
        "Wallet returned an invalid transaction result. Check your wallet activity before trying again.",
        {
          code: ERROR_CODES.DISCONNECTED,
          data: { reason: "outcome_unknown", sent: "unknown" },
          submission: "unknown",
          cause: parseErr,
        }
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

  private async _sendPinned<T>(
    method: string,
    params: unknown,
    explicitExpected?: ExpectedContext
  ): Promise<T> {
    const entry = this._requireProvider();
    const pinned = this._resolvePinnedExpected(explicitExpected);
    if (pinned) this._assertExpectedLocally(pinned);
    try {
      // Never discard a completed signature if selection changes after dispatch.
      return await entry.provider.request<T>({
        method,
        ...(params !== undefined ? { params } : {}),
        ...(pinned ? { expected: pinned } : {}),
      });
    } catch (err) {
      throw toDuskError(err);
    }
  }

  private _resolveFallbackNodeUrl(): string {
    if (this._session.status !== "connected") {
      throw new DuskError("unauthorized", "Site is not connected to a Dusk wallet", {
        code: ERROR_CODES.UNAUTHORIZED,
      });
    }
    const net = this._session.network;
    if (this._expectedChainId && net?.chainId !== this._expectedChainId) {
      throw new DuskError(
        "disconnected",
        `Wallet is connected to ${net?.chainId ?? "an unknown network"}, expected ${this._expectedChainId}`,
        { code: ERROR_CODES.DISCONNECTED }
      );
    }
    const url = this._nodeUrl ?? net?.nodeUrl ?? null;
    if (!url) {
      throw new DuskError(
        "unsupported",
        "No Dusk node URL is available for node read fallback; pass nodeUrl to createDuskWallet",
        { code: ERROR_CODES.UNSUPPORTED }
      );
    }
    return url;
  }

  private async _nodePublicBalance(account?: AccountId): Promise<PublicBalanceResult> {
    const url = this._resolveFallbackNodeUrl();
    const targetAccount =
      account?.trim() ||
      (this._session.status === "connected" ? this._session.profile.account : "");
    if (!targetAccount) {
      throw new DuskError("unauthorized", "Site is not connected to a Dusk wallet", {
        code: ERROR_CODES.UNAUTHORIZED,
      });
    }
    const client = createDuskNodeClient({
      baseUrl: url,
      ...(this._fetch ? { fetch: this._fetch } : {}),
    });
    try {
      return await client.getPublicBalance(targetAccount);
    } catch (err) {
      throw toDuskError(err);
    }
  }

  private async _nodeGasPrice(params?: { maxTransactions?: number }): Promise<GasPriceStats> {
    const url = this._resolveFallbackNodeUrl();
    const client = createDuskNodeClient({
      baseUrl: url,
      ...(this._fetch ? { fetch: this._fetch } : {}),
    });
    try {
      return await client.getGasPrice(params);
    } catch (err) {
      throw toDuskError(err);
    }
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
      if (this._selected?.info.uuid !== choice.entry.info.uuid) {
        this._bindProvider(choice.entry);
      } else {
        this._notify();
      }
      return;
    }

    this._preferredMissing = choice.kind === "missing";
    if (this._selected) {
      this._unbindProvider();
    } else {
      this._notify();
    }
  }

  private _unbindProvider(): void {
    this._gen++;
    this._profilesRev++;
    this._networkRev++;
    this._connectingCount = 0;
    this._refreshInFlight = null;
    this._disconnectPendingCount = 0;
    this._deferredDisconnectEvents = [];
    this._liveNodeUrl = null;
    this._liveNodePropSnapshot = null;
    this._unsubProvider?.();
    this._unsubProvider = null;
    this._selected = null;
    this._session = DISCONNECTED_SESSION;
    this._capabilities = null;
    this._notify();
  }

  private _bindProvider(
    entry: RegisteredProvider,
    opts: { skipAutoRefresh?: boolean; silent?: boolean } = {}
  ): void {
    this._gen++;
    this._profilesRev++;
    this._networkRev++;
    this._connectingCount = 0;
    this._refreshInFlight = null;
    this._disconnectPendingCount = 0;
    this._deferredDisconnectEvents = [];
    this._liveNodeUrl = null;
    this._liveNodePropSnapshot = null;
    this._unsubProvider?.();
    this._unsubProvider = null;

    const gen = this._gen;
    this._selected = entry;
    this._capabilities = null;
    this._session = DISCONNECTED_SESSION;

    const p = entry.provider;

    const onConnect = (payload: unknown) => {
      if (this._destroyed || this._gen !== gen) return;
      if (this._disconnectPendingCount > 0) {
        this._deferredDisconnectEvents.push(() => onConnect(payload));
        return;
      }
      const hintChain =
        payload && typeof payload === "object"
          ? normalizeChainId((payload as { chainId?: unknown }).chainId)
          : null;
      const net = this._resolveProviderNetwork(p, { chainIdHint: hintChain });
      const profiles = Array.isArray(p.profiles) ? normalizeProfiles(p.profiles) : null;
      this._profilesRev++;
      this._networkRev++;
      if (profiles && profiles.length > 0) {
        this._session = makeConnectedSession(profiles, net);
      } else if (this._session.status === "connected") {
        this._session = makeConnectedSession(this._session.profiles, net);
      } else {
        this._session = Object.freeze({ status: "locked", network: net });
      }
      this._syncCachedCapabilitiesNetwork(net);
      this._notify();
      // Only trigger a refresh for legacy providers that do not expose synchronous profiles.
      if (this._autoRefresh && p.profiles === undefined && !this._refreshInFlight) {
        void this.refresh().catch(() => {});
      }
    };

    const onDisconnect = () => {
      if (this._destroyed || this._gen !== gen) return;
      this._disconnectSeq++;
      this._profilesRev++;
      this._networkRev++;
      this._deferredDisconnectEvents = [];
      this._liveNodeUrl = null;
      this._liveNodePropSnapshot = null;
      this._session = DISCONNECTED_SESSION;
      this._notify();
    };

    const onProfilesChanged = (raw: unknown) => {
      if (this._destroyed || this._gen !== gen) return;
      if (this._disconnectPendingCount > 0) {
        this._deferredDisconnectEvents.push(() => onProfilesChanged(raw));
        return;
      }
      this._profilesRev++;
      if (p.isAuthorized === false) {
        this._session = DISCONNECTED_SESSION;
        this._notify();
        return;
      }
      const profiles = normalizeProfiles(raw);
      const net = this._resolveProviderNetwork(p);
      if (profiles.length > 0) {
        this._session = makeConnectedSession(profiles, net);
      } else if (p.isAuthorized === true || this._session.status !== "disconnected") {
        this._session = Object.freeze({ status: "locked", network: net });
      }
      this._notify();
    };

    const onChainChanged = (rawChainId: unknown) => {
      if (this._destroyed || this._gen !== gen) return;
      if (this._disconnectPendingCount > 0) {
        this._deferredDisconnectEvents.push(() => onChainChanged(rawChainId));
        return;
      }
      const chainId = normalizeChainId(rawChainId);
      if (!chainId) return;
      if (this._session.status === "disconnected" && p.isAuthorized !== true) return;
      this._networkRev++;
      this._liveNodeUrl = null;
      this._liveNodePropSnapshot = null;
      const nodeFromProp = normalizeNetwork(p.node);
      const net: DuskNetwork =
        nodeFromProp && nodeFromProp.chainId === chainId
          ? nodeFromProp
          : Object.freeze({ chainId });
      const liveProfiles = Array.isArray(p.profiles)
        ? normalizeProfiles(p.profiles)
        : this._session.status === "connected"
          ? this._session.profiles
          : Object.freeze([]);
      this._session = makeConnectedSession(liveProfiles, net);
      this._syncCachedCapabilitiesNetwork(net);
      this._notify();
    };

    const onNodeChanged = (payload: DuskNodePayload) => {
      if (this._destroyed || this._gen !== gen) return;
      if (this._disconnectPendingCount > 0) {
        this._deferredDisconnectEvents.push(() => onNodeChanged(payload));
        return;
      }
      const net = normalizeNetwork(payload);
      if (!net) return;
      if (this._session.status === "disconnected" && p.isAuthorized !== true) return;
      this._networkRev++;
      this._liveNodeUrl = net.nodeUrl ?? null;
      this._liveNodePropSnapshot = normalizeNodeUrl(p.node?.nodeUrl);
      const liveProfiles = Array.isArray(p.profiles)
        ? normalizeProfiles(p.profiles)
        : this._session.status === "connected"
          ? this._session.profiles
          : Object.freeze([]);
      this._session = makeConnectedSession(liveProfiles, net);
      this._syncCachedCapabilitiesNetwork(net);
      this._notify();
    };

    p.on("connect", onConnect);
    p.on("disconnect", onDisconnect);
    p.on("profilesChanged", onProfilesChanged);
    p.on("chainChanged", onChainChanged);
    p.on("duskNodeChanged", onNodeChanged);
    this._unsubProvider = () => {
      p.off("connect", onConnect);
      p.off("disconnect", onDisconnect);
      p.off("profilesChanged", onProfilesChanged);
      p.off("chainChanged", onChainChanged);
      p.off("duskNodeChanged", onNodeChanged);
    };

    // Hydrate immediately if provider properties are already populated synchronously.
    if (p.isAuthorized === true) {
      const profiles = Array.isArray(p.profiles) ? normalizeProfiles(p.profiles) : Object.freeze([]);
      this._session = makeConnectedSession(profiles, this._resolveProviderNetwork(p));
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
