import type {
  DuskProvider,
  DuskProviderDetail,
  DuskProviderInfo,
  DuskProviderTransport,
} from "./types.js";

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

/** Callback invoked for each valid announced provider. */
export type DuskProviderDiscoveryListener = (detail: DuskProviderDetail) => void;

const trim = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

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
export function isDuskProviderInfo(value: unknown): value is Omit<DuskProviderInfo, "transport"> & {
  transport?: DuskProviderTransport;
} {
  if (!value || typeof value !== "object") return false;
  const info = value as Record<string, unknown>;
  return (
    trim(info.uuid).length > 0 &&
    trim(info.name).length > 0 &&
    typeof info.icon === "string" &&
    trim(info.rdns).length > 0
  );
}

/** Return true when `value` pairs valid metadata with a {@link DuskProvider}. */
export function isDuskProviderDetail(value: unknown): value is {
  info: Omit<DuskProviderInfo, "transport"> & { transport?: DuskProviderTransport };
  provider: DuskProvider;
} {
  if (!value || typeof value !== "object") return false;
  const d = value as Record<string, unknown>;
  return isDuskProviderInfo(d.info) && isDuskProvider(d.provider);
}

/** Normalize provider metadata into a frozen {@link DuskProviderInfo}. */
export function normalizeDuskProviderInfo(
  info: Omit<DuskProviderInfo, "transport"> & { transport?: DuskProviderTransport },
  fallbackTransport: DuskProviderTransport = "extension"
): DuskProviderInfo {
  const transport = isDuskProviderTransport(info.transport) ? info.transport : fallbackTransport;
  return Object.freeze({
    uuid: trim(info.uuid),
    name: trim(info.name),
    icon: String(info.icon ?? ""),
    rdns: trim(info.rdns).toLowerCase(),
    transport,
  });
}

/** Normalize a full provider discovery payload. */
export function normalizeDuskProviderDetail(
  detail: {
    info: Omit<DuskProviderInfo, "transport"> & { transport?: DuskProviderTransport };
    provider: DuskProvider;
  },
  fallbackTransport: DuskProviderTransport = "extension"
): DuskProviderDetail {
  return Object.freeze({
    info: normalizeDuskProviderInfo(detail.info, fallbackTransport),
    provider: detail.provider,
  });
}

/**
 * Untrusted window announcements always receive `transport: "extension"`.
 * Extensions cannot spoof `"web"`, `"mobile"`, or `"custom"` transports.
 */
function sanitizeAnnouncedDetail(detail: {
  info: Omit<DuskProviderInfo, "transport"> & { transport?: DuskProviderTransport };
  provider: DuskProvider;
}): DuskProviderDetail {
  return Object.freeze({
    info: Object.freeze({
      uuid: trim(detail.info.uuid),
      name: trim(detail.info.name),
      icon: String(detail.info.icon ?? ""),
      rdns: trim(detail.info.rdns).toLowerCase(),
      transport: "extension" as const,
    }),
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
    const byId = new Map<string, DuskProviderDetail>();
    let timer = 0;

    const finish = () => {
      window.removeEventListener(DUSK_ANNOUNCE_PROVIDER_EVENT, onAnnounce as EventListener);
      if (timer) window.clearTimeout(timer);
      opts.signal?.removeEventListener("abort", finish);
      resolve([...byId.values()].sort((a, b) => a.info.name.localeCompare(b.info.name)));
    };

    const onAnnounce = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (!isDuskProviderDetail(detail)) return;
      const sanitized = sanitizeAnnouncedDetail(detail);
      if (!byId.has(sanitized.info.uuid)) byId.set(sanitized.info.uuid, sanitized);
    };

    if (opts.signal?.aborted) {
      finish();
      return;
    }

    window.addEventListener(DUSK_ANNOUNCE_PROVIDER_EVENT, onAnnounce as EventListener);
    opts.signal?.addEventListener("abort", finish, { once: true });
    window.dispatchEvent(new Event(DUSK_REQUEST_PROVIDER_EVENT));

    if (timeoutMs === 0) {
      queueMicrotask(finish);
      return;
    }
    timer = window.setTimeout(finish, timeoutMs);
  });
}

/** Subscribe to future Dusk extension provider announcements on `window`. */
export function subscribeDuskProviders(
  listener: DuskProviderDiscoveryListener,
  options: { requestOnStart?: boolean } = {}
): () => void {
  if (typeof window === "undefined") return () => {};

  const onAnnounce = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail;
    if (!isDuskProviderDetail(detail)) return;
    listener(sanitizeAnnouncedDetail(detail));
  };

  window.addEventListener(DUSK_ANNOUNCE_PROVIDER_EVENT, onAnnounce as EventListener);
  if (options.requestOnStart !== false) {
    window.dispatchEvent(new Event(DUSK_REQUEST_PROVIDER_EVENT));
  }

  return () => {
    window.removeEventListener(DUSK_ANNOUNCE_PROVIDER_EVENT, onAnnounce as EventListener);
  };
}
