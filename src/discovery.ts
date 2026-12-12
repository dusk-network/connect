import type { DuskProvider, DuskProviderDetail, DuskProviderInfo, DuskProviderTransport } from "./types.js";

/** Window event name dApps dispatch to request Dusk provider announcements. */
export const DUSK_REQUEST_PROVIDER_EVENT = "dusk:requestProvider";

/** Window event name wallets dispatch to announce a Dusk provider. */
export const DUSK_ANNOUNCE_PROVIDER_EVENT = "dusk:announceProvider";

/** Default localStorage key for remembering the selected wallet provider. */
export const DUSK_SELECTED_PROVIDER_STORAGE_KEY = "dusk.connect.selectedProvider";

/** Provider info fields required by Dusk provider discovery. */
export const DUSK_PROVIDER_INFO_FIELDS = ["uuid", "name", "icon", "rdns"] as const;

/** Valid transport categories accepted on {@link DuskProviderInfo.transport}. */
export const DUSK_PROVIDER_TRANSPORTS: readonly DuskProviderTransport[] = Object.freeze([
  "extension",
  "web",
  "mobile",
  "custom",
]);

const TRANSPORT_SET: ReadonlySet<string> = new Set(DUSK_PROVIDER_TRANSPORTS);

/** Return true when a value is a recognized {@link DuskProviderTransport}. */
export function isDuskProviderTransport(value: unknown): value is DuskProviderTransport {
  return typeof value === "string" && TRANSPORT_SET.has(value);
}

/** Options for a single provider-discovery request cycle. */
export type RequestDuskProvidersOptions = {
  /** How long to collect announcement events after dispatching the request event. Default: 40ms. */
  timeoutMs?: number;
  /** Abort the request early. */
  signal?: AbortSignal;
};

/** Options for waiting until one or more providers are discovered. */
export type WaitForDuskProvidersOptions = {
  /** Max total wait time. Default: 2000ms. */
  timeoutMs?: number;
  /** Retry cadence. Default: 50ms. */
  intervalMs?: number;
};

/** Callback invoked for each valid Dusk provider announcement. */
export type DuskProviderDiscoveryListener = (detail: DuskProviderDetail) => void;

function trim(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function cloneInfo(info: DuskProviderInfo): DuskProviderInfo {
  const transport = isDuskProviderTransport(info.transport) ? info.transport : undefined;
  return {
    uuid: info.uuid,
    name: info.name,
    icon: info.icon,
    rdns: info.rdns,
    ...(transport ? { transport } : {}),
  };
}

/** @internal Shared registration for collectors and the wallet wrapper. */
export function registerDiscoveredProvider(providers: Map<string, DuskProviderDetail>, detail: DuskProviderDetail): boolean {
  // First received wins, including metadata. This is continuity, not authentication.
  if (providers.has(detail.info.uuid)) return false;
  providers.set(detail.info.uuid, {
    info: cloneInfo(detail.info),
    provider: detail.provider,
  });
  return true;
}

/** Return true when a value satisfies the Dusk injected-provider shape. */
export function isDuskProvider(value: any): value is DuskProvider {
  return (
    value &&
    typeof value === "object" &&
    (value as any).isDusk === true &&
    typeof (value as any).request === "function" &&
    typeof (value as any).on === "function" &&
    typeof (value as any).off === "function"
  );
}

/** Return true when a value contains valid Dusk provider metadata. */
export function isDuskProviderInfo(value: any): value is DuskProviderInfo {
  return (
    value &&
    typeof value === "object" &&
    trim((value as any).uuid).length > 0 &&
    trim((value as any).name).length > 0 &&
    typeof (value as any).icon === "string" &&
    trim((value as any).rdns).length > 0
  );
}

/** Return true when a discovery payload pairs provider metadata with a provider. */
export function isDuskProviderDetail(value: any): value is DuskProviderDetail {
  return (
    value &&
    typeof value === "object" &&
    isDuskProviderInfo((value as any).info) &&
    isDuskProvider((value as any).provider)
  );
}

/** Normalize announcement metadata; discard caller-supplied conflict flags. */
export function normalizeDuskProviderInfo(info: DuskProviderInfo): DuskProviderInfo {
  const transport = isDuskProviderTransport((info as any).transport) ? (info as any).transport : undefined;
  return {
    uuid: trim(info.uuid),
    name: trim(info.name),
    icon: String(info.icon ?? ""),
    rdns: trim(info.rdns).toLowerCase(),
    ...(transport ? { transport } : {}),
  };
}

/** Normalize a full provider discovery payload. */
export function normalizeDuskProviderDetail(detail: DuskProviderDetail): DuskProviderDetail {
  return {
    info: normalizeDuskProviderInfo(detail.info),
    provider: detail.provider,
  };
}

/** Create a provider-announcement event for wallet implementations. */
export function makeDuskAnnounceProviderEvent(detail: DuskProviderDetail): CustomEvent<DuskProviderDetail> {
  return new CustomEvent<DuskProviderDetail>(DUSK_ANNOUNCE_PROVIDER_EVENT, {
    detail: normalizeDuskProviderDetail(detail),
  });
}

/** Create a provider-request event for dApps. */
export function makeDuskRequestProviderEvent(): Event {
  return new Event(DUSK_REQUEST_PROVIDER_EVENT);
}

/** Announce a wallet provider on `window`. */
export function announceDuskProvider(detail: DuskProviderDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(makeDuskAnnounceProviderEvent(detail));
}

/** Strip non-extension transport claims from untrusted window announcements. */
function normalizeAnnouncedDetail(detail: DuskProviderDetail): DuskProviderDetail {
  const normalized = normalizeDuskProviderDetail(detail);
  if (normalized.info.transport && normalized.info.transport !== "extension") {
    delete normalized.info.transport;
  }
  return normalized;
}

/** Request currently available Dusk providers and collect their announcements. */
export function requestDuskProviders(opts: RequestDuskProvidersOptions = {}): Promise<DuskProviderDetail[]> {
  if (typeof window === "undefined") return Promise.resolve([]);

  const timeoutMs = Math.max(0, opts.timeoutMs ?? 40);

  return new Promise((resolve) => {
    const byId = new Map<string, DuskProviderDetail>();
    let timer = 0;

    const finish = () => {
      window.removeEventListener(DUSK_ANNOUNCE_PROVIDER_EVENT, onAnnounce as EventListener);
      if (timer) window.clearTimeout(timer);
      opts.signal?.removeEventListener("abort", finish);
      resolve(
        [...byId.values()]
          .map((detail) => ({ info: cloneInfo(detail.info), provider: detail.provider }))
          .sort((a, b) => a.info.name.localeCompare(b.info.name))
      );
    };

    const onAnnounce = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (!isDuskProviderDetail(detail)) return;
      const normalized = normalizeAnnouncedDetail(detail);
      if (!normalized.info.uuid) return;
      registerDiscoveredProvider(byId, normalized);
    };

    if (opts.signal?.aborted) {
      finish();
      return;
    }

    window.addEventListener(DUSK_ANNOUNCE_PROVIDER_EVENT, onAnnounce as EventListener);
    opts.signal?.addEventListener("abort", finish, { once: true });
    window.dispatchEvent(makeDuskRequestProviderEvent());

    if (timeoutMs === 0) {
      queueMicrotask(finish);
      return;
    }

    timer = window.setTimeout(finish, timeoutMs);
  });
}

/** Poll discovery until providers are found or the timeout expires. */
export async function waitForDuskProviders(
  opts: WaitForDuskProvidersOptions = {}
): Promise<DuskProviderDetail[]> {
  const timeoutMs = opts.timeoutMs ?? 2_000;
  const intervalMs = opts.intervalMs ?? 50;

  const immediate = await requestDuskProviders({ timeoutMs: 0 });
  if (immediate.length || typeof window === "undefined" || timeoutMs <= 0) return immediate;

  const started = Date.now();

  for (;;) {
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) return [];

    const details = await requestDuskProviders({ timeoutMs: Math.min(intervalMs, remaining) });
    if (details.length) return details;
  }
}

/** Subscribe to future Dusk provider announcements. */
export function subscribeDuskProviders(
  listener: DuskProviderDiscoveryListener,
  options: { requestOnStart?: boolean } = {}
): () => void {
  if (typeof window === "undefined") return () => {};

  const onAnnounce = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    if (!isDuskProviderDetail(detail)) return;
    listener(normalizeAnnouncedDetail(detail));
  };

  window.addEventListener(DUSK_ANNOUNCE_PROVIDER_EVENT, onAnnounce as EventListener);

  if (options.requestOnStart !== false) {
    window.dispatchEvent(makeDuskRequestProviderEvent());
  }

  return () => {
    window.removeEventListener(DUSK_ANNOUNCE_PROVIDER_EVENT, onAnnounce as EventListener);
  };
}
