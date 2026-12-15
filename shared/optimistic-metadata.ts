/**
 * Client-side optimistic overlay for workspace metadata writes.
 *
 * Paseo answers `setMetadata` quickly, but the app's workspace store only
 * picks up the change once the daemon's queued `workspace_update` broadcast
 * arrives, which can lag behind by a second or more. Without an overlay,
 * snoozing (or waking, settling, ...) leaves the row in place until then.
 *
 * Each written key is shown locally until the store catches up:
 * - the store's value equals what we wrote, or
 * - every write has resolved and the store's value is neither what it was
 *   before the first write nor an earlier value we wrote (the daemon has
 *   applied, and possibly further updated, our change), or
 * - the entry expires as a safety net.
 * A failed write drops the entry so the row falls back to the store.
 */

type Metadata = Readonly<Record<string, unknown>> | null | undefined;

interface KeyOverlay {
  value: unknown;
  valueJson: string;
  /**
   * Store values that predate the latest write: the value before the first
   * write (captured on first read) plus anything we wrote since.
   */
  readonly staleJson: Set<string>;
  baseCaptured: boolean;
}

interface Entry {
  readonly keys: Map<string, KeyOverlay>;
  pending: number;
  expiresAtMs: number;
  generation: number;
}

export const OPTIMISTIC_METADATA_TTL_MS = 15_000;

export interface OptimisticMetadataStore {
  /** Records a write, runs it, and rolls the overlay back if it fails. */
  write<T>(key: string, patch: Readonly<Record<string, unknown>>, run: () => Promise<T>): Promise<T>;
  /** Returns `metadata` with any still-pending local writes applied. */
  apply(key: string, metadata: Metadata): Metadata;
  hasEntry(key: string): boolean;
  subscribe(listener: () => void): () => void;
  getVersion(): number;
}

export function stableJson(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, v: unknown) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        sorted[k] = (v as Record<string, unknown>)[k];
      }
      return sorted;
    }
    return v;
  });
}

export function createOptimisticMetadataStore(options?: {
  readonly ttlMs?: number;
  readonly now?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}): OptimisticMetadataStore {
  const ttlMs = options?.ttlMs ?? OPTIMISTIC_METADATA_TTL_MS;
  const now = options?.now ?? (() => Date.now());
  const setTimer =
    options?.setTimer ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const clearTimer =
    options?.clearTimer ??
    ((handle: unknown) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>));

  const entries = new Map<string, Entry>();
  const timers = new Map<string, unknown>();
  const listeners = new Set<() => void>();
  let version = 0;

  const notify = () => {
    version += 1;
    for (const listener of [...listeners]) listener();
  };

  const scheduleExpiry = (key: string, entry: Entry) => {
    const existing = timers.get(key);
    if (existing !== undefined) clearTimer(existing);
    const generation = entry.generation;
    timers.set(
      key,
      setTimer(() => {
        timers.delete(key);
        const current = entries.get(key);
        if (current && current.generation === generation && current.pending === 0) {
          entries.delete(key);
          notify();
        }
      }, ttlMs),
    );
  };

  const drop = (key: string) => {
    const timer = timers.get(key);
    if (timer !== undefined) clearTimer(timer);
    timers.delete(key);
    if (entries.delete(key)) notify();
  };

  return {
    async write(key, patch, run) {
      let entry = entries.get(key);
      if (!entry) {
        entry = { keys: new Map(), pending: 0, expiresAtMs: 0, generation: 0 };
        entries.set(key, entry);
      }
      entry.generation += 1;
      entry.pending += 1;
      entry.expiresAtMs = Number.POSITIVE_INFINITY;
      for (const [metaKey, value] of Object.entries(patch)) {
        const existing = entry.keys.get(metaKey);
        const staleJson = existing?.staleJson ?? new Set<string>();
        if (existing) staleJson.add(existing.valueJson);
        entry.keys.set(metaKey, {
          value,
          valueJson: stableJson(value),
          staleJson,
          baseCaptured: existing?.baseCaptured ?? false,
        });
      }
      const generation = entry.generation;
      notify();

      try {
        const result = await run();
        const current = entries.get(key);
        if (current) {
          current.pending = Math.max(0, current.pending - 1);
          if (current.pending === 0) {
            current.expiresAtMs = now() + ttlMs;
            scheduleExpiry(key, current);
          }
          notify();
        }
        return result;
      } catch (error) {
        const current = entries.get(key);
        // Only roll back if no newer write has superseded this one.
        if (current && current.generation === generation) drop(key);
        else if (current) current.pending = Math.max(0, current.pending - 1);
        throw error;
      }
    },

    apply(key, metadata) {
      const entry = entries.get(key);
      if (!entry) return metadata;
      if (entry.pending === 0 && now() >= entry.expiresAtMs) return metadata;
      let next: Record<string, unknown> | null = null;
      for (const [metaKey, overlay] of entry.keys) {
        const storeJson = stableJson(metadata?.[metaKey]);
        // First observation happens on the render triggered by `write`,
        // before the daemon's broadcast can arrive.
        if (!overlay.baseCaptured) {
          overlay.baseCaptured = true;
          overlay.staleJson.add(storeJson);
        }
        if (storeJson === overlay.valueJson) continue;
        if (entry.pending === 0 && !overlay.staleJson.has(storeJson)) continue;
        next ??= { ...(metadata ?? {}) };
        if (overlay.value === null) delete next[metaKey];
        else next[metaKey] = overlay.value;
      }
      return next ?? metadata;
    },

    hasEntry(key) {
      return entries.has(key);
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getVersion() {
      return version;
    },
  };
}

export const optimisticMetadata = createOptimisticMetadataStore();
