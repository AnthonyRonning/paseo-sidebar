import type { PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import { useWorkspace, type WorkspaceRef } from "@getpaseo/plugin/client";
import { useMemo, useSyncExternalStore } from "react";
import { optimisticMetadata } from "../shared/optimistic-metadata";

const overlaidCache = new WeakMap<
  PluginWorkspaceSnapshot,
  { readonly version: number; readonly result: PluginWorkspaceSnapshot }
>();

/**
 * Returns the snapshot with pending local metadata writes applied. Results are
 * cached per (snapshot, overlay version) so identity stays stable for memoized consumers.
 */
export function overlayWorkspaceSnapshot(snapshot: PluginWorkspaceSnapshot): PluginWorkspaceSnapshot {
  if (!optimisticMetadata.hasEntry(snapshot.ref.key)) return snapshot;
  const version = optimisticMetadata.getVersion();
  const cached = overlaidCache.get(snapshot);
  if (cached && cached.version === version) return cached.result;
  const metadata = optimisticMetadata.apply(snapshot.ref.key, snapshot.metadata);
  const result =
    metadata === snapshot.metadata
      ? snapshot
      : ({ ...snapshot, metadata } as PluginWorkspaceSnapshot);
  overlaidCache.set(snapshot, { version, result });
  return result;
}

/** Re-renders when any optimistic write starts, resolves, fails, or expires. */
export function useOptimisticMetadataVersion(): number {
  return useSyncExternalStore(
    optimisticMetadata.subscribe,
    optimisticMetadata.getVersion,
    optimisticMetadata.getVersion,
  );
}

const identity = (ws: PluginWorkspaceSnapshot) => ws;

/** `useWorkspace` that also reflects this client's not-yet-broadcast metadata writes. */
export function useOverlaidWorkspace(ref: WorkspaceRef): PluginWorkspaceSnapshot | null;
export function useOverlaidWorkspace<Selection>(
  ref: WorkspaceRef,
  selector: (ws: PluginWorkspaceSnapshot) => Selection,
): Selection | null;
export function useOverlaidWorkspace<Selection>(
  ref: WorkspaceRef,
  selector?: (ws: PluginWorkspaceSnapshot) => Selection,
): PluginWorkspaceSnapshot | Selection | null {
  const version = useOptimisticMetadataVersion();
  const select = selector ?? identity;
  const overlaidSelector = useMemo(
    () => {
      void version;
      return (ws: PluginWorkspaceSnapshot) => select(overlayWorkspaceSnapshot(ws));
    },
    [version, select],
  );
  return useWorkspace(ref, overlaidSelector, selector ? undefined : Object.is);
}
