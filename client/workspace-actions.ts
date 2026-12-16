import type { PluginPaseoApi, WorkspaceRef } from "@getpaseo/plugin/client";
import {
  BABYSIT_META_KEY,
  compactMetadataPatch,
  dedupeGitHubTargets,
  nextBabysitOverride,
  PR_META_KEY,
  resolveEffectiveBabysit,
  SNOOZE_META_KEY,
  STATE_META_KEY,
  type GitHubTarget,
  type GitHubTriggers,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "../shared/metadata";
import { optimisticMetadata } from "../shared/optimistic-metadata";
import { computeReorderAssignments } from "../shared/sections";

type MetadataPatch = Record<string, unknown>;

async function writeMeta(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  patch: MetadataPatch,
): Promise<void> {
  patch = compactMetadataPatch(patch);
  // Show the change immediately; the store only catches up once the daemon broadcasts it.
  await optimisticMetadata.write(ref.key, patch, () =>
    paseo.workspaces
      .ref(ref)
      .setMetadata(patch as Parameters<ReturnType<PluginPaseoApi["workspaces"]["ref"]>["setMetadata"]>[0]),
  );
}

export async function clearWorkspaceWoke(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  state: WorkspaceSidebarState,
): Promise<void> {
  if (!state.woke) return;
  await writeMeta(paseo, ref, {
    [STATE_META_KEY]: { ...state, woke: null } satisfies WorkspaceSidebarState,
  });
}

export async function snoozeWorkspaceTime(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  previousState: WorkspaceSidebarState,
  snoozedUntil: string,
): Promise<void> {
  const nextSnooze: WorkspaceSnooze = {
    mode: "time",
    snoozedAt: new Date().toISOString(),
    snoozedUntil,
    github: null,
  };
  await writeMeta(paseo, ref, {
    [SNOOZE_META_KEY]: nextSnooze,
    ...(previousState.woke || previousState.hidden || previousState.action
      ? {
          [STATE_META_KEY]: {
            ...previousState,
            action: false,
            actionAt: null,
            actionOrderKey: null,
            woke: null,
            hidden: false,
            hiddenAt: null,
          } satisfies WorkspaceSidebarState,
        }
      : {}),
  });
}

export async function snoozeWorkspaceGitHub(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  previousState: WorkspaceSidebarState,
  options: {
    readonly target: GitHubTarget;
    readonly targets?: ReadonlyArray<GitHubTarget>;
    readonly triggers: GitHubTriggers;
    readonly fallbackUntil: string | null;
    readonly saveTargetOverride?: boolean;
    readonly babysitOverride?: boolean | null;
  },
): Promise<void> {
  const nowIso = new Date().toISOString();
  const normalizedTargets = dedupeGitHubTargets(
    options.targets && options.targets.length > 0 ? options.targets : [options.target],
  );
  const primaryTarget = normalizedTargets[0] ?? options.target;
  const isMultiTarget = normalizedTargets.length > 1;
  const nextSnooze: WorkspaceSnooze = {
    mode: options.fallbackUntil ? "github+time" : "github",
    snoozedAt: nowIso,
    snoozedUntil: options.fallbackUntil,
    github: {
      target: primaryTarget,
      triggers: options.triggers,
      baseline: null,
      ...(isMultiTarget
        ? { targets: normalizedTargets.map((target) => ({ target, baseline: null })) }
        : {}),
      status: "pending_baseline",
      checkRequestedAt: null,
      lastError: null,
    },
  };
  const nextState: WorkspaceSidebarState = {
    ...previousState,
    action: false,
    actionAt: null,
    actionOrderKey: null,
    woke: null,
    hidden: false,
    hiddenAt: null,
    githubTarget: options.saveTargetOverride ? primaryTarget : previousState.githubTarget,
    githubTargets: isMultiTarget ? normalizedTargets : null,
    ...(options.babysitOverride !== undefined ? { babysit: options.babysitOverride } : {}),
  };
  await writeMeta(paseo, ref, {
    [SNOOZE_META_KEY]: nextSnooze,
    [STATE_META_KEY]: nextState,
  });
}

export async function wakeWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  previousState: WorkspaceSidebarState,
): Promise<void> {
  await writeMeta(paseo, ref, {
    [SNOOZE_META_KEY]: null,
    ...(previousState.woke || previousState.action || previousState.settled
      ? {
          [STATE_META_KEY]: {
            ...previousState,
            settled: false,
            settledAt: null,
            settledReason: null,
            unsettledAt: new Date().toISOString(),
            action: false,
            actionAt: null,
            actionOrderKey: null,
            woke: null,
          } satisfies WorkspaceSidebarState,
        }
      : {}),
  });
}

export async function moveToActionWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  wasPinned: boolean,
  previousState: WorkspaceSidebarState,
): Promise<void> {
  if (wasPinned) {
    await paseo.workspaces.ref(ref).setPinned(false);
  }
  const nextState: WorkspaceSidebarState = {
    ...previousState,
    action: true,
    actionAt: new Date().toISOString(),
    actionOrderKey: null,
    settled: false,
    settledAt: null,
    settledReason: null,
    hidden: false,
    hiddenAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    woke: null,
  };
  await writeMeta(paseo, ref, {
    [SNOOZE_META_KEY]: null,
    [STATE_META_KEY]: nextState,
  });
}

export async function moveToReviewWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  previousState: WorkspaceSidebarState,
): Promise<void> {
  const nextState: WorkspaceSidebarState = {
    ...previousState,
    action: false,
    actionAt: null,
    actionOrderKey: null,
    settled: false,
    settledAt: null,
    settledReason: null,
    hidden: false,
    hiddenAt: null,
    unsettledAt: new Date().toISOString(),
    activeOrderKey: null,
  };
  await writeMeta(paseo, ref, {
    [SNOOZE_META_KEY]: null,
    [STATE_META_KEY]: nextState,
  });
}

export async function requestImmediateGitHubCheck(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  snooze: WorkspaceSnooze,
): Promise<void> {
  if (!snooze.github) return;
  await writeMeta(paseo, ref, {
    [SNOOZE_META_KEY]: {
      ...snooze,
      github: {
        ...snooze.github,
        checkRequestedAt: new Date().toISOString(),
      },
    } satisfies WorkspaceSnooze,
  });
}

export async function settleWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  wasPinned: boolean,
  previousState: WorkspaceSidebarState,
): Promise<void> {
  if (wasPinned) {
    await paseo.workspaces.ref(ref).setPinned(false);
  }
  const nextState: WorkspaceSidebarState = {
    ...previousState,
    settled: true,
    settledAt: new Date().toISOString(),
    settledReason: "manual",
    action: false,
    actionAt: null,
    actionOrderKey: null,
    hidden: false,
    hiddenAt: null,
    pinOrderKey: null,
    activeOrderKey: null,
    woke: null,
  };
  await writeMeta(paseo, ref, {
    [SNOOZE_META_KEY]: null,
    [BABYSIT_META_KEY]: null,
    [STATE_META_KEY]: nextState,
  });
}

export async function unsettleWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  previousState: WorkspaceSidebarState,
): Promise<void> {
  const nextState: WorkspaceSidebarState = {
    ...previousState,
    settled: false,
    settledAt: null,
    settledReason: null,
    action: false,
    actionAt: null,
    actionOrderKey: null,
    unsettledAt: new Date().toISOString(),
    activeOrderKey: null,
  };
  await writeMeta(paseo, ref, {
    [STATE_META_KEY]: nextState,
  });
}

export async function hideWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  wasPinned: boolean,
  previousState: WorkspaceSidebarState,
): Promise<void> {
  if (wasPinned) {
    await paseo.workspaces.ref(ref).setPinned(false);
  }
  const nextState: WorkspaceSidebarState = {
    ...previousState,
    hidden: true,
    hiddenAt: new Date().toISOString(),
    settled: false,
    settledAt: null,
    settledReason: null,
    action: false,
    actionAt: null,
    actionOrderKey: null,
    pinOrderKey: null,
    activeOrderKey: null,
    woke: null,
  };
  await writeMeta(paseo, ref, {
    [SNOOZE_META_KEY]: null,
    [BABYSIT_META_KEY]: null,
    [STATE_META_KEY]: nextState,
  });
}

export async function unhideWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  previousState: WorkspaceSidebarState,
): Promise<void> {
  const nextState: WorkspaceSidebarState = {
    ...previousState,
    hidden: false,
    hiddenAt: null,
    unsettledAt: new Date().toISOString(),
    activeOrderKey: null,
  };
  await writeMeta(paseo, ref, {
    [STATE_META_KEY]: nextState,
  });
}

export async function togglePinWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  currentlyPinned: boolean,
  previousState: WorkspaceSidebarState,
): Promise<void> {
  const nextPinned = !currentlyPinned;
  await paseo.workspaces.ref(ref).setPinned(nextPinned);
  if ((previousState.settled || previousState.hidden) && nextPinned) {
    await writeMeta(paseo, ref, {
      [STATE_META_KEY]: {
        ...previousState,
        settled: false,
        settledAt: null,
        settledReason: null,
        hidden: false,
        hiddenAt: null,
        unsettledAt: new Date().toISOString(),
      } satisfies WorkspaceSidebarState,
    });
  }
}

export async function requestRegenerateTitle(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  state: WorkspaceSidebarState,
): Promise<void> {
  await writeMeta(paseo, ref, {
    [STATE_META_KEY]: {
      ...state,
      regenerateTitleRequestedAt: new Date().toISOString(),
      regenerateTitleError: null,
    } satisfies WorkspaceSidebarState,
  });
}

export async function toggleAutoSettleWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  state: WorkspaceSidebarState,
): Promise<void> {
  await writeMeta(paseo, ref, {
    [STATE_META_KEY]: {
      ...state,
      autoSettleDisabled: !state.autoSettleDisabled,
    } satisfies WorkspaceSidebarState,
  });
}

export async function toggleBabysitWorkspace(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  state: WorkspaceSidebarState,
  babysitByDefault: boolean,
): Promise<boolean> {
  const nextOverride = nextBabysitOverride(state.babysit, babysitByDefault);
  const nextEnabled = resolveEffectiveBabysit({ babysit: nextOverride }, babysitByDefault);
  await writeMeta(paseo, ref, {
    [STATE_META_KEY]: {
      ...state,
      babysit: nextOverride,
    } satisfies WorkspaceSidebarState,
    ...(!nextEnabled ? { [BABYSIT_META_KEY]: null } : {}),
  });
  return nextEnabled;
}

export async function setManualGitHubTarget(
  paseo: PluginPaseoApi,
  ref: WorkspaceRef,
  state: WorkspaceSidebarState,
  target: GitHubTarget | null,
): Promise<void> {
  const patch: MetadataPatch = {
    [STATE_META_KEY]: {
      ...state,
      githubTarget: target,
    } satisfies WorkspaceSidebarState,
  };
  const targetUnchanged =
    state.githubTarget?.kind === target?.kind &&
    state.githubTarget?.url === target?.url &&
    state.githubTarget?.number === target?.number;
  // Saving the same link would only rebroadcast the workspace to every client.
  if (targetUnchanged) return;
  if (target && target.kind === "pr") {
    patch[PR_META_KEY] = {
      number: target.number,
      url: target.url,
      state: "OPEN",
      isDraft: false,
      isMerged: false,
      checksState: null,
      reviewDecision: null,
      repoOwner: target.owner,
      repoName: target.repo,
      isManualOverride: true,
      stateChangedAt: null,
    };
  } else {
    patch[PR_META_KEY] = null;
  }
  await writeMeta(paseo, ref, patch);
}

export interface ReorderableSectionItem {
  readonly ref: WorkspaceRef;
  readonly state: WorkspaceSidebarState;
}

export async function moveWorkspaceInSection(
  paseo: PluginPaseoApi,
  sectionItems: ReadonlyArray<ReorderableSectionItem>,
  section: "pinned" | "active" | "action" | "review",
  fromIndex: number,
  direction: -1 | 1,
): Promise<void> {
  const toIndex = fromIndex + direction;
  const assignments = computeReorderAssignments(
    sectionItems.map((item) => ({
      key: item.ref.key,
      currentOrderKey:
        section === "pinned"
          ? item.state.pinOrderKey
          : section === "action"
            ? item.state.actionOrderKey
            : item.state.activeOrderKey,
    })),
    fromIndex,
    toIndex,
  );
  if (assignments.length === 0) return;

  const byKey = new Map(sectionItems.map((item) => [item.ref.key, item]));
  await Promise.all(
    assignments.map(async ({ key, orderKey }) => {
      const entry = byKey.get(key);
      if (!entry) return;
      const nextState: WorkspaceSidebarState =
        section === "pinned"
          ? { ...entry.state, pinOrderKey: orderKey }
          : section === "action"
            ? { ...entry.state, actionOrderKey: orderKey }
            : { ...entry.state, activeOrderKey: orderKey };
      await writeMeta(paseo, entry.ref, { [STATE_META_KEY]: nextState });
    }),
  );
}
