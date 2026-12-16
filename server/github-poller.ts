import { parseGitHubUrl } from "../shared/github-url";
import {
  BABYSIT_META_KEY,
  createSingleTargetSnoozeView,
  getGitHubSnoozeWatches,
  gitHubTargetIdentity,
  hasPendingGitHubBaselines,
  PR_META_KEY,
  prSummariesEqual,
  readSidebarState,
  readWorkspaceBabysit,
  readWorkspacePr,
  readWorkspaceSnooze,
  SNOOZE_META_KEY,
  withUpdatedGitHubWatchBaselines,
  type GitHubBaseline,
  type GitHubSnooze,
  type GitHubTarget,
  type GitHubWatchedTarget,
  type WokeInfo,
  type WorkspaceBabysitState,
  type WorkspacePrSummary,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "../shared/metadata";
import { BABYSIT_PROMPT_GRACE_MS } from "../shared/snooze";
import type { SidebarHostValues } from "../shared/settings";
import { gitHubTargetKey, runBounded } from "./async-utils";
import {
  fetchTargetDetail,
  fetchTargetsDetailBatch,
  probeTargetsBatch,
  type DetailTargetBatchItem,
  type GraphQLCallResult,
  type ProbeTargetItem,
  type TargetDetailFetchOptions,
  type TargetDetailSnapshot,
  type TargetProbeSnapshot,
} from "./github-client";
import {
  analyzeProbeDelta,
  buildBaselineFromDetail,
  buildBaselineFromProbe,
  canBuildBaselineFromProbe,
  evaluateGitHubActivity,
  evaluateProbeChecksTransition,
  evaluateTargetStateTransition,
  toProbeMemoryState,
  type ProbeMemoryState,
} from "./github-watcher";
import {
  MAX_BACKOFF_MS,
  STARTUP_CONCURRENCY,
  type MonitorRuntimeContext,
  type PaseoActiveAgentEntries,
  type PaseoWorkspace,
  type RateLimitTelemetry,
} from "./monitor-types";
import {
  evaluateBabysitUpdate,
  findPrimaryWorkspaceAgent,
  initBabysitStateFromProbe,
  planBabysitDetailFetch,
  resolveBabysitPrTarget,
} from "./pr-babysitter";
import {
  buildManualPrSummary,
  buildPlaceholderManualPrSummary,
  deriveChecksState,
  doesPrSummaryMatchTarget,
  type GitHubPrStatusSnapshot,
} from "./pr-sync";
import { cancelTimer, logError, scheduleTimer, type TimerHandle } from "./runtime-globals";

type RuntimePullRequest = NonNullable<NonNullable<PaseoWorkspace["githubRuntime"]>["pullRequest"]>;

interface MutableProbeItem {
  readonly key: string;
  readonly target: GitHubTarget;
  includeChecks: boolean;
  includeComments: boolean;
  includeReviews: boolean;
  includeHeadSha: boolean;
  includeReviewDecision: boolean;
  includeMergeable?: boolean;
}

interface ActiveBabysitEntry {
  readonly workspace: PaseoWorkspace;
  readonly state: WorkspaceSidebarState;
  readonly target: GitHubTarget;
  readonly babysitState: WorkspaceBabysitState | null;
}

interface Stage2BabysitTask {
  readonly workspaceId: string;
  readonly targetKey: string;
  readonly target: GitHubTarget;
  readonly babysitState: WorkspaceBabysitState;
  readonly probe: TargetProbeSnapshot;
  readonly detailOptions: TargetDetailFetchOptions;
  readonly previousMemory?: ProbeMemoryState;
}

interface PendingBaselineEntry {
  readonly workspaceId: string;
  readonly workspace: PaseoWorkspace;
  readonly snooze: WorkspaceSnooze;
  readonly github: GitHubSnooze;
  readonly target: GitHubTarget;
  readonly matchesManualPr: boolean;
}

interface ActiveGitHubSnoozeEntry {
  readonly workspace: PaseoWorkspace;
  readonly state: WorkspaceSidebarState;
  readonly snooze: WorkspaceSnooze;
  readonly github: GitHubSnooze;
  readonly watch: GitHubWatchedTarget;
  readonly isMultiTarget: boolean;
}

function probeMemoryKey(workspaceId: string, target: GitHubTarget): string {
  return `${workspaceId}:${gitHubTargetIdentity(target)}`;
}

interface TargetCloseContext {
  readonly sameHostProbeSnapshots?: ReadonlyMap<string, TargetProbeSnapshot>;
  readonly statesByIdentity?: ReadonlyMap<string, string>;
}

/**
 * Returns true when auto-settling on a merged/closed PR is allowed:
 * - Always true for single-target snoozes.
 * - For multi-target snoozes, only true when every other watched PR/issue is already
 *   merged or closed, and no sibling PR transitioned from OPEN into a state whose
 *   auto-settle setting is disabled (preventing target-order-dependent settles).
 */
function canAutoSettleOnTargetClose(
  github: GitHubSnooze,
  closingTarget: GitHubTarget,
  settings: Pick<SidebarHostValues, "settleOnPrMerged" | "settleOnPrClosed">,
  context?: TargetCloseContext,
): boolean {
  const watches = getGitHubSnoozeWatches(github);
  if (watches.length <= 1) return true;
  const closingId = gitHubTargetIdentity(closingTarget);
  const closingHost = closingTarget.host.toLowerCase();
  for (const watch of watches) {
    const watchId = gitHubTargetIdentity(watch.target);
    if (watchId === closingId) continue;
    const sameHostState =
      watch.target.host.toLowerCase() === closingHost
        ? context?.sameHostProbeSnapshots?.get(gitHubTargetKey(watch.target))?.state
        : undefined;
    const latestState =
      context?.statesByIdentity?.get(watchId) ??
      sameHostState ??
      watch.baseline?.prState ??
      "OPEN";
    if (latestState === "OPEN") {
      return false;
    }
    if (watch.target.kind === "pr" && watch.baseline?.prState === "OPEN") {
      if (latestState === "CLOSED" && !settings.settleOnPrClosed) {
        return false;
      }
      if (latestState === "MERGED" && !settings.settleOnPrMerged) {
        return false;
      }
    }
  }
  return true;
}

function upsertProbeItem(
  map: Map<string, MutableProbeItem>,
  item: MutableProbeItem,
): void {
  const existing = map.get(item.key);
  if (existing) {
    existing.includeChecks = existing.includeChecks || item.includeChecks;
    existing.includeComments = existing.includeComments || item.includeComments;
    existing.includeReviews = existing.includeReviews || item.includeReviews;
    existing.includeHeadSha = existing.includeHeadSha || item.includeHeadSha;
    existing.includeReviewDecision = existing.includeReviewDecision || item.includeReviewDecision;
    existing.includeMergeable = Boolean(existing.includeMergeable || item.includeMergeable);
  } else {
    map.set(item.key, { ...item });
  }
}

function mergeDetailBatchItem(
  map: Map<string, DetailTargetBatchItem>,
  key: string,
  target: GitHubTarget,
  options: TargetDetailFetchOptions,
): void {
  const existing = map.get(key);
  if (existing) {
    map.set(key, {
      key,
      target,
      options: {
        includeChecks: existing.options.includeChecks || options.includeChecks,
        includeComments:
          existing.options.includeComments !== false || options.includeComments !== false,
        includeReviews:
          existing.options.includeReviews !== false || options.includeReviews !== false,
        includeReviewThreads:
          existing.options.includeReviewThreads !== false || options.includeReviewThreads !== false,
        includeCommits:
          existing.options.includeCommits !== false || options.includeCommits !== false,
        includeBodies: Boolean(existing.options.includeBodies || options.includeBodies),
        includeMergeable: Boolean(existing.options.includeMergeable || options.includeMergeable),
      },
    });
  } else {
    map.set(key, { key, target, options });
  }
}

function snoozeMatchesManualPr(state: WorkspaceSidebarState, target: GitHubTarget): boolean {
  return (
    state.githubTarget?.kind === "pr" &&
    target.kind === "pr" &&
    state.githubTarget.url === target.url &&
    state.githubTarget.number === target.number
  );
}

/**
 * Owns all GitHub snooze polling, Stage-1/Stage-2 batching, baseline capture,
 * manual PR polling/runtime-deduplication, and per-host rate-limit backoff.
 */
export class GitHubPoller {
  private readonly probeMemory = new Map<string, ProbeMemoryState>();
  private readonly babysitProbeMemory = new Map<string, ProbeMemoryState>();
  private readonly lastCheckRequestHandled = new Map<string, string>();
  private readonly manualPrRefreshSeq = new Map<string, number>();
  private readonly baselineInFlight = new Set<string>();
  private readonly babysitInitInFlight = new Set<string>();
  private readonly babysitDeliverInFlight = new Set<string>();
  private readonly babysitSendGraceUntilMs = new Map<string, number>();
  private readonly hostNextAllowedAtMs = new Map<string, number>();

  private githubPollTimer: TimerHandle | null = null;
  private pollInFlight = false;
  private consecutivePollErrors = 0;

  constructor(private readonly ctx: MonitorRuntimeContext) {}

  stop(): void {
    cancelTimer(this.githubPollTimer);
    this.githubPollTimer = null;
    this.hostNextAllowedAtMs.clear();
  }

  clearWorkspace(workspaceId: string): void {
    this.clearProbeMemoryForWorkspace(workspaceId);
    this.clearBabysitTracking(workspaceId);
    this.lastCheckRequestHandled.delete(workspaceId);
    this.manualPrRefreshSeq.delete(workspaceId);
  }

  clearSnoozeTracking(workspaceId: string): void {
    this.clearProbeMemoryForWorkspace(workspaceId);
    this.lastCheckRequestHandled.delete(workspaceId);
  }

  clearBabysitTracking(workspaceId: string): void {
    this.babysitProbeMemory.delete(workspaceId);
    this.babysitSendGraceUntilMs.delete(workspaceId);
    const prefix = `${workspaceId}:`;
    for (const key of this.babysitProbeMemory.keys()) {
      if (key.startsWith(prefix)) {
        this.babysitProbeMemory.delete(key);
      }
    }
  }

  isWithinBabysitSendGrace(workspaceId: string, nowMs = Date.now()): boolean {
    const until = this.babysitSendGraceUntilMs.get(workspaceId);
    if (until === undefined) return false;
    if (until <= nowMs) {
      this.babysitSendGraceUntilMs.delete(workspaceId);
      return false;
    }
    return true;
  }

  private clearProbeMemoryForWorkspace(workspaceId: string): void {
    this.probeMemory.delete(workspaceId);
    const prefix = `${workspaceId}:`;
    for (const key of this.probeMemory.keys()) {
      if (key.startsWith(prefix)) {
        this.probeMemory.delete(key);
      }
    }
  }

  bumpManualPrRefreshSeq(workspaceId: string): number {
    const next = (this.manualPrRefreshSeq.get(workspaceId) ?? 0) + 1;
    this.manualPrRefreshSeq.set(workspaceId, next);
    return next;
  }

  runtimePrMatchesTarget(runtimePr: RuntimePullRequest, target: GitHubTarget): boolean {
    if (target.kind !== "pr" || runtimePr.number !== target.number) return false;
    const parsed = runtimePr.url ? parseGitHubUrl(runtimePr.url) : null;
    if (!parsed) return false;
    return (
      parsed.host.toLowerCase() === target.host.toLowerCase() &&
      parsed.owner.toLowerCase() === target.owner.toLowerCase() &&
      parsed.repo.toLowerCase() === target.repo.toLowerCase() &&
      parsed.number === target.number
    );
  }

  buildManualPrSummaryFromRuntime(
    target: GitHubTarget,
    runtimePr: RuntimePullRequest,
    refreshedAt: string | null,
    previous?: WorkspacePrSummary | null,
  ): WorkspacePrSummary {
    const state = runtimePr.isMerged ? "MERGED" : runtimePr.state.toUpperCase();
    const isMerged = state === "MERGED";
    // `refreshedAt` moves on every runtime refresh (and every daemon restart).
    // Keep the first observed time so an unchanged merged/closed PR isn't rewritten.
    const keepStateChangedAt =
      previous?.stateChangedAt &&
      previous.number === target.number &&
      previous.url === target.url &&
      previous.state === state &&
      previous.isMerged === isMerged;
    return {
      number: target.number,
      url: target.url,
      state,
      isDraft: state === "OPEN" ? Boolean(runtimePr.isDraft) : false,
      isMerged,
      checksState: deriveChecksState(runtimePr),
      reviewDecision: runtimePr.reviewDecision ?? null,
      repoOwner: target.owner,
      repoName: target.repo,
      isManualOverride: true,
      stateChangedAt:
        isMerged || state === "CLOSED"
          ? keepStateChangedAt
            ? previous.stateChangedAt
            : refreshedAt
          : null,
    };
  }

  isManualPrPollable(
    state: WorkspaceSidebarState,
    currentPr: WorkspacePrSummary | null,
    workspace?: PaseoWorkspace,
  ): boolean {
    if (state.settled || state.hidden) return false;
    const target = state.githubTarget;
    if (!target || target.kind !== "pr") return false;
    if (
      workspace?.githubRuntime?.pullRequest &&
      this.runtimePrMatchesTarget(workspace.githubRuntime.pullRequest, target)
    ) {
      return false;
    }
    if (
      doesPrSummaryMatchTarget(currentPr, target) &&
      (currentPr?.isMerged || currentPr?.state === "CLOSED")
    ) {
      return false;
    }
    return true;
  }

  /**
   * Handles zero-API fast paths for a snoozed PR when Paseo's own `githubRuntime`
   * reports a matching MERGED, CLOSED, or fresh CI check transition.
   */
  handleRuntimePrFastPath(
    workspace: PaseoWorkspace,
    state: WorkspaceSidebarState,
    snooze: WorkspaceSnooze,
  ): boolean {
    const github = snooze.github;
    const runtimePr = workspace.githubRuntime?.pullRequest;
    if (!github || !runtimePr) return false;
    const watches = getGitHubSnoozeWatches(github);
    const isMultiTarget = watches.length > 1;
    const matchingWatch = watches.find(
      (watch) =>
        watch.baseline !== null &&
        watch.target.kind === "pr" &&
        this.runtimePrMatchesTarget(runtimePr, watch.target),
    );
    if (!matchingWatch) {
      return false;
    }

    const singleGithub = createSingleTargetSnoozeView(github, matchingWatch);
    const runtimeState = runtimePr.isMerged ? "MERGED" : runtimePr.state.toUpperCase();
    const nowIso = new Date().toISOString();
    const refreshedAt = workspace.githubRuntime?.refreshedAt ?? null;
    const manualPrPatch = snoozeMatchesManualPr(state, matchingWatch.target) && state.githubTarget
      ? (() => {
          const existingPr = readWorkspacePr(workspace.metadata);
          const nextSummary = this.buildManualPrSummaryFromRuntime(
            state.githubTarget,
            runtimePr,
            refreshedAt,
            existingPr,
          );
          return !prSummariesEqual(existingPr, nextSummary)
            ? { [PR_META_KEY]: nextSummary }
            : undefined;
        })()
      : undefined;

    if (runtimeState === "MERGED" || runtimeState === "CLOSED") {
      const settings = this.ctx.getSettings();
      const transition = evaluateTargetStateTransition({
        github: singleGithub,
        state,
        currentState: runtimeState,
        updatedAt: refreshedAt ?? nowIso,
        settings,
        nowIso,
        isMultiTarget,
        allowAutoSettle: canAutoSettleOnTargetClose(github, matchingWatch.target, settings),
      });
      if (transition?.kind === "auto_settle") {
        void this.ctx.settleWorkspace(
          workspace.id,
          state,
          transition.reason,
          Boolean(workspace.pinnedAt),
          manualPrPatch,
        );
        return true;
      }
      if (transition?.kind === "wake") {
        void this.ctx.wakeWorkspace(workspace.id, state, transition.woke, manualPrPatch);
        return true;
      }
      return false;
    }

    if (github.triggers.checks && refreshedAt) {
      const refreshedMs = Date.parse(refreshedAt);
      const snoozedMs = Date.parse(snooze.snoozedAt);
      if (Number.isFinite(refreshedMs) && Number.isFinite(snoozedMs) && refreshedMs > snoozedMs) {
        const runtimeChecks = deriveChecksState(runtimePr);
        if (runtimeChecks !== null && runtimeChecks !== matchingWatch.baseline!.checksState) {
          const checksOutcome = evaluateProbeChecksTransition({
            github: singleGithub,
            probe: {
              target: matchingWatch.target,
              state: runtimeState,
              isDraft: Boolean(runtimePr.isDraft),
              updatedAt: refreshedAt,
              headSha: null,
              commentsCount: 0,
              reviewsCount: 0,
              reviewThreadsCount: 0,
              checksState: runtimeChecks,
            },
            nowIso,
            isMultiTarget,
          });
          if (checksOutcome.kind === "wake") {
            void this.ctx.wakeWorkspace(workspace.id, state, checksOutcome.woke, manualPrPatch);
            return true;
          }
        }
      }
    }

    return false;
  }

  handleCheckRequestIfNew(workspaceId: string, checkRequestedAt: string | null): boolean {
    if (!checkRequestedAt || this.lastCheckRequestHandled.get(workspaceId) === checkRequestedAt) {
      return false;
    }
    this.lastCheckRequestHandled.set(workspaceId, checkRequestedAt);
    void this.checkSingleGitHubSnooze(workspaceId, true);
    return true;
  }

  applyRateLimit(host: string, telemetry: RateLimitTelemetry): void {
    const normalizedHost = host.toLowerCase();
    const nowMs = Date.now();
    const baseMs = Math.max(30, this.ctx.getSettings().pollIntervalSeconds) * 1_000;
    let throttleMs: number | null = null;

    if (telemetry.retryAfterSeconds !== null) {
      throttleMs = telemetry.retryAfterSeconds * 1_000;
    } else if (telemetry.rateLimit) {
      const { remaining, resetAt } = telemetry.rateLimit;
      if (remaining < 50) {
        const resetMs = resetAt ? Date.parse(resetAt) - nowMs : Number.NaN;
        throttleMs = Number.isFinite(resetMs) && resetMs > 0 ? resetMs + 5_000 : MAX_BACKOFF_MS;
      } else if (remaining < 150) {
        throttleMs = baseMs * 4;
      } else if (remaining < 500) {
        throttleMs = baseMs * 2;
      } else {
        this.hostNextAllowedAtMs.delete(normalizedHost);
        return;
      }
    }

    if (throttleMs !== null) {
      const clampedDelay = Math.min(MAX_BACKOFF_MS, Math.max(baseMs, throttleMs));
      const nextAllowed = nowMs + clampedDelay;
      const existing = this.hostNextAllowedAtMs.get(normalizedHost) ?? 0;
      this.hostNextAllowedAtMs.set(normalizedHost, Math.max(existing, nextAllowed));
    }
  }

  schedulePoll(options?: { readonly reset?: boolean }): void {
    if (this.ctx.isDisposed()) {
      cancelTimer(this.githubPollTimer);
      this.githubPollTimer = null;
      return;
    }

    const activeHosts = this.listActivePollHosts();
    if (activeHosts.size === 0) {
      cancelTimer(this.githubPollTimer);
      this.githubPollTimer = null;
      this.consecutivePollErrors = 0;
      this.hostNextAllowedAtMs.clear();
      return;
    }

    if (this.pollInFlight) return;
    if (this.githubPollTimer !== null && !options?.reset) {
      return;
    }

    cancelTimer(this.githubPollTimer);
    this.githubPollTimer = null;

    const nowMs = Date.now();
    const baseMs = Math.max(30, this.ctx.getSettings().pollIntervalSeconds) * 1_000;
    const backoffMs =
      this.consecutivePollErrors > 0
        ? Math.min(MAX_BACKOFF_MS, baseMs * 2 ** Math.min(this.consecutivePollErrors, 4))
        : baseMs;

    let delayMs = MAX_BACKOFF_MS;
    for (const host of activeHosts) {
      const allowedAt = this.hostNextAllowedAtMs.get(host) ?? 0;
      const hostDelay =
        allowedAt > nowMs + backoffMs ? Math.min(MAX_BACKOFF_MS, allowedAt - nowMs) : backoffMs;
      if (hostDelay < delayMs) {
        delayMs = hostDelay;
      }
    }

    this.githubPollTimer = scheduleTimer(() => {
      this.githubPollTimer = null;
      void this.pollGitHubTargets();
    }, delayMs);
  }

  async captureBaselineForWorkspace(workspaceId: string): Promise<void> {
    await this.syncBaselinesAndManualPrsBatch([workspaceId], []);
  }

  async refreshManualPrs(
    workspaces: ReadonlyArray<PaseoWorkspace>,
    options?: {
      readonly evaluateAutoSettle?: boolean;
      readonly ensurePlaceholderOnMiss?: boolean;
      readonly resolvedOut?: Map<string, WorkspacePrSummary>;
    },
  ): Promise<void> {
    await this.syncBaselinesAndManualPrsBatch([], workspaces, options);
  }

  /**
   * Coalesces pending snooze baseline captures and manual PR refreshes into a
   * single Stage-1 GraphQL probe per host (and at most one batched Stage-2 call
   * per host if any newly snoozed target has activity after `snoozedAt`).
   */
  async syncBaselinesAndManualPrsBatch(
    baselineWorkspaceIds: ReadonlyArray<string>,
    manualPrWorkspaces: ReadonlyArray<PaseoWorkspace>,
    manualPrOptions?: {
      readonly evaluateAutoSettle?: boolean;
      readonly ensurePlaceholderOnMiss?: boolean;
      readonly resolvedOut?: Map<string, WorkspacePrSummary>;
    },
  ): Promise<void> {
    if (
      this.ctx.isDisposed() ||
      (baselineWorkspaceIds.length === 0 && manualPrWorkspaces.length === 0)
    ) {
      return;
    }

    type ManualPrEntry = {
      readonly workspaceId: string;
      readonly target: GitHubTarget;
      readonly seq: number;
    };

    const claimedIds: string[] = [];
    const byHost = new Map<
      string,
      {
        readonly baselines: PendingBaselineEntry[];
        readonly manualPrs: ManualPrEntry[];
        readonly probeItems: Map<string, MutableProbeItem>;
      }
    >();

    const getBucket = (host: string) => {
      const normalized = host.toLowerCase();
      let bucket = byHost.get(normalized);
      if (!bucket) {
        bucket = { baselines: [], manualPrs: [], probeItems: new Map() };
        byHost.set(normalized, bucket);
      }
      return bucket;
    };

    for (const workspaceId of baselineWorkspaceIds) {
      if (this.baselineInFlight.has(workspaceId)) continue;
      const workspace = this.ctx.workspaces.get(workspaceId);
      if (!workspace || workspace.background || workspace.archivingAt != null) continue;
      const snooze = readWorkspaceSnooze(workspace.metadata);
      if (!snooze?.github || !hasPendingGitHubBaselines(snooze.github)) continue;

      this.baselineInFlight.add(workspaceId);
      claimedIds.push(workspaceId);

      const state = readSidebarState(workspace.metadata);
      const currentPr = readWorkspacePr(workspace.metadata);
      const babysitTarget = resolveBabysitPrTarget(
        workspace,
        state,
        snooze,
        currentPr,
        this.ctx.getSettings(),
      );
      const babysitTargetId = babysitTarget ? gitHubTargetIdentity(babysitTarget) : null;
      const triggers = snooze.github.triggers;
      for (const watch of getGitHubSnoozeWatches(snooze.github)) {
        if (watch.baseline !== null) continue;
        const target = watch.target;
        const matchesManualPr = snoozeMatchesManualPr(state, target);
        const matchesBabysit = babysitTargetId === gitHubTargetIdentity(target);

        const bucket = getBucket(target.host);
        bucket.baselines.push({
          workspaceId,
          workspace,
          snooze,
          github: snooze.github,
          target,
          matchesManualPr,
        });

        upsertProbeItem(bucket.probeItems, {
          key: gitHubTargetKey(target),
          target,
          includeChecks: triggers.checks || matchesManualPr,
          includeComments: triggers.comments || matchesBabysit,
          includeReviews: target.kind === "pr" && (triggers.reviews || matchesBabysit),
          includeHeadSha: target.kind === "pr" && (triggers.commits || triggers.comments || matchesBabysit),
          includeReviewDecision: matchesManualPr,
          includeMergeable: matchesBabysit,
        });
      }
    }

    for (const workspace of manualPrWorkspaces) {
      if (workspace.background || workspace.archivingAt != null) continue;
      const state = readSidebarState(workspace.metadata);
      const target = state.githubTarget;
      if (!target || target.kind !== "pr") continue;
      if (
        workspace.githubRuntime?.pullRequest &&
        this.runtimePrMatchesTarget(workspace.githubRuntime.pullRequest, target)
      ) {
        continue;
      }
      const seq = this.bumpManualPrRefreshSeq(workspace.id);
      const bucket = getBucket(target.host);
      bucket.manualPrs.push({ workspaceId: workspace.id, target, seq });
      upsertProbeItem(bucket.probeItems, {
        key: gitHubTargetKey(target),
        target,
        includeChecks: true,
        includeComments: false,
        includeReviews: false,
        includeHeadSha: false,
        includeReviewDecision: true,
      });
    }

    if (byHost.size === 0) return;

    try {
      await Promise.all(
        Array.from(byHost.entries(), async ([host, bucket]) => {
          if (this.ctx.isDisposed()) return;
          const probeResult = await probeTargetsBatch(
            host,
            Array.from(bucket.probeItems.values()),
            this.ctx.authStore,
            this.ctx.getSettings(),
          );
          this.applyRateLimit(host, probeResult);

          await this.finalizeBaselineBatchFromProbe(host, bucket.baselines, probeResult);

          for (const entry of bucket.manualPrs) {
            if (this.ctx.isDisposed()) return;
            if (this.manualPrRefreshSeq.get(entry.workspaceId) !== entry.seq) continue;
            const snapshot = probeResult.snapshots.get(gitHubTargetKey(entry.target));
            if (!snapshot) {
              if (manualPrOptions?.ensurePlaceholderOnMiss) {
                await this.ensureManualPrPlaceholder(entry.workspaceId, entry.target);
              }
              continue;
            }
            await this.applyManualPrSnapshot(entry.workspaceId, entry.target, snapshot, {
              evaluateAutoSettle: manualPrOptions?.evaluateAutoSettle ?? true,
              resolvedOut: manualPrOptions?.resolvedOut,
            });
          }
        }),
      );
    } finally {
      for (const workspaceId of claimedIds) {
        this.baselineInFlight.delete(workspaceId);
      }
    }
  }

  async checkSingleGitHubSnooze(
    workspaceId: string,
    clearRequest: boolean,
    detailCache?: Map<string, Promise<GraphQLCallResult<TargetDetailSnapshot>>>,
    detailOptions?: TargetDetailFetchOptions,
  ): Promise<void> {
    if (this.ctx.isDisposed()) return;
    const workspace = this.ctx.workspaces.get(workspaceId);
    if (!workspace) return;
    const snooze = readWorkspaceSnooze(workspace.metadata);
    const state = readSidebarState(workspace.metadata);
    if (!snooze?.github) return;

    if (hasPendingGitHubBaselines(snooze.github)) {
      await this.captureBaselineForWorkspace(workspaceId);
      return;
    }

    const watches = getGitHubSnoozeWatches(snooze.github);
    const isMultiTarget = watches.length > 1;
    const settings = this.ctx.getSettings();
    const currentPr = readWorkspacePr(workspace.metadata);
    const babysitTarget = resolveBabysitPrTarget(workspace, state, snooze, currentPr, settings);
    const babysitTargetId = babysitTarget ? gitHubTargetIdentity(babysitTarget) : null;
    const readyWatches = watches.filter((watch) => watch.baseline !== null);
    if (readyWatches.length === 0) return;

    const fetched = await Promise.all(
      readyWatches.map(async (watch) => {
        const target: GitHubTarget = watch.target;
        const matchesManualPr = snoozeMatchesManualPr(state, target);
        const matchesBabysit = babysitTargetId === gitHubTargetIdentity(target);
        const effectiveOptions: TargetDetailFetchOptions = detailOptions ?? {
          includeChecks: snooze.github!.triggers.checks || matchesManualPr,
          includeComments: snooze.github!.triggers.comments || matchesBabysit,
          includeReviews: target.kind === "pr" && (snooze.github!.triggers.reviews || matchesBabysit),
          includeReviewThreads:
            target.kind === "pr" && (snooze.github!.triggers.comments || matchesBabysit),
          includeCommits: target.kind === "pr" && snooze.github!.triggers.commits,
          includeBodies: matchesBabysit,
          includeMergeable: matchesBabysit,
        };
        const needActorCheck =
          matchesBabysit ||
          effectiveOptions.includeComments !== false ||
          effectiveOptions.includeReviews !== false ||
          effectiveOptions.includeReviewThreads !== false ||
          effectiveOptions.includeCommits !== false;
        const needGitEmail =
          target.kind === "pr" &&
          snooze.github!.triggers.commits &&
          effectiveOptions.includeCommits !== false;
        const emailCwd = needGitEmail
          ? (workspace.projectRootPath || workspace.workspaceDirectory)
          : null;

        const fetchDetail = () => {
          if (!detailCache) {
            return fetchTargetDetail(target, effectiveOptions, this.ctx.authStore, settings);
          }
          const mask = [
            effectiveOptions.includeChecks ? "1" : "0",
            effectiveOptions.includeComments !== false ? "1" : "0",
            effectiveOptions.includeReviews !== false ? "1" : "0",
            effectiveOptions.includeReviewThreads !== false ? "1" : "0",
            effectiveOptions.includeCommits !== false ? "1" : "0",
            effectiveOptions.includeBodies ? "1" : "0",
            effectiveOptions.includeMergeable ? "1" : "0",
          ].join("");
          const cacheKey = `${target.host.toLowerCase()}:${gitHubTargetKey(target)}:${mask}`;
          let promise = detailCache.get(cacheKey);
          if (!promise) {
            promise = fetchTargetDetail(target, effectiveOptions, this.ctx.authStore, settings);
            detailCache.set(cacheKey, promise);
          }
          return promise;
        };

        const [detailResult, selfLogin, selfEmail] = await Promise.all([
          fetchDetail(),
          needActorCheck
            ? this.ctx.authStore.resolveSelfLogin(target.host, settings)
            : Promise.resolve(null),
          emailCwd ? this.ctx.authStore.resolveGitEmail(emailCwd) : Promise.resolve(null),
        ]);

        this.applyRateLimit(target.host, detailResult);
        return { target, matchesBabysit, detailResult, selfLogin, selfEmail };
      }),
    );

    if (this.ctx.isDisposed()) return;
    const statesByIdentity = new Map<string, string>();
    for (const item of fetched) {
      if (item.detailResult.data) {
        statesByIdentity.set(gitHubTargetIdentity(item.target), item.detailResult.data.state);
      }
    }

    let agentsPromise: Promise<PaseoActiveAgentEntries | null> | null = null;
    const getActiveAgents = () => {
      if (!agentsPromise) {
        agentsPromise = this.fetchActiveAgentsForBabysit();
      }
      return agentsPromise;
    };

    for (let idx = 0; idx < fetched.length; idx += 1) {
      if (this.ctx.isDisposed()) return;
      const item = fetched[idx]!;
      if (item.matchesBabysit && item.detailResult.data && item.detailResult.data.state === "OPEN") {
        const latestWs = this.ctx.workspaces.get(workspaceId) ?? workspace;
        const latestCursor = readWorkspaceBabysit(latestWs.metadata);
        const baseCursor =
          latestCursor && latestCursor.targetKey === gitHubTargetIdentity(item.target)
            ? latestCursor
            : initBabysitStateFromProbe(
                item.target,
                { updatedAt: snooze.snoozedAt },
                snooze.snoozedAt,
                latestCursor,
              );
        const detail = item.detailResult.data;
        const syntheticProbe: TargetProbeSnapshot = {
          target: item.target,
          state: detail.state,
          isDraft: detail.isDraft,
          updatedAt: detail.updatedAt,
          headSha: detail.headSha,
          commentsCount: detail.comments.length,
          reviewsCount: detail.reviews.length,
          reviewThreadsCount: 0,
          checksState: detail.checksState,
          mergeable: detail.mergeable,
          mergeStateStatus: detail.mergeStateStatus,
          baseRefName: detail.baseRefName,
        };
        const evaluation = evaluateBabysitUpdate({
          target: item.target,
          babysitState: baseCursor,
          probe: syntheticProbe,
          detail,
          selfLogin: item.selfLogin,
          settings,
        });
        const delivery = await this.deliverBabysitEvaluation(
          workspaceId,
          item.target,
          evaluation,
          getActiveAgents,
          { updatedAt: detail.updatedAt, clearCheckRequest: clearRequest && idx === fetched.length - 1 },
        );
        if (delivery === "retry" || delivery === "delivered") {
          continue;
        }
      }

      const settledOrWoke = await this.applyStage2SnoozeOutcome(
        workspaceId,
        clearRequest && idx === fetched.length - 1,
        item.target,
        isMultiTarget,
        item.detailResult.data,
        item.detailResult.error,
        item.selfLogin,
        item.selfEmail,
        { statesByIdentity },
      );
      if (settledOrWoke) return;
    }
  }

  private listActiveGitHubSnoozes(): ActiveGitHubSnoozeEntry[] {
    const result: ActiveGitHubSnoozeEntry[] = [];
    for (const workspace of this.ctx.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      const snooze = readWorkspaceSnooze(workspace.metadata);
      if (
        !snooze ||
        (snooze.mode !== "github" && snooze.mode !== "github+time") ||
        !snooze.github
      ) {
        continue;
      }
      const state = readSidebarState(workspace.metadata);
      const watches = getGitHubSnoozeWatches(snooze.github);
      const isMultiTarget = watches.length > 1;
      for (const watch of watches) {
        result.push({
          workspace,
          state,
          snooze,
          github: snooze.github,
          watch,
          isMultiTarget,
        });
      }
    }
    return result;
  }

  private listPollableManualPrWorkspaces(): Array<{
    readonly workspace: PaseoWorkspace;
    readonly state: WorkspaceSidebarState;
    readonly target: GitHubTarget;
  }> {
    const result: Array<{
      workspace: PaseoWorkspace;
      state: WorkspaceSidebarState;
      target: GitHubTarget;
    }> = [];
    for (const workspace of this.ctx.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      const state = readSidebarState(workspace.metadata);
      const currentPr = readWorkspacePr(workspace.metadata);
      if (!this.isManualPrPollable(state, currentPr, workspace) || !state.githubTarget) continue;
      result.push({ workspace, state, target: state.githubTarget });
    }
    return result;
  }

  private listActiveBabysitWorkspacesFromSnoozes(
    activeSnoozes: ReadonlyArray<ActiveGitHubSnoozeEntry>,
  ): ActiveBabysitEntry[] {
    if (activeSnoozes.length === 0) return [];
    const settings = this.ctx.getSettings();
    const seenWorkspaceIds = new Set<string>();
    const result: ActiveBabysitEntry[] = [];
    for (const entry of activeSnoozes) {
      const workspace = entry.workspace;
      if (seenWorkspaceIds.has(workspace.id)) continue;
      seenWorkspaceIds.add(workspace.id);
      if (this.ctx.isLocallySettled(workspace.id)) continue;
      const currentPr = readWorkspacePr(workspace.metadata);
      const target = resolveBabysitPrTarget(
        workspace,
        entry.state,
        entry.snooze,
        currentPr,
        settings,
      );
      if (!target) continue;
      const rawBabysit = readWorkspaceBabysit(workspace.metadata);
      const babysitState =
        rawBabysit && rawBabysit.targetKey === gitHubTargetIdentity(target) ? rawBabysit : null;
      result.push({ workspace, state: entry.state, target, babysitState });
    }
    return result;
  }

  private listActivePollHosts(): Set<string> {
    const hosts = new Set<string>();
    for (const workspace of this.ctx.workspaces.values()) {
      if (workspace.background || workspace.archivingAt != null) continue;
      if (this.ctx.isLocallySettled(workspace.id)) continue;
      const snooze = readWorkspaceSnooze(workspace.metadata);
      if (snooze && (snooze.mode === "github" || snooze.mode === "github+time") && snooze.github) {
        for (const watch of getGitHubSnoozeWatches(snooze.github)) {
          hosts.add(watch.target.host.toLowerCase());
        }
      }
      const state = readSidebarState(workspace.metadata);
      const currentPr = readWorkspacePr(workspace.metadata);
      if (state.githubTarget && this.isManualPrPollable(state, currentPr, workspace)) {
        hosts.add(state.githubTarget.host.toLowerCase());
      }
    }
    return hosts;
  }

  /**
   * Immediately probes a set of GitHub-snoozed babysat workspaces to capture
   * their initial review/comment cursor (and notify immediately if already conflicting).
   */
  async syncBabysitWorkspaces(workspaceIds: ReadonlyArray<string>): Promise<void> {
    if (this.ctx.isDisposed() || workspaceIds.length === 0) return;

    const settings = this.ctx.getSettings();
    const claimedIds: string[] = [];
    const byHost = new Map<
      string,
      {
        readonly entries: ActiveBabysitEntry[];
        readonly probeItems: Map<string, MutableProbeItem>;
      }
    >();

    for (const workspaceId of workspaceIds) {
      if (this.babysitInitInFlight.has(workspaceId)) continue;
      const workspace = this.ctx.workspaces.get(workspaceId);
      if (!workspace || workspace.background || workspace.archivingAt != null) continue;
      if (this.ctx.isLocallySettled(workspaceId)) continue;
      const state = readSidebarState(workspace.metadata);
      const snooze = readWorkspaceSnooze(workspace.metadata);
      const currentPr = readWorkspacePr(workspace.metadata);
      const target = resolveBabysitPrTarget(workspace, state, snooze, currentPr, settings);
      if (!target) continue;

      this.babysitInitInFlight.add(workspaceId);
      claimedIds.push(workspaceId);

      const rawBabysit = readWorkspaceBabysit(workspace.metadata);
      const babysitState =
        rawBabysit && rawBabysit.targetKey === gitHubTargetIdentity(target) ? rawBabysit : null;

      const host = target.host.toLowerCase();
      let bucket = byHost.get(host);
      if (!bucket) {
        bucket = { entries: [], probeItems: new Map() };
        byHost.set(host, bucket);
      }
      bucket.entries.push({ workspace, state, target, babysitState });
      upsertProbeItem(bucket.probeItems, {
        key: gitHubTargetKey(target),
        target,
        includeChecks: false,
        includeComments: true,
        includeReviews: true,
        includeHeadSha: true,
        includeReviewDecision: false,
        includeMergeable: true,
      });
    }

    if (byHost.size === 0) return;

    let agentsPromise: Promise<PaseoActiveAgentEntries | null> | null = null;
    const getActiveAgents = () => {
      if (!agentsPromise) {
        agentsPromise = this.fetchActiveAgentsForBabysit();
      }
      return agentsPromise;
    };

    try {
      await Promise.all(
        Array.from(byHost.entries(), async ([host, bucket]) => {
          if (this.ctx.isDisposed()) return;
          const probeResult = await probeTargetsBatch(
            host,
            Array.from(bucket.probeItems.values()),
            this.ctx.authStore,
            this.ctx.getSettings(),
          );
          this.applyRateLimit(host, probeResult);

          const nowIso = new Date().toISOString();
          for (const entry of bucket.entries) {
            if (this.ctx.isDisposed()) return;
            const probe = probeResult.snapshots.get(gitHubTargetKey(entry.target));
            if (!probe) continue;
            await this.applyStage1BabysitOutcome(entry, probe, nowIso, getActiveAgents);
          }
        }),
      );
    } finally {
      for (const id of claimedIds) {
        this.babysitInitInFlight.delete(id);
      }
    }
  }

  private async fetchActiveAgentsForBabysit(): Promise<PaseoActiveAgentEntries | null> {
    try {
      const res = await this.ctx.paseo.agents.list({
        scope: "active",
        filter: { includeArchived: false, includeBackground: false },
      });
      return res.entries;
    } catch (error) {
      logError("Failed to list active agents for PR babysit", error);
      return null;
    }
  }

  private buildUpdatedSnoozeAfterBabysit(
    snooze: WorkspaceSnooze,
    target: GitHubTarget,
    nextBabysitState: WorkspaceBabysitState,
    sentAtIso: string,
    options?: {
      readonly updatedAt?: string | null;
      readonly clearCheckRequest?: boolean;
    },
  ): WorkspaceSnooze {
    if (!snooze.github) {
      return { ...snooze, lastBabysitPromptAt: sentAtIso };
    }
    const targetId = gitHubTargetIdentity(target);
    const matchingWatch = getGitHubSnoozeWatches(snooze.github).find(
      (watch) => gitHubTargetIdentity(watch.target) === targetId,
    );
    let nextGithub = snooze.github;
    if (matchingWatch?.baseline) {
      const prev = matchingWatch.baseline;
      const nextReviewAt =
        Date.parse(nextBabysitState.lastReviewAt) > Date.parse(prev.lastReviewAt)
          ? nextBabysitState.lastReviewAt
          : prev.lastReviewAt;
      const nextCommentAt =
        Date.parse(nextBabysitState.lastCommentAt) > Date.parse(prev.lastCommentAt)
          ? nextBabysitState.lastCommentAt
          : prev.lastCommentAt;
      const nextUpdatedAt =
        options?.updatedAt &&
        (!prev.updatedAt || Date.parse(options.updatedAt) > Date.parse(prev.updatedAt))
          ? options.updatedAt
          : prev.updatedAt;
      if (
        nextReviewAt !== prev.lastReviewAt ||
        nextCommentAt !== prev.lastCommentAt ||
        nextUpdatedAt !== prev.updatedAt
      ) {
        const updates = new Map<string, GitHubBaseline>([
          [
            targetId,
            {
              ...prev,
              lastReviewAt: nextReviewAt,
              lastCommentAt: nextCommentAt,
              updatedAt: nextUpdatedAt,
            },
          ],
        ]);
        nextGithub = withUpdatedGitHubWatchBaselines(snooze.github, updates);
      }
    }
    if (options?.clearCheckRequest) {
      nextGithub = {
        ...nextGithub,
        checkRequestedAt: null,
        status: nextGithub.status === "error" ? "watching" : nextGithub.status,
        lastError: nextGithub.status === "error" ? null : nextGithub.lastError,
      };
    }
    return {
      ...snooze,
      lastBabysitPromptAt: sentAtIso,
      github: nextGithub,
    };
  }

  private async deliverBabysitEvaluation(
    workspaceId: string,
    target: GitHubTarget,
    evaluation: ReturnType<typeof evaluateBabysitUpdate>,
    getActiveAgents: () => Promise<PaseoActiveAgentEntries | null>,
    options?: {
      readonly updatedAt?: string | null;
      readonly clearCheckRequest?: boolean;
    },
  ): Promise<"noop" | "delivered" | "retry"> {
    if (this.ctx.isDisposed()) return "retry";
    const latestWorkspace = this.ctx.workspaces.get(workspaceId);
    if (!latestWorkspace || latestWorkspace.background || latestWorkspace.archivingAt != null) {
      return "noop";
    }
    const latestState = readSidebarState(latestWorkspace.metadata);
    const latestSnooze = readWorkspaceSnooze(latestWorkspace.metadata);
    const latestPr = readWorkspacePr(latestWorkspace.metadata);
    const currentTarget = resolveBabysitPrTarget(
      latestWorkspace,
      latestState,
      latestSnooze,
      latestPr,
      this.ctx.getSettings(),
    );
    if (!currentTarget || gitHubTargetIdentity(currentTarget) !== gitHubTargetIdentity(target)) {
      return "noop";
    }

    if (!evaluation.message) {
      if (evaluation.stateChanged) {
        await this.ctx.safeSetMetadata(workspaceId, {
          [BABYSIT_META_KEY]: evaluation.nextState,
        });
      }
      return "noop";
    }

    if (this.babysitDeliverInFlight.has(workspaceId)) return "retry";
    this.babysitDeliverInFlight.add(workspaceId);
    try {
      const agents = await getActiveAgents();
      if (this.ctx.isDisposed() || !agents) return "retry";
      const primaryAgent = findPrimaryWorkspaceAgent(agents, latestWorkspace);
      if (!primaryAgent) return "retry";

      // Stamp grace window & lastBabysitPromptAt BEFORE sending so neither the
      // daemon nor clients auto-unsnooze the workspace when lastUserMessageAt moves.
      const preSendIso = new Date().toISOString();
      this.babysitSendGraceUntilMs.set(workspaceId, Date.now() + BABYSIT_PROMPT_GRACE_MS);
      if (latestSnooze) {
        await this.ctx.safeSetMetadata(workspaceId, {
          [SNOOZE_META_KEY]: {
            ...latestSnooze,
            lastBabysitPromptAt: preSendIso,
          } satisfies WorkspaceSnooze,
        });
      }

      await this.ctx.paseo.agents.ref(primaryAgent.id).send(evaluation.message, {
        activeTurnBehavior: "queue",
      });
      if (this.ctx.isDisposed()) return "delivered";

      const postSendIso = new Date().toISOString();
      this.babysitSendGraceUntilMs.set(workspaceId, Date.now() + BABYSIT_PROMPT_GRACE_MS);
      const postSendWs = this.ctx.workspaces.get(workspaceId) ?? latestWorkspace;
      const postSendSnooze = readWorkspaceSnooze(postSendWs.metadata) ?? latestSnooze;
      const patch: Record<string, unknown> = {
        [BABYSIT_META_KEY]: evaluation.nextState,
      };
      if (postSendSnooze) {
        patch[SNOOZE_META_KEY] = this.buildUpdatedSnoozeAfterBabysit(
          postSendSnooze,
          target,
          evaluation.nextState,
          postSendIso,
          options,
        );
      }
      await this.ctx.safeSetMetadata(workspaceId, patch);
      return "delivered";
    } catch (error) {
      logError(`Failed to deliver PR babysit update for workspace ${workspaceId}`, error);
      return "retry";
    } finally {
      this.babysitDeliverInFlight.delete(workspaceId);
    }
  }

  private async applyStage1BabysitOutcome(
    entry: ActiveBabysitEntry,
    probe: TargetProbeSnapshot,
    nowIso: string,
    getActiveAgents: () => Promise<PaseoActiveAgentEntries | null>,
  ): Promise<void> {
    const workspaceId = entry.workspace.id;
    const memKey = probeMemoryKey(workspaceId, entry.target);

    if (probe.state !== "OPEN") {
      this.babysitProbeMemory.delete(memKey);
      if (entry.babysitState !== null) {
        await this.ctx.safeSetMetadata(workspaceId, { [BABYSIT_META_KEY]: null });
      }
      return;
    }

    this.babysitProbeMemory.set(memKey, toProbeMemoryState(probe));
    const latestWs = this.ctx.workspaces.get(workspaceId) ?? entry.workspace;
    const existingCursor = readWorkspaceBabysit(latestWs.metadata);
    const snooze = readWorkspaceSnooze(latestWs.metadata);
    const floorIso = snooze?.snoozedAt ?? nowIso;
    const baseState =
      entry.babysitState ??
      initBabysitStateFromProbe(entry.target, probe, floorIso, existingCursor);
    const isInitial = entry.babysitState === null;

    const evaluation = evaluateBabysitUpdate({
      target: entry.target,
      babysitState: baseState,
      probe,
      detail: null,
      selfLogin: null,
      settings: this.ctx.getSettings(),
    });

    if (evaluation.message) {
      const delivery = await this.deliverBabysitEvaluation(
        workspaceId,
        entry.target,
        evaluation,
        getActiveAgents,
        { updatedAt: probe.updatedAt },
      );
      // If delivery failed on initial capture (e.g. no active agent yet), still persist the
      // initial baseline with `lastRebaseNotifiedHeadSha: null` so reviews aren't missed
      // and the conflict notice retries once an agent is available.
      if (delivery === "retry" && isInitial) {
        const storedAfter = readWorkspaceBabysit(this.ctx.workspaces.get(workspaceId)?.metadata);
        if (storedAfter?.targetKey !== baseState.targetKey) {
          await this.ctx.safeSetMetadata(workspaceId, { [BABYSIT_META_KEY]: baseState });
        }
      }
      return;
    }

    if (isInitial || evaluation.stateChanged) {
      await this.ctx.safeSetMetadata(workspaceId, {
        [BABYSIT_META_KEY]: evaluation.nextState,
      });
    }
  }

  private async ensureManualPrPlaceholder(
    workspaceId: string,
    target: GitHubTarget,
  ): Promise<void> {
    const latestWorkspace = this.ctx.workspaces.get(workspaceId);
    if (!latestWorkspace || latestWorkspace.background || latestWorkspace.archivingAt != null) {
      return;
    }
    const latestState = readSidebarState(latestWorkspace.metadata);
    if (
      latestState.githubTarget?.kind === "pr" &&
      latestState.githubTarget.url === target.url &&
      latestState.githubTarget.number === target.number
    ) {
      const currentMirrored = readWorkspacePr(latestWorkspace.metadata);
      if (!doesPrSummaryMatchTarget(currentMirrored, latestState.githubTarget)) {
        const placeholder = buildPlaceholderManualPrSummary(latestState.githubTarget);
        await this.ctx.safeSetMetadata(workspaceId, { [PR_META_KEY]: placeholder });
      }
    }
  }

  private async applyManualPrSnapshot(
    workspaceId: string,
    target: GitHubTarget,
    snapshot: GitHubPrStatusSnapshot,
    options?: {
      readonly evaluateAutoSettle?: boolean;
      readonly resolvedOut?: Map<string, WorkspacePrSummary>;
    },
  ): Promise<void> {
    if (this.ctx.isDisposed()) return;
    const latestWorkspace = this.ctx.workspaces.get(workspaceId);
    if (!latestWorkspace || latestWorkspace.background || latestWorkspace.archivingAt != null) {
      return;
    }
    const latestState = readSidebarState(latestWorkspace.metadata);
    if (
      latestState.githubTarget?.kind !== "pr" ||
      latestState.githubTarget.url !== target.url ||
      latestState.githubTarget.number !== target.number
    ) {
      return;
    }

    const nextSummary = buildManualPrSummary(
      latestState.githubTarget,
      snapshot,
      new Date().toISOString(),
    );
    options?.resolvedOut?.set(workspaceId, nextSummary);

    const currentMirrored = readWorkspacePr(latestWorkspace.metadata);
    if (!prSummariesEqual(currentMirrored, nextSummary)) {
      await this.ctx.safeSetMetadata(workspaceId, { [PR_META_KEY]: nextSummary });
    }

    if (
      options?.evaluateAutoSettle !== false &&
      !latestState.settled &&
      !latestState.hidden &&
      !latestState.autoSettleDisabled &&
      (nextSummary.isMerged || nextSummary.state === "CLOSED")
    ) {
      await this.ctx.evaluateAutoSettleForWorkspace(latestWorkspace, undefined, nextSummary);
    }
  }

  private async finalizeBaselineBatchFromProbe(
    host: string,
    entries: ReadonlyArray<PendingBaselineEntry>,
    probeResult: {
      readonly snapshots: Map<string, TargetProbeSnapshot>;
      readonly missingKeys: Set<string>;
      readonly error: string | null;
    },
    prefetchedDetails?: Map<string, TargetDetailSnapshot>,
  ): Promise<void> {
    if (entries.length === 0 || this.ctx.isDisposed()) return;

    const needsDetail: Array<{
      readonly entry: PendingBaselineEntry;
      readonly probe: TargetProbeSnapshot;
      readonly detailKey: string;
      readonly options: TargetDetailFetchOptions;
    }> = [];

    const baselineUpdatesByWs = new Map<string, Map<string, GitHubBaseline>>();
    const babysitInitByWs = new Map<
      string,
      { readonly target: GitHubTarget; readonly probe: TargetProbeSnapshot; readonly cursor: WorkspaceBabysitState }
    >();
    const manualPrUpdatesByWs = new Map<string, WorkspacePrSummary>();
    const errorsByWs = new Map<string, string>();
    const fallbackSnoozeByWs = new Map<string, WorkspaceSnooze>();
    const workspaceByWs = new Map<string, PaseoWorkspace>();

    const recordBaseline = (
      entry: PendingBaselineEntry,
      probe: TargetProbeSnapshot,
      detail: TargetDetailSnapshot | null,
    ) => {
      const { workspaceId, workspace, snooze, target } = entry;
      const nowIso = new Date().toISOString();
      const baseline = detail
        ? buildBaselineFromDetail(detail, snooze.snoozedAt, nowIso)
        : buildBaselineFromProbe(probe, snooze.snoozedAt, nowIso);
      const prSummarySource: GitHubPrStatusSnapshot = detail ?? probe;

      let map = baselineUpdatesByWs.get(workspaceId);
      if (!map) {
        map = new Map();
        baselineUpdatesByWs.set(workspaceId, map);
      }
      map.set(gitHubTargetIdentity(target), baseline);
      fallbackSnoozeByWs.set(workspaceId, snooze);
      workspaceByWs.set(workspaceId, workspace);

      const latestWorkspace = this.ctx.workspaces.get(workspaceId) ?? workspace;
      const latestState = readSidebarState(latestWorkspace.metadata);
      const latestPr = readWorkspacePr(latestWorkspace.metadata);
      const babysitTarget = resolveBabysitPrTarget(
        latestWorkspace,
        latestState,
        snooze,
        latestPr,
        this.ctx.getSettings(),
      );
      if (
        babysitTarget &&
        gitHubTargetIdentity(babysitTarget) === gitHubTargetIdentity(target) &&
        probe.state === "OPEN"
      ) {
        this.babysitProbeMemory.set(probeMemoryKey(workspaceId, target), toProbeMemoryState(probe));
        const existingCursor = readWorkspaceBabysit(latestWorkspace.metadata);
        const floorIso =
          Date.parse(baseline.lastReviewAt) > Date.parse(baseline.lastCommentAt)
            ? baseline.lastReviewAt
            : baseline.lastCommentAt;
        const initCursor = initBabysitStateFromProbe(target, probe, floorIso, existingCursor);
        babysitInitByWs.set(workspaceId, { target, probe, cursor: initCursor });
      }
      if (snoozeMatchesManualPr(latestState, target) && latestState.githubTarget) {
        const nextSummary = buildManualPrSummary(
          latestState.githubTarget,
          prSummarySource,
          nowIso,
        );
        const currentMirrored = readWorkspacePr(latestWorkspace.metadata);
        if (!prSummariesEqual(currentMirrored, nextSummary)) {
          manualPrUpdatesByWs.set(workspaceId, nextSummary);
        }
      }
    };

    const flushBaselineWrites = async () => {
      const affectedIds = new Set<string>([
        ...baselineUpdatesByWs.keys(),
        ...errorsByWs.keys(),
      ]);
      const conflictChecks: Array<{
        readonly workspaceId: string;
        readonly target: GitHubTarget;
        readonly probe: TargetProbeSnapshot;
        readonly cursor: WorkspaceBabysitState;
      }> = [];
      for (const workspaceId of affectedIds) {
        if (this.ctx.isDisposed()) return;
        const latestWorkspace =
          this.ctx.workspaces.get(workspaceId) ?? workspaceByWs.get(workspaceId);
        const latestSnooze =
          (latestWorkspace ? readWorkspaceSnooze(latestWorkspace.metadata) : null) ??
          fallbackSnoozeByWs.get(workspaceId);
        if (!latestSnooze?.github) continue;

        const updates = baselineUpdatesByWs.get(workspaceId) ?? new Map<string, GitHubBaseline>();
        const errorMessage = errorsByWs.get(workspaceId);
        const nextGithub = withUpdatedGitHubWatchBaselines(
          latestSnooze.github,
          updates,
          errorMessage ? { status: "error", lastError: errorMessage } : undefined,
        );
        const manualPr = manualPrUpdatesByWs.get(workspaceId);
        const babysitInit = babysitInitByWs.get(workspaceId);
        const patch: Record<string, unknown> = {
          [SNOOZE_META_KEY]: {
            ...latestSnooze,
            github: nextGithub,
          } satisfies WorkspaceSnooze,
          ...(manualPr ? { [PR_META_KEY]: manualPr } : {}),
          ...(babysitInit ? { [BABYSIT_META_KEY]: babysitInit.cursor } : {}),
        };
        await this.ctx.safeSetMetadata(workspaceId, patch);
        if (babysitInit) {
          conflictChecks.push({ workspaceId, ...babysitInit });
        }
      }
      baselineUpdatesByWs.clear();
      babysitInitByWs.clear();
      manualPrUpdatesByWs.clear();
      errorsByWs.clear();

      if (conflictChecks.length > 0 && !this.ctx.isDisposed()) {
        let agentsPromise: Promise<PaseoActiveAgentEntries | null> | null = null;
        const getActiveAgents = () => {
          if (!agentsPromise) {
            agentsPromise = this.fetchActiveAgentsForBabysit();
          }
          return agentsPromise;
        };
        const settings = this.ctx.getSettings();
        for (const item of conflictChecks) {
          if (this.ctx.isDisposed()) return;
          const evaluation = evaluateBabysitUpdate({
            target: item.target,
            babysitState: item.cursor,
            probe: item.probe,
            detail: null,
            selfLogin: null,
            settings,
          });
          if (evaluation.message || evaluation.stateChanged) {
            await this.deliverBabysitEvaluation(
              item.workspaceId,
              item.target,
              evaluation,
              getActiveAgents,
              { updatedAt: item.probe.updatedAt },
            );
          }
        }
      }
    };

    for (const entry of entries) {
      if (this.ctx.isDisposed()) return;
      const { workspaceId, workspace, snooze, github, target, matchesManualPr } = entry;
      const targetKey = gitHubTargetKey(target);
      const probe = probeResult.snapshots.get(targetKey);

      if (!probe) {
        const errorMessage = probeResult.missingKeys.has(targetKey)
          ? `${target.kind === "pr" ? "PR" : "Issue"} #${target.number} not found`
          : (probeResult.error ?? "Could not fetch GitHub target");
        errorsByWs.set(workspaceId, errorMessage);
        fallbackSnoozeByWs.set(workspaceId, snooze);
        workspaceByWs.set(workspaceId, workspace);
        continue;
      }

      // Seed exact Stage-1 counts into probeMemory so the next poll does zero phantom Stage-2 fetches.
      this.probeMemory.set(probeMemoryKey(workspaceId, target), toProbeMemoryState(probe));

      if (canBuildBaselineFromProbe(probe, snooze.snoozedAt)) {
        recordBaseline(entry, probe, null);
      } else {
        const options: TargetDetailFetchOptions = {
          includeChecks: github.triggers.checks || matchesManualPr,
          includeComments: github.triggers.comments,
          includeReviews: target.kind === "pr" && github.triggers.reviews,
          includeReviewThreads: target.kind === "pr" && github.triggers.comments,
          includeCommits: false,
        };
        const detailKey = `baseline:${targetKey}`;
        const prefetched =
          prefetchedDetails?.get(detailKey) ?? prefetchedDetails?.get(targetKey) ?? null;
        if (prefetched) {
          recordBaseline(entry, probe, prefetched);
        } else {
          needsDetail.push({ entry, probe, detailKey, options });
        }
      }
    }

    if (needsDetail.length > 0 && !this.ctx.isDisposed()) {
      const batchItemsByKey = new Map<string, DetailTargetBatchItem>();
      for (const item of needsDetail) {
        mergeDetailBatchItem(batchItemsByKey, item.detailKey, item.entry.target, item.options);
      }

      const detailBatch = await fetchTargetsDetailBatch(
        host,
        Array.from(batchItemsByKey.values()),
        this.ctx.authStore,
        this.ctx.getSettings(),
      );
      this.applyRateLimit(host, detailBatch);

      for (const item of needsDetail) {
        if (this.ctx.isDisposed()) return;
        recordBaseline(item.entry, item.probe, detailBatch.snapshots.get(item.detailKey) ?? null);
      }
    }

    await flushBaselineWrites();
  }

  private async pollGitHubTargets(): Promise<void> {
    if (this.ctx.isDisposed() || this.pollInFlight) return;
    this.pollInFlight = true;
    const claimedBaselineIds: string[] = [];
    try {
      const activeSnoozes = this.listActiveGitHubSnoozes();
      const pollableManualPrs = this.listPollableManualPrWorkspaces().filter(
        (entry) => !this.ctx.isLocallySettled(entry.workspace.id),
      );
      const activeBabysits = this.listActiveBabysitWorkspacesFromSnoozes(activeSnoozes);
      if (
        activeSnoozes.length === 0 &&
        pollableManualPrs.length === 0 &&
        activeBabysits.length === 0
      ) {
        return;
      }

      const byHost = new Map<
        string,
        {
          readonly pendingBaselines: PendingBaselineEntry[];
          readonly snoozes: ActiveGitHubSnoozeEntry[];
          readonly manualPrs: Array<(typeof pollableManualPrs)[number]>;
          readonly babysits: ActiveBabysitEntry[];
          readonly probeItems: Map<string, MutableProbeItem>;
        }
      >();
      const getHostBucket = (host: string) => {
        const normalized = host.toLowerCase();
        let bucket = byHost.get(normalized);
        if (!bucket) {
          bucket = {
            pendingBaselines: [],
            snoozes: [],
            manualPrs: [],
            babysits: [],
            probeItems: new Map(),
          };
          byHost.set(normalized, bucket);
        }
        return bucket;
      };

      const pendingBaselineSameManualPrIds = new Set<string>();
      const pendingBaselineWorkspaceIds = new Set<string>();
      const babysitTargetByWs = new Map(
        activeBabysits.map((item) => [item.workspace.id, gitHubTargetIdentity(item.target)]),
      );
      for (const entry of activeSnoozes) {
        const target = entry.watch.target;
        const triggers = entry.github.triggers;
        const isPr = target.kind === "pr";
        const key = gitHubTargetKey(target);

        if (!entry.watch.baseline) {
          if (this.baselineInFlight.has(entry.workspace.id)) continue;
          const matchesManualPr = snoozeMatchesManualPr(entry.state, target);
          const matchesBabysit = babysitTargetByWs.get(entry.workspace.id) === gitHubTargetIdentity(target);
          if (matchesManualPr) pendingBaselineSameManualPrIds.add(entry.workspace.id);
          pendingBaselineWorkspaceIds.add(entry.workspace.id);
          const bucket = getHostBucket(target.host);
          bucket.pendingBaselines.push({
            workspaceId: entry.workspace.id,
            workspace: entry.workspace,
            snooze: entry.snooze,
            github: entry.github,
            target,
            matchesManualPr,
          });
          upsertProbeItem(bucket.probeItems, {
            key,
            target,
            includeChecks: (isPr && triggers.checks) || matchesManualPr,
            includeComments: triggers.comments || matchesBabysit,
            includeReviews: isPr && (triggers.reviews || matchesBabysit),
            includeHeadSha: isPr && (triggers.commits || triggers.comments || matchesBabysit),
            includeReviewDecision: matchesManualPr,
            includeMergeable: matchesBabysit,
          });
        } else {
          const bucket = getHostBucket(target.host);
          bucket.snoozes.push(entry);
          upsertProbeItem(bucket.probeItems, {
            key,
            target,
            includeChecks: isPr && triggers.checks,
            includeComments: triggers.comments,
            includeReviews: isPr && triggers.reviews,
            includeHeadSha: isPr && (triggers.commits || triggers.comments),
            includeReviewDecision: false,
          });
        }
      }

      for (const entry of pollableManualPrs) {
        if (pendingBaselineSameManualPrIds.has(entry.workspace.id)) continue;
        const bucket = getHostBucket(entry.target.host);
        bucket.manualPrs.push(entry);
        upsertProbeItem(bucket.probeItems, {
          key: gitHubTargetKey(entry.target),
          target: entry.target,
          includeChecks: true,
          includeComments: false,
          includeReviews: false,
          includeHeadSha: false,
          includeReviewDecision: true,
        });
      }

      for (const entry of activeBabysits) {
        if (
          this.babysitInitInFlight.has(entry.workspace.id) ||
          pendingBaselineWorkspaceIds.has(entry.workspace.id)
        ) {
          continue;
        }
        const bucket = getHostBucket(entry.target.host);
        bucket.babysits.push(entry);
        upsertProbeItem(bucket.probeItems, {
          key: gitHubTargetKey(entry.target),
          target: entry.target,
          includeChecks: false,
          includeComments: true,
          includeReviews: true,
          includeHeadSha: true,
          includeReviewDecision: false,
          includeMergeable: true,
        });
      }

      if (byHost.size === 0) return;

      let babysitAgentsPromise: Promise<PaseoActiveAgentEntries | null> | null = null;
      const getBabysitActiveAgents = () => {
        if (!babysitAgentsPromise) {
          babysitAgentsPromise = this.fetchActiveAgentsForBabysit();
        }
        return babysitAgentsPromise;
      };

      const nowMs = Date.now();
      let hadTransportError = false;
      const resolvedWorkspaceIds = new Set<string>();
      // A workspace's snooze has one status for all its targets, so errors and
      // clears are collected across targets and hosts and settled after the pass.
      // Writing them per target flips a multi-target snooze between "error" and
      // "watching" on every poll when only one target is missing.
      const erroredWorkspaceIds = new Set<string>();
      const clearErrorCandidates = new Set<string>();
      await Promise.all(
        Array.from(byHost.entries(), async ([host, bucket]) => {
          if (this.ctx.isDisposed()) return;
          const allowedAt = this.hostNextAllowedAtMs.get(host) ?? 0;
          if (allowedAt > nowMs + 1_000) {
            return;
          }

          for (const baselineEntry of bucket.pendingBaselines) {
            this.baselineInFlight.add(baselineEntry.workspaceId);
            claimedBaselineIds.push(baselineEntry.workspaceId);
          }

          const probeResult = await probeTargetsBatch(
            host,
            Array.from(bucket.probeItems.values()),
            this.ctx.authStore,
            this.ctx.getSettings(),
          );
          this.applyRateLimit(host, probeResult);

          if (probeResult.error && probeResult.snapshots.size === 0) {
            hadTransportError = true;
            logError(`GitHub probe failed for ${host}`, probeResult.error);
            return;
          }

          const snoozeHandledManualPrIds = new Set<string>();
          const activeSnoozeTargetKeysByWs = new Map<string, Set<string>>();
          const stage2SnoozeTasks: Array<{
            readonly workspaceId: string;
            readonly targetKey: string;
            readonly target: GitHubTarget;
            readonly isMultiTarget: boolean;
            readonly detailOptions: TargetDetailFetchOptions;
            readonly previousMemory: ProbeMemoryState | undefined;
          }> = [];
          const stage2BaselineEntries: Array<{
            readonly entry: PendingBaselineEntry;
            readonly options: TargetDetailFetchOptions;
          }> = [];
          const stage2BabysitTasks: Stage2BabysitTask[] = [];

          const stage1OnlyBaselines: PendingBaselineEntry[] = [];
          for (const baselineEntry of bucket.pendingBaselines) {
            const targetKey = gitHubTargetKey(baselineEntry.target);
            const probe = probeResult.snapshots.get(targetKey);
            if (!probe || canBuildBaselineFromProbe(probe, baselineEntry.snooze.snoozedAt)) {
              stage1OnlyBaselines.push(baselineEntry);
            } else {
              this.probeMemory.set(
                probeMemoryKey(baselineEntry.workspaceId, baselineEntry.target),
                toProbeMemoryState(probe),
              );
              stage2BaselineEntries.push({
                entry: baselineEntry,
                options: {
                  includeChecks:
                    baselineEntry.github.triggers.checks || baselineEntry.matchesManualPr,
                  includeComments: baselineEntry.github.triggers.comments,
                  includeReviews:
                    baselineEntry.target.kind === "pr" &&
                    baselineEntry.github.triggers.reviews,
                  includeReviewThreads:
                    baselineEntry.target.kind === "pr" &&
                    baselineEntry.github.triggers.comments,
                  includeCommits: false,
                },
              });
            }
          }
          if (stage1OnlyBaselines.length > 0) {
            await this.finalizeBaselineBatchFromProbe(host, stage1OnlyBaselines, probeResult);
          }

          for (const entry of bucket.snoozes) {
            if (this.ctx.isDisposed()) return;
            const workspaceId = entry.workspace.id;
            if (resolvedWorkspaceIds.has(workspaceId)) continue;
            const target = entry.watch.target;
            const targetKey = gitHubTargetKey(target);
            let wsKeys = activeSnoozeTargetKeysByWs.get(workspaceId);
            if (!wsKeys) {
              wsKeys = new Set();
              activeSnoozeTargetKeysByWs.set(workspaceId, wsKeys);
            }
            wsKeys.add(targetKey);
            const probe = probeResult.snapshots.get(targetKey);
            if (!probe) {
              if (probeResult.missingKeys.has(targetKey)) {
                erroredWorkspaceIds.add(workspaceId);
                const latestSnooze =
                  readWorkspaceSnooze(this.ctx.workspaces.get(workspaceId)?.metadata) ??
                  entry.snooze;
                const lastError = `${target.kind === "pr" ? "PR" : "Issue"} #${target.number} not found`;
                if (
                  latestSnooze.github &&
                  (latestSnooze.github.status !== "error" ||
                    latestSnooze.github.lastError !== lastError)
                ) {
                  await this.ctx.safeSetMetadata(workspaceId, {
                    [SNOOZE_META_KEY]: {
                      ...latestSnooze,
                      github: { ...latestSnooze.github, status: "error", lastError },
                    } satisfies WorkspaceSnooze,
                  });
                }
              }
              continue;
            }

            const memKey = probeMemoryKey(workspaceId, target);
            const previous = this.probeMemory.get(memKey);
            const deltaPlan = analyzeProbeDelta(
              probe,
              previous,
              entry.watch.baseline!,
              entry.github.triggers,
            );
            this.probeMemory.set(memKey, toProbeMemoryState(probe));

            const latestWorkspace = this.ctx.workspaces.get(workspaceId) ?? entry.workspace;
            const latestState = readSidebarState(latestWorkspace.metadata);
            const matchesManualPr =
              latestState.githubTarget?.kind === "pr" &&
              gitHubTargetKey(latestState.githubTarget) === targetKey;
            const singleGithub = createSingleTargetSnoozeView(entry.github, entry.watch);

            const buildManualPrPatchIfNeeded = (nowIso: string) => {
              if (!matchesManualPr || !latestState.githubTarget) return undefined;
              const nextSummary = buildManualPrSummary(latestState.githubTarget, probe, nowIso);
              const currentMirrored = readWorkspacePr(latestWorkspace.metadata);
              return !prSummariesEqual(currentMirrored, nextSummary)
                ? { [PR_META_KEY]: nextSummary }
                : undefined;
            };

            const clearTransientErrorIfNeeded = async () => {
              clearErrorCandidates.add(workspaceId);
            };

            const nowIso = new Date().toISOString();
            const settings = this.ctx.getSettings();
            const stateTransition = evaluateTargetStateTransition({
              github: singleGithub,
              state: latestState,
              currentState: probe.state,
              updatedAt: probe.updatedAt,
              settings,
              nowIso,
              isMultiTarget: entry.isMultiTarget,
              allowAutoSettle: canAutoSettleOnTargetClose(entry.github, target, settings, {
                sameHostProbeSnapshots: probeResult.snapshots,
              }),
            });
            if (stateTransition) {
              if (matchesManualPr) snoozeHandledManualPrIds.add(workspaceId);
              const manualPrPatch = buildManualPrPatchIfNeeded(nowIso);
              resolvedWorkspaceIds.add(workspaceId);
              if (stateTransition.kind === "wake") {
                await this.ctx.wakeWorkspace(
                  workspaceId,
                  latestState,
                  stateTransition.woke,
                  manualPrPatch,
                );
              } else if (stateTransition.kind === "auto_settle") {
                await this.ctx.settleWorkspace(
                  workspaceId,
                  latestState,
                  stateTransition.reason,
                  Boolean(latestWorkspace.pinnedAt),
                  manualPrPatch,
                );
              }
              continue;
            }

            if (deltaPlan.kind === "none") {
              await clearTransientErrorIfNeeded();
              continue;
            }

            if (deltaPlan.kind === "checks_only") {
              const checksOutcome = evaluateProbeChecksTransition({
                github: singleGithub,
                probe,
                nowIso,
                isMultiTarget: entry.isMultiTarget,
              });
              if (checksOutcome.kind === "wake") {
                if (matchesManualPr) snoozeHandledManualPrIds.add(workspaceId);
                resolvedWorkspaceIds.add(workspaceId);
                await this.ctx.wakeWorkspace(
                  workspaceId,
                  latestState,
                  checksOutcome.woke,
                  buildManualPrPatchIfNeeded(nowIso),
                );
              } else {
                await clearTransientErrorIfNeeded();
              }
              continue;
            }

            if (matchesManualPr) snoozeHandledManualPrIds.add(workspaceId);
            stage2SnoozeTasks.push({
              workspaceId,
              targetKey,
              target,
              isMultiTarget: entry.isMultiTarget,
              previousMemory: previous,
              detailOptions: {
                includeChecks: entry.github.triggers.checks || matchesManualPr,
                includeComments: deltaPlan.includeComments,
                includeReviews: deltaPlan.includeReviews,
                includeReviewThreads: deltaPlan.includeReviewThreads,
                includeCommits: deltaPlan.includeCommits,
              },
            });
          }

          for (const entry of bucket.babysits) {
            if (this.ctx.isDisposed()) return;
            const workspaceId = entry.workspace.id;
            if (resolvedWorkspaceIds.has(workspaceId)) continue;
            const targetKey = gitHubTargetKey(entry.target);
            const probe = probeResult.snapshots.get(targetKey);
            if (!probe) continue;

            const nowIso = new Date().toISOString();
            if (!entry.babysitState || probe.state !== "OPEN") {
              await this.applyStage1BabysitOutcome(entry, probe, nowIso, getBabysitActiveAgents);
              continue;
            }

            const memKey = probeMemoryKey(workspaceId, entry.target);
            const previous = this.babysitProbeMemory.get(memKey);
            const detailPlan = planBabysitDetailFetch(probe, previous, entry.babysitState);
            this.babysitProbeMemory.set(memKey, toProbeMemoryState(probe));

            if (detailPlan) {
              stage2BabysitTasks.push({
                workspaceId,
                targetKey,
                target: entry.target,
                babysitState: entry.babysitState,
                probe,
                previousMemory: previous,
                detailOptions: {
                  includeChecks: false,
                  includeComments: detailPlan.includeComments,
                  includeReviews: detailPlan.includeReviews,
                  includeReviewThreads: detailPlan.includeReviewThreads,
                  includeCommits: false,
                  includeBodies: true,
                  includeMergeable: true,
                },
              });
            } else {
              await this.applyStage1BabysitOutcome(entry, probe, nowIso, getBabysitActiveAgents);
            }
          }

          if (
            stage2SnoozeTasks.length > 0 ||
            stage2BaselineEntries.length > 0 ||
            stage2BabysitTasks.length > 0
          ) {
            await this.runStage2BatchForHost(
              host,
              probeResult,
              stage2SnoozeTasks,
              stage2BaselineEntries,
              stage2BabysitTasks,
              getBabysitActiveAgents,
              resolvedWorkspaceIds,
              erroredWorkspaceIds,
            );
          }

          for (const entry of bucket.manualPrs) {
            if (this.ctx.isDisposed()) return;
            const workspaceId = entry.workspace.id;
            if (snoozeHandledManualPrIds.has(workspaceId)) continue;
            const targetKey = gitHubTargetKey(entry.target);
            const probe = probeResult.snapshots.get(targetKey);
            if (!probe) continue;
            const isGitHubSnoozedOnSameTarget =
              activeSnoozeTargetKeysByWs.get(workspaceId)?.has(targetKey) ?? false;
            await this.applyManualPrSnapshot(workspaceId, entry.target, probe, {
              evaluateAutoSettle: !isGitHubSnoozedOnSameTarget,
            });
          }
        }),
      );

      for (const workspaceId of clearErrorCandidates) {
        if (this.ctx.isDisposed()) break;
        if (erroredWorkspaceIds.has(workspaceId) || resolvedWorkspaceIds.has(workspaceId)) continue;
        const latestSnooze = readWorkspaceSnooze(this.ctx.workspaces.get(workspaceId)?.metadata);
        if (latestSnooze?.github?.status !== "error") continue;
        await this.ctx.safeSetMetadata(workspaceId, {
          [SNOOZE_META_KEY]: {
            ...latestSnooze,
            github: { ...latestSnooze.github, status: "watching", lastError: null },
          } satisfies WorkspaceSnooze,
        });
      }

      this.consecutivePollErrors = hadTransportError ? this.consecutivePollErrors + 1 : 0;
    } catch (error) {
      this.consecutivePollErrors += 1;
      logError("Unexpected error in GitHub poll loop", error);
    } finally {
      for (const workspaceId of claimedBaselineIds) {
        this.baselineInFlight.delete(workspaceId);
      }
      this.pollInFlight = false;
      this.schedulePoll();
    }
  }

  private async runStage2BatchForHost(
    host: string,
    probeResult: {
      readonly snapshots: Map<string, TargetProbeSnapshot>;
      readonly missingKeys: Set<string>;
      readonly error: string | null;
    },
    stage2SnoozeTasks: ReadonlyArray<{
      readonly workspaceId: string;
      readonly targetKey: string;
      readonly target: GitHubTarget;
      readonly isMultiTarget: boolean;
      readonly detailOptions: TargetDetailFetchOptions;
      readonly previousMemory?: ProbeMemoryState;
    }>,
    stage2BaselineEntries: ReadonlyArray<{
      readonly entry: PendingBaselineEntry;
      readonly options: TargetDetailFetchOptions;
    }>,
    stage2BabysitTasks: ReadonlyArray<Stage2BabysitTask>,
    getBabysitActiveAgents: () => Promise<PaseoActiveAgentEntries | null>,
    resolvedWorkspaceIds: Set<string>,
    erroredWorkspaceIds?: Set<string>,
  ): Promise<void> {
    const detailItemsByKey = new Map<string, DetailTargetBatchItem>();
    let anyTaskNeedsActor = stage2BabysitTasks.length > 0;
    const emailCwdsNeeded = new Set<string>();

    for (const task of stage2SnoozeTasks) {
      mergeDetailBatchItem(detailItemsByKey, task.targetKey, task.target, task.detailOptions);
      const opts = task.detailOptions;
      if (
        opts.includeComments !== false ||
        opts.includeReviews !== false ||
        opts.includeReviewThreads !== false ||
        opts.includeCommits !== false
      ) {
        anyTaskNeedsActor = true;
      }
      if (task.target.kind === "pr" && opts.includeCommits !== false) {
        const ws = this.ctx.workspaces.get(task.workspaceId);
        const cwd = ws ? (ws.projectRootPath || ws.workspaceDirectory) : null;
        if (cwd) emailCwdsNeeded.add(cwd);
      }
    }
    for (const item of stage2BaselineEntries) {
      mergeDetailBatchItem(
        detailItemsByKey,
        gitHubTargetKey(item.entry.target),
        item.entry.target,
        item.options,
      );
    }
    for (const task of stage2BabysitTasks) {
      mergeDetailBatchItem(detailItemsByKey, task.targetKey, task.target, task.detailOptions);
    }

    const settings = this.ctx.getSettings();
    const cachedSelfLogin = this.ctx.authStore.getCachedSelfLogin(host);
    const includeViewerLogin = anyTaskNeedsActor && cachedSelfLogin === null;

    const [detailBatch, resolvedEmails] = await Promise.all([
      fetchTargetsDetailBatch(
        host,
        Array.from(detailItemsByKey.values()),
        this.ctx.authStore,
        settings,
        { includeViewerLogin },
      ),
      emailCwdsNeeded.size > 0
        ? Promise.all(
            Array.from(
              emailCwdsNeeded,
              async (cwd) => [cwd, await this.ctx.authStore.resolveGitEmail(cwd)] as const,
            ),
          ).then((pairs) => new Map(pairs))
        : Promise.resolve(new Map<string, string | null>()),
    ]);

    this.applyRateLimit(host, detailBatch);

    if (stage2BaselineEntries.length > 0 && !this.ctx.isDisposed()) {
      await this.finalizeBaselineBatchFromProbe(
        host,
        stage2BaselineEntries.map((item) => item.entry),
        probeResult,
        detailBatch.snapshots,
      );
    }

    const effectiveSelfLogin =
      detailBatch.viewerLogin ??
      cachedSelfLogin ??
      (anyTaskNeedsActor && !this.ctx.isDisposed()
        ? await this.ctx.authStore.resolveSelfLogin(host, settings)
        : null);

    // Run babysit BEFORE snooze evaluation so reviews/conflicts handled by babysit
    // advance the snooze watch baseline and keep the workspace snoozed without
    // bouncing between Snoozed and Active.
    const babysitHandledTargets = new Set<string>();
    const babysitRetryTargets = new Set<string>();

    await runBounded(stage2BabysitTasks, STARTUP_CONCURRENCY, async (task) => {
      if (this.ctx.isDisposed()) return;
      const wsTargetKey = `${task.workspaceId}:${task.targetKey}`;
      const detail = detailBatch.snapshots.get(task.targetKey) ?? null;
      if (!detail) {
        const memKey = probeMemoryKey(task.workspaceId, task.target);
        if (task.previousMemory) this.babysitProbeMemory.set(memKey, task.previousMemory);
        else this.babysitProbeMemory.delete(memKey);
        return;
      }

      if (detail.state !== "OPEN") {
        this.babysitProbeMemory.delete(probeMemoryKey(task.workspaceId, task.target));
        await this.ctx.safeSetMetadata(task.workspaceId, { [BABYSIT_META_KEY]: null });
        return;
      }

      const latestWs = this.ctx.workspaces.get(task.workspaceId);
      const latestCursor =
        (latestWs ? readWorkspaceBabysit(latestWs.metadata) : null) ?? task.babysitState;
      const effectiveCursor =
        latestCursor.targetKey === gitHubTargetIdentity(task.target)
          ? latestCursor
          : task.babysitState;

      const evaluation = evaluateBabysitUpdate({
        target: task.target,
        babysitState: effectiveCursor,
        probe: task.probe,
        detail,
        selfLogin: effectiveSelfLogin,
        settings,
      });

      const delivery = await this.deliverBabysitEvaluation(
        task.workspaceId,
        task.target,
        evaluation,
        getBabysitActiveAgents,
        { updatedAt: detail.updatedAt },
      );
      if (delivery === "retry") {
        babysitRetryTargets.add(wsTargetKey);
        const memKey = probeMemoryKey(task.workspaceId, task.target);
        if (task.previousMemory) this.babysitProbeMemory.set(memKey, task.previousMemory);
        else this.babysitProbeMemory.delete(memKey);
      } else if (delivery === "delivered") {
        babysitHandledTargets.add(wsTargetKey);
      }
    });

    await runBounded(stage2SnoozeTasks, STARTUP_CONCURRENCY, async (task) => {
      if (this.ctx.isDisposed() || resolvedWorkspaceIds.has(task.workspaceId)) return;
      const wsTargetKey = `${task.workspaceId}:${task.targetKey}`;
      if (babysitRetryTargets.has(wsTargetKey)) {
        const memKey = probeMemoryKey(task.workspaceId, task.target);
        if (task.previousMemory) this.probeMemory.set(memKey, task.previousMemory);
        else this.probeMemory.delete(memKey);
        return;
      }
      if (babysitHandledTargets.has(wsTargetKey)) {
        return;
      }
      const detail = detailBatch.snapshots.get(task.targetKey) ?? null;
      if (!detail) {
        erroredWorkspaceIds?.add(task.workspaceId);
        // The probe already advanced this target's memory. Roll it back so the
        // next poll sees the same delta and retries, instead of dropping the
        // activity that triggered this fetch.
        const memKey = probeMemoryKey(task.workspaceId, task.target);
        if (task.previousMemory) this.probeMemory.set(memKey, task.previousMemory);
        else this.probeMemory.delete(memKey);
      }
      const errorMessage = detail
        ? null
        : detailBatch.missingKeys.has(task.targetKey)
          ? `${task.target.kind === "pr" ? "PR" : "Issue"} #${task.target.number} not found`
          : (detailBatch.error ?? "Failed to check GitHub");
      const ws = this.ctx.workspaces.get(task.workspaceId);
      const cwd = ws ? (ws.projectRootPath || ws.workspaceDirectory) : null;
      const selfEmail = cwd ? (resolvedEmails.get(cwd) ?? null) : null;
      const resolved = await this.applyStage2SnoozeOutcome(
        task.workspaceId,
        false,
        task.target,
        task.isMultiTarget,
        detail,
        errorMessage,
        effectiveSelfLogin,
        selfEmail,
        { sameHostProbeSnapshots: probeResult.snapshots },
      );
      if (resolved) {
        resolvedWorkspaceIds.add(task.workspaceId);
      }
    });
  }

  private async applyStage2SnoozeOutcome(
    workspaceId: string,
    clearRequest: boolean,
    target: GitHubTarget,
    isMultiTarget: boolean,
    detail: TargetDetailSnapshot | null,
    error: string | null,
    selfLogin: string | null,
    selfEmail: string | null,
    closeContext?: TargetCloseContext,
  ): Promise<boolean> {
    if (this.ctx.isDisposed()) return false;
    const workspace = this.ctx.workspaces.get(workspaceId);
    if (!workspace) return false;
    const snooze = readWorkspaceSnooze(workspace.metadata);
    if (!snooze?.github) return false;

    const targetId = gitHubTargetIdentity(target);
    const watch = getGitHubSnoozeWatches(snooze.github).find(
      (item) => gitHubTargetIdentity(item.target) === targetId,
    );
    if (!watch?.baseline) return false;

    if (!detail) {
      await this.ctx.safeSetMetadata(workspaceId, {
        [SNOOZE_META_KEY]: {
          ...snooze,
          github: {
            ...snooze.github,
            status: "error",
            checkRequestedAt: clearRequest ? null : snooze.github.checkRequestedAt,
            lastError: error ?? "Failed to check GitHub",
          },
        } satisfies WorkspaceSnooze,
      });
      return false;
    }

    const selfEmails = selfEmail ? new Set([selfEmail]) : undefined;
    const nowIso = new Date().toISOString();

    const latestWorkspace = this.ctx.workspaces.get(workspaceId) ?? workspace;
    const latestState = readSidebarState(latestWorkspace.metadata);
    let manualPrPatch: Record<string, unknown> | undefined;
    if (snoozeMatchesManualPr(latestState, target) && latestState.githubTarget) {
      const nextSummary = buildManualPrSummary(latestState.githubTarget, detail, nowIso);
      const currentMirrored = readWorkspacePr(latestWorkspace.metadata);
      if (!prSummariesEqual(currentMirrored, nextSummary)) {
        manualPrPatch = { [PR_META_KEY]: nextSummary };
      }
    }

    const singleGithub = createSingleTargetSnoozeView(snooze.github, watch);
    const settings = this.ctx.getSettings();
    const outcome = evaluateGitHubActivity({
      snooze,
      github: singleGithub,
      state: latestState,
      detail,
      selfLogin,
      selfEmails,
      settings,
      nowIso,
      isMultiTarget,
      allowAutoSettle: canAutoSettleOnTargetClose(snooze.github, target, settings, closeContext),
    });

    if (outcome.kind === "wake") {
      await this.ctx.wakeWorkspace(workspaceId, latestState, outcome.woke, manualPrPatch);
      return true;
    }

    if (outcome.kind === "auto_settle") {
      await this.ctx.settleWorkspace(
        workspaceId,
        latestState,
        outcome.reason,
        Boolean(latestWorkspace.pinnedAt),
        manualPrPatch,
      );
      return true;
    }

    if (clearRequest || snooze.github.status === "error" || manualPrPatch) {
      const patch: Record<string, unknown> = { ...(manualPrPatch ?? {}) };
      if (clearRequest || snooze.github.status === "error") {
        patch[SNOOZE_META_KEY] = {
          ...snooze,
          github: {
            ...snooze.github,
            status: "watching",
            checkRequestedAt: null,
            lastError: null,
          },
        } satisfies WorkspaceSnooze;
      }
      await this.ctx.safeSetMetadata(workspaceId, patch);
    }
    return false;
  }
}
