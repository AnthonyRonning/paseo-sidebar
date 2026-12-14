import type { WorkspaceIndicator } from "@getpaseo/plugin";
import {
  getGitHubSnoozeWatches,
  type SettledReason,
  type WorkspacePrSummary,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "../shared/metadata";
import type { SidebarHostValues } from "../shared/settings";

const DAY_MS = 24 * 60 * 60_000;

export interface AutoSettleWorkspaceInput {
  readonly id: string;
  readonly status: WorkspaceIndicator;
  readonly background?: boolean;
  readonly archivingAt?: string | null;
  readonly createdAt?: string | null;
  readonly lastPromptAt?: string | null;
  readonly statusEnteredAt?: string | null;
  readonly activityAt?: string | null;
  readonly prRefreshedAt?: string | null;
}

export interface AutoSettleDecision {
  readonly shouldSettle: boolean;
  readonly reason: Exclude<SettledReason, "manual"> | null;
  /** True when the candidate settled due to an unmerged CLOSED PR and should run the #11644 check first. */
  readonly verifyClosedPrNotMasked: boolean;
}

function parseMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Pure auto-settle evaluator with safety guards:
 * - Never auto-settles when disabled, already settled, background/archiving,
 *   running, waiting, needs_input, or failed.
 * - Never re-settles immediately after manual un-settle or a user prompt newer than the PR close/merge.
 * - Inactivity auto-settle never settles an actively snoozed workspace.
 */
export function evaluateAutoSettleCandidate(input: {
  readonly workspace: AutoSettleWorkspaceInput;
  readonly state: WorkspaceSidebarState;
  readonly snooze: WorkspaceSnooze | null;
  readonly pr: WorkspacePrSummary | null;
  readonly settings: SidebarHostValues;
  readonly nowMs: number;
}): AutoSettleDecision {
  const { workspace, state, snooze, pr, settings, nowMs } = input;
  const no: AutoSettleDecision = {
    shouldSettle: false,
    reason: null,
    verifyClosedPrNotMasked: false,
  };

  if (workspace.background || workspace.archivingAt != null) return no;
  if (state.settled || state.hidden || state.autoSettleDisabled) return no;
  if (
    workspace.status === "running" ||
    workspace.status === "waiting" ||
    workspace.status === "needs_input" ||
    workspace.status === "failed"
  ) {
    return no;
  }

  const resumedAtMs = Math.max(
    parseMs(state.unsettledAt),
    parseMs(state.actionAt),
    parseMs(workspace.lastPromptAt),
  );
  const prStateChangedAtMs = parseMs(pr?.stateChangedAt);
  const prEventMs =
    pr?.isManualOverride && prStateChangedAtMs > 0
      ? prStateChangedAtMs
      : Math.max(prStateChangedAtMs, parseMs(workspace.prRefreshedAt), parseMs(workspace.activityAt));

  const isMultiTargetSnoozed = Boolean(
    snooze?.github && getGitHubSnoozeWatches(snooze.github).length > 1,
  );
  const suppressPrAutoSettle = isMultiTargetSnoozed || state.woke?.reason === "github_pr_state";

  // 1. PR merged
  if (!suppressPrAutoSettle && settings.settleOnPrMerged && pr?.isMerged) {
    // Only skip if user explicitly unsettled or sent a prompt AFTER this merged state was known.
    if (resumedAtMs === 0 || prEventMs > resumedAtMs) {
      return { shouldSettle: true, reason: "pr_merged", verifyClosedPrNotMasked: false };
    }
  }

  // 2. PR closed (unmerged) — always verify against #11644 (open PR from another checkout head owner)
  if (
    !suppressPrAutoSettle &&
    settings.settleOnPrClosed &&
    pr &&
    !pr.isMerged &&
    pr.state === "CLOSED"
  ) {
    if (resumedAtMs === 0 || prEventMs > resumedAtMs) {
      return { shouldSettle: true, reason: "pr_closed", verifyClosedPrNotMasked: true };
    }
  }

  // 3. Inactivity (never auto-settle a snoozed or Action workspace for inactivity)
  if (settings.inactivitySettleDays > 0 && !snooze && !state.action) {
    const latestActivityMs = computeAutoSettleActivityAtMs(workspace, state);
    if (latestActivityMs > 0 && nowMs - latestActivityMs >= settings.inactivitySettleDays * DAY_MS) {
      return { shouldSettle: true, reason: "inactivity", verifyClosedPrNotMasked: false };
    }
  }

  return no;
}

function computeAutoSettleActivityAtMs(
  workspace: AutoSettleWorkspaceInput,
  state: WorkspaceSidebarState,
): number {
  return Math.max(
    parseMs(workspace.lastPromptAt),
    parseMs(workspace.statusEnteredAt),
    parseMs(workspace.activityAt),
    parseMs(state.unsettledAt),
    parseMs(state.actionAt),
    parseMs(state.woke?.at),
    parseMs(workspace.createdAt),
  );
}

/**
 * Compute the epoch timestamp (ms) when a workspace becomes eligible for
 * inactivity auto-settle, or `null` if it is not a candidate. Used to drive
 * zero-idle event-driven scheduling instead of fixed-interval polling.
 */
export function computeNextInactivitySettleMs(input: {
  readonly workspace: AutoSettleWorkspaceInput;
  readonly state: WorkspaceSidebarState;
  readonly snooze: WorkspaceSnooze | null;
  readonly settings: Pick<SidebarHostValues, "inactivitySettleDays">;
}): number | null {
  const { workspace, state, snooze, settings } = input;
  if (settings.inactivitySettleDays <= 0) return null;
  if (workspace.background || workspace.archivingAt != null) return null;
  if (state.settled || state.hidden || state.action || state.autoSettleDisabled || snooze !== null) {
    return null;
  }
  if (
    workspace.status === "running" ||
    workspace.status === "waiting" ||
    workspace.status === "needs_input" ||
    workspace.status === "failed"
  ) {
    return null;
  }
  const latestActivityMs = computeAutoSettleActivityAtMs(workspace, state);
  if (latestActivityMs <= 0) return null;
  return latestActivityMs + settings.inactivitySettleDays * DAY_MS;
}
