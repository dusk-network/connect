import type {
  DuskProvider,
  DuskProviderDetail,
  DuskProviderInfo,
  DuskProviderTransport,
} from "./types.js";
import { trimmed } from "./values.js";

/** Window event name dApps dispatch to request Dusk provider announcements. */
export const DUSK_REQUEST_PROVIDER_EVENT = "dusk:requestProvider";

/** Window event name wallets dispatch to announce a Dusk provider. */
export const DUSK_ANNOUNCE_PROVIDER_EVENT = "dusk:announceProvider";

/** Default `localStorage` key used to persist the user's selected wallet preference. */
export const DUSK_SELECTED_PROVIDER_STORAGE_KEY = "dusk.connect.selectedProvider";

/** Recognized transport categories for {@link DuskProviderInfo.transport}. */
export const DUSK_PROVIDER_TRANSPORTS: readonly DuskProviderTransport[] = Object.freeze([
  "extension",
  "web",
  "mobile",
  "custom",
]);

const TRANSPORT_SET: ReadonlySet<string> = new Set(DUSK_PROVIDER_TRANSPORTS);

/** Return true when `value` is a recognized {@link DuskProviderTransport}. */
export function isDuskProviderTransport(value: unknown): value is DuskProviderTransport {
  return typeof value === "string" && TRANSPORT_SET.has(value);
}

/** Options for a single provider discovery collection window. */
export type RequestDuskProvidersOptions = {
  /** Milliseconds to wait for announcement events. Default: 40ms. */
  timeoutMs?: number;
  signal?: AbortSignal;
};

/** Provider metadata as announced on `window`, where `transport` may be missing. */
type AnnouncedInfo = Omit<DuskProviderInfo, "transport"> & { transport?: DuskProviderTransport };
type AnnouncedDetail = { info: AnnouncedInfo; provider: DuskProvider };

/** Callback invoked for each valid announced provider. */
export type DuskProviderDiscoveryListener = (detail: DuskProviderDetail) => void;

/** Return true when `value` implements the minimal {@link DuskProvider} interface. */
export function isDuskProvider(value: unknown): value is DuskProvider {
  if (!value || typeof value !== "object") return false;
  const p = value as Record<string, unknown>;
  return (
    p.isDusk === true &&
    typeof p.request === "function" &&
    typeof p.on === "function" &&
    typeof p.off === "function"
  );
}

/** Return true when `value` has required Dusk provider metadata fields. */
export function isDuskProviderInfo(value: unknown): value is AnnouncedInfo {
  if (!value || typeof value !== "object") return false;
  const info = value as Record<string, unknown>;
  return (
    trimmed(info.uuid).length > 0 &&
    trimmed(info.name).length > 0 &&
    typeof info.icon === "string" &&
    trimmed(info.rdns).length > 0
  );
}

/** Return true when `value` pairs valid metadata with a {@link DuskProvider}. */
export function isDuskProviderDetail(value: unknown): value is AnnouncedDetail {
  if (!value || typeof value !== "object") return false;
  const d = value as Record<string, unknown>;
  return isDuskProviderInfo(d.info) && isDuskProvider(d.provider);
}

/** Normalize provider metadata into a frozen {@link DuskProviderInfo}. */
export function normalizeDuskProviderInfo(
  info: AnnouncedInfo,
  fallbackTransport: DuskProviderTransport = "extension"
): DuskProviderInfo {
  const transport = isDuskProviderTransport(info.transport) ? info.transport : fallbackTransport;
  return Object.freeze({
    uuid: trimmed(info.uuid),
    name: trimmed(info.name),
    icon: String(info.icon ?? ""),
    rdns: trimmed(info.rdns).toLowerCase(),
    transport,
  });
}

/** Normalize a full provider discovery payload. */
export function normalizeDuskProviderDetail(
  detail: AnnouncedDetail,
  fallbackTransport: DuskProviderTransport = "extension"
): DuskProviderDetail {
  return Object.freeze({
    info: normalizeDuskProviderInfo(detail.info, fallbackTransport),
    provider: detail.provider,
  });
}

/** Announce a browser-extension wallet provider on `window`. */
export function announceDuskProvider(detail: {
  info: Omit<DuskProviderInfo, "transport"> & { transport?: DuskProviderTransport };
  provider: DuskProvider;
}): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<DuskProviderDetail>(DUSK_ANNOUNCE_PROVIDER_EVENT, {
      detail: normalizeDuskProviderDetail(detail, "extension"),
    })
  );
}

/** Request available Dusk extension providers and collect their announcements. */
export function requestDuskProviders(
  opts: RequestDuskProvidersOptions = {}
): Promise<DuskProviderDetail[]> {
  if (typeof window === "undefined") return Promise.resolve([]);
  const timeoutMs = Math.max(0, opts.timeoutMs ?? 40);

  return new Promise((resolve) => {
    if (opts.signal?.aborted) {
      resolve([]);
      return;
    }
    const byId = new Map<string, DuskProviderDetail>();
    let timer = 0;
    const unsubscribe = subscribeDuskProviders(
      (detail) => {
        if (!byId.has(detail.info.uuid)) byId.set(detail.info.uuid, detail);
      },
      { requestOnStart: false }
    );

    const finish = () => {
      unsubscribe();
      window.clearTimeout(timer);
      opts.signal?.removeEventListener("abort", finish);
      resolve([...byId.values()].sort((a, b) => a.info.name.localeCompare(b.info.name)));
    };

    opts.signal?.addEventListener("abort", finish, { once: true });
    window.dispatchEvent(new Event(DUSK_REQUEST_PROVIDER_EVENT));

    if (timeoutMs === 0) {
      queueMicrotask(finish);
      return;
    }
    timer = window.setTimeout(finish, timeoutMs);
  });
}

/**
 * Subscribe to future Dusk extension provider announcements on `window`.
 *
 * Announcements are untrusted and always receive `transport: "extension"`, so extensions
 * cannot spoof `"web"`, `"mobile"`, or `"custom"` transports.
 */
export function subscribeDuskProviders(
  listener: DuskProviderDiscoveryListener,
  options: { requestOnStart?: boolean } = {}
): () => void {
  if (typeof window === "undefined") return () => {};

  const onAnnounce = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    if (!isDuskProviderDetail(detail)) return;
    const info = Object.freeze({
      ...normalizeDuskProviderInfo(detail.info),
      transport: "extension" as const,
    });
    listener(Object.freeze({ info, provider: detail.provider }));
  };

  window.addEventListener(DUSK_ANNOUNCE_PROVIDER_EVENT, onAnnounce as EventListener);
  if (options.requestOnStart !== false) {
    window.dispatchEvent(new Event(DUSK_REQUEST_PROVIDER_EVENT));
  }

  return () => {
    window.removeEventListener(DUSK_ANNOUNCE_PROVIDER_EVENT, onAnnounce as EventListener);
  };
}
