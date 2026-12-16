import type {
  PluginNotificationSendInput,
  PluginNotifications,
} from "@getpaseo/plugin/server";
import {
  BABYSIT_META_KEY,
  compactMetadataPatch,
  getGitHubSnoozeWatches,
  gitHubTargetIdentity,
  hasPendingGitHubBaselines,
  ICON_META_KEY,
  PR_META_KEY,
  prSummariesEqual,
  readSidebarState,
  readWorkspaceBabysit,
  readWorkspacePr,
  readWorkspaceSnooze,
  resolveEffectiveBabysit,
  SNOOZE_META_KEY,
  STATE_META_KEY,
  type SettledReason,
  type WokeInfo,
  type WorkspacePrSummary,
  type WorkspaceSidebarState,
} from "../shared/metadata";
import {
  isActionWorkspaceResumed,
  isSettledWorkspaceResumed,
  isWokeClearedByActivity,
} from "../shared/sections";
import { stableJson } from "../shared/optimistic-metadata";
import { DEFAULT_HOST_SETTINGS, type SidebarHostValues } from "../shared/settings";
import { BABYSIT_PROMPT_GRACE_MS, isSnoozedWorkspaceResumed } from "../shared/snooze";
import { runBounded } from "./async-utils";
import { hasAnyAutoArchiveRule } from "./auto-archive";
import { AutoArchiveRunner } from "./auto-archive-runner";
import { AutoSettleRunner } from "./auto-settle-runner";
import { BranchPrResolver } from "./branch-pr-resolver";
import { GitHubAuthStore } from "./github-auth";
import { GitHubPoller } from "./github-poller";
import {
  STARTUP_CONCURRENCY,
  type MonitorRuntimeContext,
  type PaseoApi,
  type PaseoProject,
  type PaseoWorkspace,
} from "./monitor-types";
import {
  buildPlaceholderManualPrSummary,
  doesPrSummaryMatchTarget,
  normalizeRuntimePrSummary,
} from "./pr-sync";
import { resolveBabysitPrTarget } from "./pr-babysitter";
import { logError } from "./runtime-globals";
import { generateWorkspaceTitle } from "./title-generator";

const MAX_NOTIFICATION_TITLE_CHARS = 160;
const MAX_NOTIFICATION_BODY_CHARS = 500;
const MAX_NOTIFICATION_KEY_CHARS = 128;

function truncateNotificationText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function buildSnoozeWakeNotification(
  workspace: { readonly id: string; readonly title?: string | null; readonly name?: string | null },
  woke: WokeInfo,
): PluginNotificationSendInput {
  const rawTitle = workspace.title?.trim() || workspace.name?.trim() || "Snoozed workspace";
  const rawBody = woke.summary.trim() || "Snooze ended";
  const key = `wake:${workspace.id}:${woke.reason}:${woke.at}`.slice(0, MAX_NOTIFICATION_KEY_CHARS);
  return {
    title: truncateNotificationText(rawTitle, MAX_NOTIFICATION_TITLE_CHARS),
    body: truncateNotificationText(rawBody, MAX_NOTIFICATION_BODY_CHARS),
    key,
    open: { type: "workspace", workspaceId: workspace.id },
  };
}

/**
 * Top-level daemon orchestrator: owns live workspace/project snapshots,
 * Paseo subscriptions, and metadata state transitions, delegating polling,
 * auto-settling, and auto-archiving to focused controllers.
 */
export class WorkspaceMonitor {
  private readonly workspaces = new Map<string, PaseoWorkspace>();
  private readonly projects = new Map<string, PaseoProject>();
  private readonly lastTitleRegenHandled = new Map<string, string>();
  private readonly titleRegenInFlight = new Set<string>();
  private readonly unsettleInFlight = new Set<string>();
  private readonly resumeStateInFlight = new Set<string>();
  private readonly unsnoozeInFlight = new Set<string>();
  private readonly locallySettledIds = new Set<string>();
  /**
   * Values this monitor wrote that the workspace store may not reflect yet,
   * per workspace and metadata key. Lets `safeSetMetadata` skip writes that
   * would not change anything; each skipped write saves a full workspace
   * broadcast to every connected client.
   */
  private readonly unconfirmedWrites = new Map<
    string,
    Map<string, { readonly json: string; resolved: boolean }>
  >();
  private readonly branchResolver = new BranchPrResolver();

  private readonly githubPoller: GitHubPoller;
  private readonly autoSettleRunner: AutoSettleRunner;
  private readonly autoArchiveRunner: AutoArchiveRunner;
  private readonly notifications: PluginNotifications | null;

  private settings: SidebarHostValues = DEFAULT_HOST_SETTINGS;
  private disposed = false;
  private unsubscribeDirectory: (() => void) | null = null;
  private unsubscribeUpdates: (() => void) | null = null;
  private unsubscribeProjects: (() => void) | null = null;

  constructor(
    private readonly paseo: PaseoApi,
    public readonly authStore: GitHubAuthStore,
    options?: { readonly notifications?: PluginNotifications },
  ) {
    this.notifications = options?.notifications ?? null;

    const ctx: MonitorRuntimeContext = {
      paseo: this.paseo,
      authStore: this.authStore,
      branchResolver: this.branchResolver,
      workspaces: this.workspaces,
      projects: this.projects,
      isDisposed: () => this.disposed,
      getSettings: () => this.settings,
      isLocallySettled: (workspaceId) => this.locallySettledIds.has(workspaceId),
      safeSetMetadata: (workspaceId, patch) => this.safeSetMetadata(workspaceId, patch),
      wakeWorkspace: (workspaceId, state, woke, extraPatch) =>
        this.wakeWorkspace(workspaceId, state, woke, extraPatch),
      settleWorkspace: (workspaceId, state, reason, isPinned, extraPatch) =>
        this.settleWorkspace(workspaceId, state, reason, isPinned, extraPatch),
      evaluateAutoSettleForWorkspace: (workspace, getActiveAgents, overridePr) =>
        this.autoSettleRunner.evaluateForWorkspace(workspace, getActiveAgents, overridePr),
      fetchActiveAgentsForAutoSettle: () => this.autoSettleRunner.fetchActiveAgents(),
      applyRateLimit: (host, telemetry) => this.githubPoller.applyRateLimit(host, telemetry),
      scheduleGitHubPoll: (opts) => this.githubPoller.schedulePoll(opts),
    };

    this.githubPoller = new GitHubPoller(ctx);
    this.autoSettleRunner = new AutoSettleRunner(ctx);
    this.autoArchiveRunner = new AutoArchiveRunner(ctx);
  }

  updateSettings(next: SidebarHostValues): void {
    const previous = this.settings;
    this.settings = next;
    this.authStore.updateSettings(next);
    if (previous.pollIntervalSeconds !== next.pollIntervalSeconds) {
      this.githubPoller.schedulePoll({ reset: true });
    } else {
      this.githubPoller.schedulePoll();
    }
    if (previous.babysitByDefault !== next.babysitByDefault) {
      const initIds: string[] = [];
      for (const workspace of this.workspaces.values()) {
        if (workspace.background || workspace.archivingAt != null) continue;
        const state = readSidebarState(workspace.metadata);
        const snooze = readWorkspaceSnooze(workspace.metadata);
        const currentPr = readWorkspacePr(workspace.metadata);
        const target = resolveBabysitPrTarget(workspace, state, snooze, currentPr, next);
        const cursor = readWorkspaceBabysit(workspace.metadata);
        const babysitEnabled = resolveEffectiveBabysit(state, next.babysitByDefault);
        if (!target) {
          this.githubPoller.clearBabysitTracking(workspace.id);
          if (cursor !== null && (!babysitEnabled || state.settled || state.hidden)) {
            void this.safeSetMetadata(workspace.id, { [BABYSIT_META_KEY]: null });
          }
        } else if (
          snooze?.github?.status !== "pending_baseline" &&
          (!cursor || cursor.targetKey !== gitHubTargetIdentity(target))
        ) {
          initIds.push(workspace.id);
        }
      }
      if (initIds.length > 0) {
        void this.githubPoller.syncBabysitWorkspaces(initIds);
      }
    }
    this.autoSettleRunner.scheduleTimeWake();
    if (previous.inactivitySettleDays !== next.inactivitySettleDays) {
      this.autoSettleRunner.scheduleAutoSettleSweep();
    }
    const autoArchiveSettingsChanged =
      previous.archiveSettledOnPrMerged !== next.archiveSettledOnPrMerged ||
      previous.archiveSettledAfterDays !== next.archiveSettledAfterDays ||
      previous.archiveSettledUnchanged !== next.archiveSettledUnchanged;
    if (autoArchiveSettingsChanged) {
      this.autoArchiveRunner.scheduleSweep();
      if (hasAnyAutoArchiveRule(next)) {
        void this.autoArchiveRunner.triggerSweep();
      }
    }
  }

  getSettings(): SidebarHostValues {
    return this.settings;
  }

  async start(): Promise<void> {
    if (this.disposed) return;

    this.unsubscribeUpdates = this.paseo.workspaces.subscribe((update) => {
      if (this.disposed) return;
      if (update.kind === "remove") {
        this.onWorkspaceRemoved(update.id);
        return;
      }
      this.onWorkspaceUpsert(update.workspace);
    });

    if (this.paseo.projects?.subscribe) {
      this.unsubscribeProjects = this.paseo.projects.subscribe((update) => {
        if (this.disposed) return;
        if (update.kind === "remove") {
          this.projects.delete(update.projectId);
          return;
        }
        this.projects.set(update.project.projectId, update.project);
      });
    }

    try {
      const [result, projectResult] = await Promise.all([
        this.paseo.workspaces.list({ subscribe: {} }),
        this.paseo.projects?.list
          ? this.paseo.projects.list().catch(() => null)
          : Promise.resolve(null),
      ]);
      if (this.disposed) {
        await result.subscription?.release().catch(() => {});
        return;
      }
      this.unsubscribeDirectory = () => {
        void result.subscription?.release().catch(() => {});
      };
      if (projectResult?.projects) {
        for (const project of projectResult.projects) {
          this.projects.set(project.projectId, project);
        }
      }
      for (const workspace of result.entries) {
        this.workspaces.set(workspace.id, workspace);
      }
      void this.runStartupSync();
    } catch (error) {
      logError("Failed to subscribe to workspaces", error);
    }

    this.autoSettleRunner.scheduleAutoSettleSweep();
    this.autoArchiveRunner.scheduleSweep();
  }

  async stop(): Promise<void> {
    this.disposed = true;
    this.githubPoller.stop();
    this.autoSettleRunner.stop();
    this.autoArchiveRunner.stop();
    this.unsubscribeProjects?.();
    this.unsubscribeProjects = null;
    this.unsubscribeUpdates?.();
    this.unsubscribeUpdates = null;
    this.unsubscribeDirectory?.();
    this.unsubscribeDirectory = null;
  }

  onWorkspaceArchived(workspaceId: string): void {
    this.onWorkspaceRemoved(workspaceId);
  }

  onAgentTurnStarted(workspaceId: string): void {
    if (this.disposed) return;
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace || workspace.background || workspace.archivingAt != null) return;
    const state = readSidebarState(workspace.metadata);
    if (state.settled && !state.hidden) {
      void this.unsettleWorkspace(workspaceId, state);
    } else if ((state.action || state.woke) && !state.hidden) {
      void this.clearActionOrWokeOnResume(workspaceId, state, {
        clearAction: state.action,
        clearWoke: state.woke !== null,
      });
    }
  }

  async triggerAutoArchiveSweep(nowMs?: number): Promise<void> {
    return this.autoArchiveRunner.triggerSweep(nowMs);
  }

  private onWorkspaceRemoved(workspaceId: string): void {
    this.workspaces.delete(workspaceId);
    this.unconfirmedWrites.delete(workspaceId);
    this.githubPoller.clearWorkspace(workspaceId);
    this.lastTitleRegenHandled.delete(workspaceId);
    this.locallySettledIds.delete(workspaceId);
    this.branchResolver.clearForWorkspace(workspaceId);
    this.githubPoller.schedulePoll();
    this.autoSettleRunner.scheduleTimeWake();
    this.autoSettleRunner.scheduleAutoSettleSweep();
  }

  private onWorkspaceUpsert(workspace: PaseoWorkspace): void {
    const previous = this.workspaces.get(workspace.id);
    this.workspaces.set(workspace.id, workspace);
    this.confirmWrites(workspace);
    if (workspace.background || workspace.archivingAt != null) {
      this.githubPoller.clearSnoozeTracking(workspace.id);
      this.githubPoller.clearBabysitTracking(workspace.id);
      this.locallySettledIds.delete(workspace.id);
      return;
    }

    const state = readSidebarState(workspace.metadata);
    const previousState = previous ? readSidebarState(previous.metadata) : null;
    const currentPr = readWorkspacePr(workspace.metadata);
    const previousPr = previous ? readWorkspacePr(previous.metadata) : null;

    if (state.settled || (previousState && previousState.unsettledAt !== state.unsettledAt)) {
      this.locallySettledIds.delete(workspace.id);
    }

    const targetChanged =
      !previous ||
      previousState?.githubTarget?.url !== state.githubTarget?.url ||
      previousState?.githubTarget?.kind !== state.githubTarget?.kind ||
      previousState?.githubTarget?.number !== state.githubTarget?.number;
    if (targetChanged) {
      this.githubPoller.bumpManualPrRefreshSeq(workspace.id);
    }
    const prChanged =
      !previous ||
      targetChanged ||
      !prSummariesEqual(previousPr, currentPr) ||
      !prSummariesEqual(
        normalizeRuntimePrSummary(previous.githubRuntime?.pullRequest),
        normalizeRuntimePrSummary(workspace.githubRuntime?.pullRequest),
      );
    if (prChanged) {
      void this.syncWorkspacePrMetadata(workspace, { refreshManualPr: targetChanged });
    }

    if (
      isSettledWorkspaceResumed({
        state,
        indicator: workspace.status,
        lastPromptAt: workspace.lastUserMessageAt,
      })
    ) {
      void this.unsettleWorkspace(workspace.id, state);
    } else {
      const clearAction = isActionWorkspaceResumed({
        state,
        indicator: workspace.status,
        lastPromptAt: workspace.lastUserMessageAt,
      });
      const clearWoke = isWokeClearedByActivity({
        state,
        indicator: workspace.status,
        lastPromptAt: workspace.lastUserMessageAt,
      });
      if (clearAction || clearWoke) {
        void this.clearActionOrWokeOnResume(workspace.id, state, { clearAction, clearWoke });
      }
    }

    if (
      state.regenerateTitleRequestedAt &&
      this.lastTitleRegenHandled.get(workspace.id) !== state.regenerateTitleRequestedAt &&
      !this.titleRegenInFlight.has(workspace.id)
    ) {
      this.lastTitleRegenHandled.set(workspace.id, state.regenerateTitleRequestedAt);
      const requestedMs = Date.parse(state.regenerateTitleRequestedAt);
      if (!Number.isFinite(requestedMs) || Date.now() - requestedMs > 120_000) {
        void this.safeSetMetadata(workspace.id, {
          [STATE_META_KEY]: {
            ...state,
            regenerateTitleRequestedAt: null,
          } satisfies WorkspaceSidebarState,
        });
      } else {
        void this.handleRegenerateTitle(workspace.id, state.regenerateTitleRequestedAt);
      }
    }

    const snooze = readWorkspaceSnooze(workspace.metadata);
    const previousSnooze = previous ? readWorkspaceSnooze(previous.metadata) : null;
    const prevPromptMs = previous?.lastUserMessageAt ? Date.parse(previous.lastUserMessageAt) : 0;
    const nextPromptMs = workspace.lastUserMessageAt ? Date.parse(workspace.lastUserMessageAt) : 0;
    const babysitPromptMs = snooze?.lastBabysitPromptAt
      ? Date.parse(snooze.lastBabysitPromptAt)
      : Number.NaN;
    const promptWithinBabysitGrace =
      this.githubPoller.isWithinBabysitSendGrace(workspace.id) ||
      (Number.isFinite(babysitPromptMs) &&
        Number.isFinite(nextPromptMs) &&
        nextPromptMs > 0 &&
        nextPromptMs <= babysitPromptMs + BABYSIT_PROMPT_GRACE_MS);
    const promptAdvancedWhileSnoozed =
      previousSnooze !== null &&
      !promptWithinBabysitGrace &&
      Number.isFinite(nextPromptMs) &&
      nextPromptMs > 0 &&
      nextPromptMs > (Number.isFinite(prevPromptMs) ? prevPromptMs : 0);

    let snoozeHandledPrFastPath = false;
    let snoozeBaselinePending = false;
    if (
      snooze &&
      !promptWithinBabysitGrace &&
      (isSnoozedWorkspaceResumed(snooze, workspace.lastUserMessageAt) || promptAdvancedWhileSnoozed)
    ) {
      void this.clearSnoozeOnResume(workspace.id);
    } else if (!snooze || !snooze.github) {
      this.githubPoller.clearSnoozeTracking(workspace.id);
    } else if (
      snooze.github.status === "pending_baseline" &&
      hasPendingGitHubBaselines(snooze.github)
    ) {
      snoozeBaselinePending = true;
      void this.githubPoller.captureBaselineForWorkspace(workspace.id);
    } else if (this.githubPoller.handleRuntimePrFastPath(workspace, state, snooze)) {
      snoozeHandledPrFastPath = true;
    } else {
      this.githubPoller.handleCheckRequestIfNew(workspace.id, snooze.github.checkRequestedAt);
    }

    if (!snoozeHandledPrFastPath && !state.settled && !state.hidden && !state.autoSettleDisabled) {
      void this.autoSettleRunner.evaluateForWorkspace(workspace);
    } else if (
      state.settled &&
      !state.hidden &&
      !state.autoSettleDisabled &&
      hasAnyAutoArchiveRule(this.settings)
    ) {
      const newlySettled = !previousState?.settled;
      const prNewlyMerged =
        (Boolean(workspace.githubRuntime?.pullRequest?.isMerged) &&
          !previous?.githubRuntime?.pullRequest?.isMerged) ||
        (Boolean(currentPr?.isMerged) && !previousPr?.isMerged);
      if (newlySettled || prNewlyMerged) {
        void this.autoArchiveRunner.triggerSweep();
      }
    }

    const wasManualPrPollable = previousState
      ? this.githubPoller.isManualPrPollable(previousState, previousPr, previous)
      : false;
    const isManualPrPollable = this.githubPoller.isManualPrPollable(state, currentPr, workspace);
    if (!wasManualPrPollable && isManualPrPollable && !targetChanged) {
      void this.githubPoller.refreshManualPrs([workspace]);
    }

    const prevBabysitTarget =
      previous && previousState
        ? resolveBabysitPrTarget(previous, previousState, previousSnooze, previousPr, this.settings)
        : null;
    const nextBabysitTarget = resolveBabysitPrTarget(
      workspace,
      state,
      snooze,
      currentPr,
      this.settings,
    );
    const prevBabysitId = prevBabysitTarget ? gitHubTargetIdentity(prevBabysitTarget) : null;
    const nextBabysitId = nextBabysitTarget ? gitHubTargetIdentity(nextBabysitTarget) : null;
    const existingBabysitCursor = readWorkspaceBabysit(workspace.metadata);
    const babysitEnabled = resolveEffectiveBabysit(state, this.settings.babysitByDefault);

    if (!nextBabysitTarget) {
      if (prevBabysitTarget) {
        this.githubPoller.clearBabysitTracking(workspace.id);
      }
      if (existingBabysitCursor !== null && (!babysitEnabled || state.settled || state.hidden)) {
        void this.safeSetMetadata(workspace.id, { [BABYSIT_META_KEY]: null });
      }
    } else if (!snoozeBaselinePending) {
      const cursorMatches = existingBabysitCursor?.targetKey === nextBabysitId;
      const runtimeMergeableBecameConflicting =
        workspace.githubRuntime?.pullRequest?.mergeable === "CONFLICTING" &&
        previous?.githubRuntime?.pullRequest?.mergeable !== "CONFLICTING";
      if (!cursorMatches || prevBabysitId !== nextBabysitId || runtimeMergeableBecameConflicting) {
        void this.githubPoller.syncBabysitWorkspaces([workspace.id]);
      }
    }

    const githubSnoozeChanged =
      !previous ||
      previousSnooze?.mode !== snooze?.mode ||
      Boolean(previousSnooze?.github) !== Boolean(snooze?.github);
    if (
      githubSnoozeChanged ||
      targetChanged ||
      wasManualPrPollable !== isManualPrPollable ||
      prevBabysitId !== nextBabysitId
    ) {
      this.githubPoller.schedulePoll();
    }

    const timeSnoozeChanged = !previous || previousSnooze?.snoozedUntil !== snooze?.snoozedUntil;
    if (timeSnoozeChanged) {
      this.autoSettleRunner.scheduleTimeWake();
    }
    this.autoSettleRunner.scheduleAutoSettleSweep();
  }

  private async runStartupSync(): Promise<void> {
    this.githubPoller.schedulePoll();
    this.autoSettleRunner.scheduleTimeWake();

    const syncMetadataWorkspaces: PaseoWorkspace[] = [];
    const startupManualPrWorkspaces: PaseoWorkspace[] = [];
    const startupBabysitInitIds: string[] = [];
    const staleBabysitWorkspaceIds: string[] = [];
    const legacyIconWorkspaceIds: string[] = [];
    const pendingBaselineIds: string[] = [];
    const resumedSettled: Array<{ readonly id: string; readonly state: WorkspaceSidebarState }> = [];
    const resumedActionOrWoke: Array<{
      readonly id: string;
      readonly state: WorkspaceSidebarState;
      readonly clearAction: boolean;
      readonly clearWoke: boolean;
    }> = [];
    const resumedSnoozedIds: string[] = [];

    for (const workspace of this.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      if (workspace.metadata?.[ICON_META_KEY] != null) {
        legacyIconWorkspaceIds.push(workspace.id);
      }
      const state = readSidebarState(workspace.metadata);
      const currentPr = readWorkspacePr(workspace.metadata);
      if (
        isSettledWorkspaceResumed({
          state,
          indicator: workspace.status,
          lastPromptAt: workspace.lastUserMessageAt,
        })
      ) {
        resumedSettled.push({ id: workspace.id, state });
      } else {
        const clearAction = isActionWorkspaceResumed({
          state,
          indicator: workspace.status,
          lastPromptAt: workspace.lastUserMessageAt,
        });
        const clearWoke = isWokeClearedByActivity({
          state,
          indicator: workspace.status,
          lastPromptAt: workspace.lastUserMessageAt,
        });
        if (clearAction || clearWoke) {
          resumedActionOrWoke.push({ id: workspace.id, state, clearAction, clearWoke });
        }
      }
      const snooze = readWorkspaceSnooze(workspace.metadata);
      let pendingBaselineSameManualPr = false;
      if (snooze && isSnoozedWorkspaceResumed(snooze, workspace.lastUserMessageAt)) {
        resumedSnoozedIds.push(workspace.id);
      } else if (
        snooze?.github &&
        snooze.github.status === "pending_baseline" &&
        hasPendingGitHubBaselines(snooze.github)
      ) {
        pendingBaselineIds.push(workspace.id);
        pendingBaselineSameManualPr =
          state.githubTarget?.kind === "pr" &&
          getGitHubSnoozeWatches(snooze.github).some(
            (watch) =>
              watch.baseline === null &&
              watch.target.kind === "pr" &&
              watch.target.url === state.githubTarget!.url &&
              watch.target.number === state.githubTarget!.number,
          );
      }

      const isPendingBaseline =
        snooze?.github?.status === "pending_baseline" &&
        hasPendingGitHubBaselines(snooze.github);
      const babysitTarget = resolveBabysitPrTarget(
        workspace,
        state,
        snooze,
        currentPr,
        this.settings,
      );
      const existingBabysit = readWorkspaceBabysit(workspace.metadata);
      const babysitEnabled = resolveEffectiveBabysit(state, this.settings.babysitByDefault);
      if (babysitTarget) {
        if (
          !isPendingBaseline &&
          (!existingBabysit || existingBabysit.targetKey !== gitHubTargetIdentity(babysitTarget))
        ) {
          startupBabysitInitIds.push(workspace.id);
        }
      } else if (existingBabysit !== null && (!babysitEnabled || state.settled || state.hidden)) {
        staleBabysitWorkspaceIds.push(workspace.id);
      }

      const matchesRuntimePr =
        state.githubTarget?.kind === "pr" &&
        Boolean(workspace.githubRuntime?.pullRequest) &&
        this.githubPoller.runtimePrMatchesTarget(
          workspace.githubRuntime!.pullRequest!,
          state.githubTarget,
        );

      if (
        state.githubTarget?.kind === "pr" &&
        !state.hidden &&
        !pendingBaselineSameManualPr &&
        !matchesRuntimePr &&
        !(
          doesPrSummaryMatchTarget(currentPr, state.githubTarget) &&
          (currentPr?.isMerged || currentPr?.state === "CLOSED")
        )
      ) {
        startupManualPrWorkspaces.push(workspace);
      } else {
        syncMetadataWorkspaces.push(workspace);
      }
    }

    const manualPrOverrides = new Map<string, WorkspacePrSummary>();

    await Promise.all([
      runBounded(resumedSettled, STARTUP_CONCURRENCY, async ({ id, state }) => {
        if (this.disposed) return;
        await this.unsettleWorkspace(id, state);
      }),
      runBounded(
        resumedActionOrWoke,
        STARTUP_CONCURRENCY,
        async ({ id, state, clearAction, clearWoke }) => {
          if (this.disposed) return;
          await this.clearActionOrWokeOnResume(id, state, { clearAction, clearWoke });
        },
      ),
      runBounded(resumedSnoozedIds, STARTUP_CONCURRENCY, async (workspaceId) => {
        if (this.disposed) return;
        await this.clearSnoozeOnResume(workspaceId);
      }),
      runBounded(legacyIconWorkspaceIds, STARTUP_CONCURRENCY, async (workspaceId) => {
        if (this.disposed) return;
        await this.safeSetMetadata(workspaceId, { [ICON_META_KEY]: null });
      }),
      runBounded(staleBabysitWorkspaceIds, STARTUP_CONCURRENCY, async (workspaceId) => {
        if (this.disposed) return;
        await this.safeSetMetadata(workspaceId, { [BABYSIT_META_KEY]: null });
      }),
      runBounded(syncMetadataWorkspaces, STARTUP_CONCURRENCY, async (workspace) => {
        if (this.disposed) return;
        await this.syncWorkspacePrMetadata(workspace, { refreshManualPr: false });
      }),
      this.githubPoller.syncBabysitWorkspaces(startupBabysitInitIds),
      this.githubPoller.syncBaselinesAndManualPrsBatch(
        pendingBaselineIds,
        startupManualPrWorkspaces,
        {
          evaluateAutoSettle: false,
          ensurePlaceholderOnMiss: true,
          resolvedOut: manualPrOverrides,
        },
      ),
    ]);

    if (this.disposed) return;
    this.autoSettleRunner.scheduleTimeWake();
    await this.autoSettleRunner.runAutoSettleSweep(manualPrOverrides);
    this.autoSettleRunner.scheduleAutoSettleSweep({ afterSweep: true });
    this.githubPoller.schedulePoll();
    if (hasAnyAutoArchiveRule(this.settings)) {
      await this.autoArchiveRunner.triggerSweep();
    }
  }

  private async syncWorkspacePrMetadata(
    workspace: PaseoWorkspace,
    options?: { readonly refreshManualPr?: boolean },
  ): Promise<void> {
    if (this.disposed || workspace.background || workspace.archivingAt != null) return;
    const state = readSidebarState(workspace.metadata);
    const currentMirrored = readWorkspacePr(workspace.metadata);

    if (state.githubTarget) {
      if (state.githubTarget.kind === "issue") {
        if (currentMirrored !== null) {
          await this.safeSetMetadata(workspace.id, { [PR_META_KEY]: null });
        }
        return;
      }

      const target = state.githubTarget;
      const runtimePr = workspace.githubRuntime?.pullRequest ?? null;
      if (runtimePr && this.githubPoller.runtimePrMatchesTarget(runtimePr, target)) {
        const runtimeSummary = this.githubPoller.buildManualPrSummaryFromRuntime(
          target,
          runtimePr,
          workspace.githubRuntime?.refreshedAt ?? null,
          currentMirrored,
        );
        if (!prSummariesEqual(currentMirrored, runtimeSummary)) {
          await this.safeSetMetadata(workspace.id, { [PR_META_KEY]: runtimeSummary });
        }
        return;
      }

      const matchesTarget = doesPrSummaryMatchTarget(currentMirrored, target);
      if (!matchesTarget) {
        const manualSummary = buildPlaceholderManualPrSummary(target);
        if (!prSummariesEqual(currentMirrored, manualSummary)) {
          await this.safeSetMetadata(workspace.id, { [PR_META_KEY]: manualSummary });
        }
      }

      if (
        options?.refreshManualPr &&
        !(matchesTarget && (currentMirrored?.isMerged || currentMirrored?.state === "CLOSED"))
      ) {
        const snooze = readWorkspaceSnooze(workspace.metadata);
        const pendingBaselineOnSamePr =
          snooze?.github?.status === "pending_baseline" &&
          hasPendingGitHubBaselines(snooze.github) &&
          getGitHubSnoozeWatches(snooze.github).some(
            (watch) =>
              watch.baseline === null &&
              watch.target.kind === "pr" &&
              watch.target.url === target.url &&
              watch.target.number === target.number,
          );
        if (!pendingBaselineOnSamePr) {
          await this.githubPoller.refreshManualPrs([workspace]);
        }
      }
      return;
    }

    let nextPr = normalizeRuntimePrSummary(workspace.githubRuntime?.pullRequest);
    if (nextPr && !nextPr.isMerged && nextPr.state === "CLOSED") {
      const openReplacement = await this.autoSettleRunner.findOpenPrGuard(workspace, nextPr);
      if (openReplacement) {
        nextPr = openReplacement;
      }
    }

    if (prSummariesEqual(currentMirrored, nextPr)) return;
    await this.safeSetMetadata(workspace.id, { [PR_META_KEY]: nextPr });
  }

  private async clearSnoozeOnResume(workspaceId: string): Promise<void> {
    if (this.disposed || this.unsnoozeInFlight.has(workspaceId)) return;
    this.unsnoozeInFlight.add(workspaceId);
    try {
      this.githubPoller.clearSnoozeTracking(workspaceId);
      await this.safeSetMetadata(workspaceId, { [SNOOZE_META_KEY]: null });
    } finally {
      this.unsnoozeInFlight.delete(workspaceId);
    }
  }

  private async wakeWorkspace(
    workspaceId: string,
    state: WorkspaceSidebarState,
    woke: WokeInfo,
    extraPatch?: Record<string, unknown>,
  ): Promise<void> {
    this.githubPoller.clearSnoozeTracking(workspaceId);
    const workspace = this.workspaces.get(workspaceId);
    const nextState: WorkspaceSidebarState = {
      ...state,
      settled: false,
      settledAt: null,
      settledReason: null,
      ...(woke.reason === "github_pr_state" ? { unsettledAt: new Date().toISOString() } : {}),
      action: false,
      actionAt: null,
      actionOrderKey: null,
      woke,
    };
    await this.safeSetMetadata(workspaceId, {
      ...(extraPatch ?? {}),
      [SNOOZE_META_KEY]: null,
      [STATE_META_KEY]: nextState,
    });
    if (this.disposed || !this.settings.notifyOnSnoozeWake || !this.notifications?.send) {
      return;
    }
    try {
      await this.notifications.send(
        buildSnoozeWakeNotification(
          workspace ?? { id: workspaceId, title: null, name: null },
          woke,
        ),
      );
    } catch (error) {
      logError(`Failed to send wake notification for workspace ${workspaceId}`, error);
    }
  }

  private async unsettleWorkspace(
    workspaceId: string,
    state: WorkspaceSidebarState,
  ): Promise<void> {
    if (this.disposed || !state.settled || this.unsettleInFlight.has(workspaceId)) return;
    this.unsettleInFlight.add(workspaceId);
    this.locallySettledIds.delete(workspaceId);
    try {
      const nextState: WorkspaceSidebarState = {
        ...state,
        settled: false,
        settledAt: null,
        settledReason: null,
        unsettledAt: new Date().toISOString(),
        action: false,
        actionAt: null,
        actionOrderKey: null,
        activeOrderKey: null,
        woke: null,
      };
      await this.safeSetMetadata(workspaceId, { [STATE_META_KEY]: nextState });
    } finally {
      this.unsettleInFlight.delete(workspaceId);
    }
  }

  private async clearActionOrWokeOnResume(
    workspaceId: string,
    state: WorkspaceSidebarState,
    flags: { readonly clearAction: boolean; readonly clearWoke: boolean },
  ): Promise<void> {
    if (this.disposed || this.resumeStateInFlight.has(workspaceId)) return;
    if (!flags.clearAction && !flags.clearWoke) return;
    this.resumeStateInFlight.add(workspaceId);
    try {
      const nextState: WorkspaceSidebarState = {
        ...state,
        ...(flags.clearAction
          ? {
              action: false,
              actionAt: null,
              actionOrderKey: null,
              activeOrderKey: null,
            }
          : {}),
        ...(flags.clearWoke ? { woke: null } : {}),
      };
      await this.safeSetMetadata(workspaceId, { [STATE_META_KEY]: nextState });
    } finally {
      this.resumeStateInFlight.delete(workspaceId);
    }
  }

  private async settleWorkspace(
    workspaceId: string,
    state: WorkspaceSidebarState,
    reason: Exclude<SettledReason, "manual">,
    isPinned: boolean,
    extraPatch?: Record<string, unknown>,
  ): Promise<void> {
    this.githubPoller.clearSnoozeTracking(workspaceId);
    this.githubPoller.clearBabysitTracking(workspaceId);
    if (isPinned) {
      try {
        await this.paseo.workspaces.ref(workspaceId).setPinned(false);
      } catch (error) {
        logError(`Failed to unpin workspace ${workspaceId} on auto-settle`, error);
      }
    }
    const nextState: WorkspaceSidebarState = {
      ...state,
      settled: true,
      settledAt: new Date().toISOString(),
      settledReason: reason,
      action: false,
      actionAt: null,
      actionOrderKey: null,
      pinOrderKey: null,
      activeOrderKey: null,
      woke: null,
    };
    this.locallySettledIds.add(workspaceId);
    const ok = await this.safeSetMetadata(workspaceId, {
      ...(extraPatch ?? {}),
      [SNOOZE_META_KEY]: null,
      [BABYSIT_META_KEY]: null,
      [STATE_META_KEY]: nextState,
    });
    if (!ok) {
      this.locallySettledIds.delete(workspaceId);
      return;
    }
    this.githubPoller.schedulePoll();
    if (hasAnyAutoArchiveRule(this.settings)) {
      void this.autoArchiveRunner.triggerSweep();
    }
  }

  private async handleRegenerateTitle(workspaceId: string, requestedAt: string): Promise<void> {
    if (this.disposed || this.titleRegenInFlight.has(workspaceId)) return;
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return;

    this.titleRegenInFlight.add(workspaceId);
    try {
      const result = await generateWorkspaceTitle(this.paseo, workspace);
      if (this.disposed) return;

      const latestWorkspace = this.workspaces.get(workspaceId) ?? workspace;
      const latestState = readSidebarState(latestWorkspace.metadata);

      if ("title" in result) {
        await this.paseo.workspaces.ref(workspaceId).setTitle(result.title);
        await this.safeSetMetadata(workspaceId, {
          [STATE_META_KEY]: {
            ...latestState,
            regenerateTitleRequestedAt:
              latestState.regenerateTitleRequestedAt === requestedAt
                ? null
                : latestState.regenerateTitleRequestedAt,
            regenerateTitleError: null,
          } satisfies WorkspaceSidebarState,
        });
      } else {
        await this.safeSetMetadata(workspaceId, {
          [STATE_META_KEY]: {
            ...latestState,
            regenerateTitleRequestedAt:
              latestState.regenerateTitleRequestedAt === requestedAt
                ? null
                : latestState.regenerateTitleRequestedAt,
            regenerateTitleError: result.error,
          } satisfies WorkspaceSidebarState,
        });
      }
    } catch (error) {
      logError(`Unexpected error regenerating title for ${workspaceId}`, error);
      const latestWorkspace = this.workspaces.get(workspaceId);
      if (latestWorkspace) {
        const latestState = readSidebarState(latestWorkspace.metadata);
        await this.safeSetMetadata(workspaceId, {
          [STATE_META_KEY]: {
            ...latestState,
            regenerateTitleRequestedAt: null,
            regenerateTitleError: error instanceof Error ? error.message : String(error),
          } satisfies WorkspaceSidebarState,
        });
      }
    } finally {
      this.titleRegenInFlight.delete(workspaceId);
    }
  }

  /**
   * Forgets unconfirmed writes once the store shows them, or once any update
   * arrives after the write resolved (that update already reflects it, even
   * if a later write replaced the value).
   */
  private confirmWrites(workspace: PaseoWorkspace): void {
    const pending = this.unconfirmedWrites.get(workspace.id);
    if (!pending) return;
    for (const [key, entry] of pending) {
      if (entry.resolved || stableJson(workspace.metadata?.[key]) === entry.json) {
        pending.delete(key);
      }
    }
    if (pending.size === 0) this.unconfirmedWrites.delete(workspace.id);
  }

  private async safeSetMetadata(
    workspaceId: string,
    patch: Record<string, unknown>,
  ): Promise<boolean> {
    if (this.disposed) return false;
    patch = compactMetadataPatch(patch);
    const stored = this.workspaces.get(workspaceId)?.metadata;
    let pending = this.unconfirmedWrites.get(workspaceId);
    const changed: Record<string, unknown> = {};
    const changedJson = new Map<string, string>();
    for (const [key, value] of Object.entries(patch)) {
      const json = stableJson(value);
      const current = pending?.get(key)?.json ?? stableJson(stored?.[key]);
      if (json === current) continue;
      changed[key] = value;
      changedJson.set(key, json);
    }
    if (changedJson.size === 0) return true;

    if (!pending) {
      pending = new Map();
      this.unconfirmedWrites.set(workspaceId, pending);
    }
    const written = new Map<string, { readonly json: string; resolved: boolean }>();
    for (const [key, json] of changedJson) {
      const entry = { json, resolved: false };
      pending.set(key, entry);
      written.set(key, entry);
    }
    const settle = (ok: boolean) => {
      const current = this.unconfirmedWrites.get(workspaceId);
      if (!current) return;
      for (const [key, entry] of written) {
        if (current.get(key) !== entry) continue;
        if (ok) entry.resolved = true;
        else current.delete(key);
      }
      if (current.size === 0) this.unconfirmedWrites.delete(workspaceId);
    };

    try {
      await this.paseo.workspaces
        .ref(workspaceId)
        .setMetadata(
          changed as Parameters<ReturnType<PaseoApi["workspaces"]["ref"]>["setMetadata"]>[0],
        );
      settle(true);
      return true;
    } catch (error) {
      settle(false);
      logError(`Failed to write metadata for workspace ${workspaceId}`, error);
      return false;
    }
  }
}
