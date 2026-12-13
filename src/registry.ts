import { isDuskProviderDetail, normalizeDuskProviderDetail } from "./discovery.js";
import type { DuskProvider, DuskProviderDetail, DuskProviderInfo } from "./types.js";

/** Private provenance of a registered provider candidate. */
export type ProviderSource = "discovered" | "configured";

/** Registry entry pairing immutable metadata, provider handle, and private provenance. */
export type RegisteredProvider = Readonly<{
  info: DuskProviderInfo;
  provider: DuskProvider;
  source: ProviderSource;
}>;

/** Stored user preference: RDNS (v1) or legacy bare UUID. */
export type StoredPreference = Readonly<{
  rdns?: string;
  uuid?: string;
}>;

/** Pure provider-selection decision. */
export type ProviderChoice =
  | Readonly<{ kind: "matched"; entry: RegisteredProvider }>
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "ambiguous" }>
  | Readonly<{ kind: "none" }>;

/** Read the persisted provider preference (`{ v: 1, rdns }` or legacy UUID string). */
export function readStoredPreference(storageKey: string | null): StoredPreference | null {
  if (!storageKey) return null;
  try {
    const storage =
      (typeof window !== "undefined" ? window.localStorage : undefined) ?? globalThis.localStorage;
    const raw = storage?.getItem(storageKey);
    if (!raw || !raw.trim()) return null;
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && typeof parsed.rdns === "string" && parsed.rdns.trim()) {
        return Object.freeze({ rdns: parsed.rdns.trim().toLowerCase() });
      }
      return null;
    }
    return Object.freeze({ uuid: trimmed });
  } catch {
    return null;
  }
}

/** Persist the user's selected provider RDNS (or clear when `null`). */
export function writeStoredPreference(storageKey: string | null, info: DuskProviderInfo | null): void {
  if (!storageKey) return;
  try {
    const storage =
      (typeof window !== "undefined" ? window.localStorage : undefined) ?? globalThis.localStorage;
    if (!info) {
      storage?.removeItem(storageKey);
    } else {
      storage?.setItem(storageKey, JSON.stringify({ v: 1, rdns: info.rdns }));
    }
  } catch {
    // ignore private-mode / disabled storage failures
  }
}

/**
 * Pure selection rule across discovered extensions and configured transports:
 * - If a saved preference exists: match by RDNS (unique) or legacy UUID, else report `missing`
 *   (never silently fall back to an unchosen provider).
 * - Without a saved preference: discovered extensions take priority over configured transports.
 *   A single candidate in the winning tier is matched; multiple candidates are `ambiguous`.
 */
export function chooseProvider(
  entries: readonly RegisteredProvider[],
  saved: StoredPreference | null
): ProviderChoice {
  if (saved) {
    if (saved.rdns) {
      const byRdns = entries.filter((e) => e.info.rdns === saved.rdns);
      if (byRdns.length === 1) return { kind: "matched", entry: byRdns[0]! };
      if (byRdns.length > 1) return { kind: "ambiguous" };
      return { kind: "missing" };
    }
    if (saved.uuid) {
      const byUuid = entries.find((e) => e.info.uuid === saved.uuid);
      return byUuid ? { kind: "matched", entry: byUuid } : { kind: "missing" };
    }
  }

  if (entries.length === 0) return { kind: "none" };

  const discovered = entries.filter((e) => e.source === "discovered");
  if (discovered.length === 1) return { kind: "matched", entry: discovered[0]! };
  if (discovered.length > 1) return { kind: "ambiguous" };

  const configured = entries.filter((e) => e.source === "configured");
  if (configured.length === 1) return { kind: "matched", entry: configured[0]! };
  return configured.length > 1 ? { kind: "ambiguous" } : { kind: "none" };
}

const TRANSPORT_ORDER: Readonly<Record<string, number>> = Object.freeze({
  extension: 0,
  web: 1,
  mobile: 2,
  custom: 3,
});

/** Unified registry holding discovered extensions and dApp-configured providers. */
export class ProviderRegistry {
  private readonly _byUuid = new Map<string, RegisteredProvider>();

  /** Register a provider candidate. First entry for a given UUID wins (continuity, not auth). */
  register(detail: DuskProviderDetail, source: ProviderSource): RegisteredProvider | null {
    if (!isDuskProviderDetail(detail)) return null;
    const normalized = normalizeDuskProviderDetail(
      detail,
      source === "discovered" ? "extension" : detail.info.transport ?? "custom"
    );
    const uuid = normalized.info.uuid;
    if (!uuid || this._byUuid.has(uuid)) return null;
    const info: DuskProviderInfo =
      source === "discovered"
        ? Object.freeze({ ...normalized.info, transport: "extension" })
        : normalized.info;
    const entry: RegisteredProvider = Object.freeze({
      info,
      provider: normalized.provider,
      source,
    });
    this._byUuid.set(uuid, entry);
    return entry;
  }

  get(uuid: string): RegisteredProvider | null {
    return this._byUuid.get(uuid) ?? null;
  }

  entries(): readonly RegisteredProvider[] {
    return [...this._byUuid.values()].sort((a, b) => {
      const ta = TRANSPORT_ORDER[a.info.transport] ?? 99;
      const tb = TRANSPORT_ORDER[b.info.transport] ?? 99;
      return ta !== tb ? ta - tb : a.info.name.localeCompare(b.info.name);
    });
  }

  infos(): readonly DuskProviderInfo[] {
    return Object.freeze(this.entries().map((e) => e.info));
  }

  /** Clear discovered entries while preserving configured entries. */
  clearDiscovered(): void {
    for (const [uuid, entry] of this._byUuid) {
      if (entry.source === "discovered") this._byUuid.delete(uuid);
    }
  }
}
