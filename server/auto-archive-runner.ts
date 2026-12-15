import path from "node:path";
import { parseGitHubRemoteUrl, parseGitHubUrl } from "../shared/github-url";
import {
  readSidebarState,
  readWorkspacePr,
  readWorkspaceSnooze,
  type GitHubTarget,
  type WorkspaceSidebarState,
} from "../shared/metadata";
import type { SidebarHostValues } from "../shared/settings";
import { prMergeCacheKey, setBoundedMapEntry } from "./async-utils";
import {
  computeAutoArchiveActivityAtMs,
  fetchRemoteTrackingBranch,
  hasAnyAutoArchiveRule,
  inspectLocalWorktreeGitState,
  isAutoArchiveEligiblePrecheck,
  isAutoArchiveInactivityEligible,
  isCommitAncestor,
  isPullRequestVerifiedMerged,
  isTerminalBlockingWorktree,
  resolveCommitSha,
  resolvePrimaryRemoteName,
  resolveProjectRootEntries,
  resolveRemoteDefaultBranchName,
  verifyWorktreeDirectorySafety,
  type AutoArchiveReason,
  type AutoArchiveWorkspaceInput,
  type ResolvedProjectRoot,
  type TerminalEntry,
  type VerifiedPrMergeState,
} from "./auto-archive";
import { hasActiveAgentInWorkspace } from "./auto-settle-runner";
import {
  fetchPrMergeInfo,
  fetchPrMergeInfoBatch,
  type PrMergeInfo,
  type PrMergeInfoBatchItem,
} from "./github-client";
import type {
  MonitorRuntimeContext,
  PaseoActiveAgentEntries,
  PaseoWorkspace,
} from "./monitor-types";
import { cancelTimer, logError, scheduleTimer, type TimerHandle } from "./runtime-globals";

const AUTO_ARCHIVE_SWEEP_MS = 60 * 60_000;
const REPO_BRANCH_CACHE_TTL_MS = 10 * 60_000;
const DEFAULT_REF_FETCH_COOLDOWN_MS = 2 * 60_000;
const MAX_REPO_CACHE_ENTRIES = 64;
const MAX_MERGED_PR_CACHE_ENTRIES = 256;
/**
 * How long a branch PR lookup that found no merged PR is reused. Sweeps run
 * hourly (and on every settle), so this skips most repeat lookups. A new
 * commit on the branch changes the cache key, and a merged result is kept
 * for good.
 */
const BRANCH_LOOKUP_TTL_MS = 3 * 60 * 60_000;
const MAX_BRANCH_LOOKUP_CACHE_ENTRIES = 256;

type DirectPrTarget = Pick<GitHubTarget, "host" | "owner" | "repo" | "number">;

function toAutoArchiveWorkspaceInput(workspace: PaseoWorkspace): AutoArchiveWorkspaceInput {
  const scripts = workspace.scripts ?? [];
  return {
    id: workspace.id,
    status: workspace.status,
    projectKind: workspace.projectKind,
    workspaceKind: workspace.workspaceKind,
    workspaceDirectory: workspace.workspaceDirectory ?? null,
    projectRootPath: workspace.projectRootPath ?? null,
    branch: workspace.gitRuntime?.currentBranch ?? null,
    isPaseoOwnedWorktree: workspace.gitRuntime?.isPaseoOwnedWorktree === true,
    hasRunningScripts: scripts.some((s) => s.lifecycle === "running"),
    pinnedAt: workspace.pinnedAt ?? null,
    background: workspace.background,
    archivingAt: workspace.archivingAt,
    createdAt: workspace.createdAt ?? null,
    lastPromptAt: workspace.lastUserMessageAt ?? null,
    statusEnteredAt: workspace.statusEnteredAt ?? null,
  };
}

function isRuleEnabledForReason(reason: AutoArchiveReason, settings: SidebarHostValues): boolean {
  switch (reason) {
    case "inactivity":
      return settings.archiveSettledAfterDays > 0;
    case "unchanged":
      return settings.archiveSettledUnchanged;
    case "pr_merged":
      return settings.archiveSettledOnPrMerged;
  }
}

function extractDirectArchivePrTarget(
  workspace: PaseoWorkspace,
  state: WorkspaceSidebarState,
): DirectPrTarget | null {
  if (state.githubTarget) {
    return state.githubTarget.kind === "pr" ? state.githubTarget : null;
  }
  const runtimeUrl = workspace.githubRuntime?.pullRequest?.url;
  if (runtimeUrl) {
    const parsed = parseGitHubUrl(runtimeUrl);
    if (parsed && parsed.kind === "pr") return parsed;
  }
  return null;
}

/**
 * Owns settled-worktree auto-archiving: periodic & event-driven sweeps,
 * repo default-branch/fetch caching, immutable `MERGED` PR caching, batched
 * PR merge verification, and post-I/O safety re-verification.
 */
export class AutoArchiveRunner {
  private readonly archiveInFlight = new Set<string>();
  private readonly repoDefaultBranchCache = new Map<
    string,
    {
      readonly resolvedAtMs: number;
      readonly info: { readonly remoteName: string; readonly defaultBranch: string } | null;
    }
  >();
  private readonly lastDefaultRefFetchMs = new Map<string, number>();
  private readonly mergedPrInfoCache = new Map<string, PrMergeInfo>();
  private readonly branchLookupCache = new Map<
    string,
    { readonly resolvedAtMs: number; readonly info: PrMergeInfo | null }
  >();

  private autoArchiveTimer: TimerHandle | null = null;
  private autoArchiveSweepPromise: Promise<void> | null = null;
  private autoArchiveSweepPending = false;

  constructor(private readonly ctx: MonitorRuntimeContext) {}

  stop(): void {
    cancelTimer(this.autoArchiveTimer);
    this.autoArchiveTimer = null;
    this.autoArchiveSweepPending = false;
    this.repoDefaultBranchCache.clear();
    this.lastDefaultRefFetchMs.clear();
    this.mergedPrInfoCache.clear();
  }

  scheduleSweep(): void {
    cancelTimer(this.autoArchiveTimer);
    this.autoArchiveTimer = null;
    if (this.ctx.isDisposed() || !hasAnyAutoArchiveRule(this.ctx.getSettings())) return;
    this.autoArchiveTimer = scheduleTimer(() => {
      this.autoArchiveTimer = null;
      void this.triggerSweep().finally(() => this.scheduleSweep());
    }, AUTO_ARCHIVE_SWEEP_MS);
  }

  async triggerSweep(nowMs?: number): Promise<void> {
    if (this.ctx.isDisposed() || !hasAnyAutoArchiveRule(this.ctx.getSettings())) return;
    if (this.autoArchiveSweepPromise) {
      this.autoArchiveSweepPending = true;
      return this.autoArchiveSweepPromise;
    }
    let promise: Promise<void> | null = null;
    promise = (async () => {
      try {
        do {
          this.autoArchiveSweepPending = false;
          await this.runSweep(nowMs ?? Date.now());
        } while (
          !this.ctx.isDisposed() &&
          this.autoArchiveSweepPending &&
          hasAnyAutoArchiveRule(this.ctx.getSettings())
        );
      } finally {
        if (this.autoArchiveSweepPromise === promise) {
          this.autoArchiveSweepPromise = null;
        }
      }
    })();
    this.autoArchiveSweepPromise = promise;
    return promise;
  }

  private getCachedMergedPrInfo(target: DirectPrTarget): PrMergeInfo | null {
    const key = prMergeCacheKey(target);
    const cached = this.mergedPrInfoCache.get(key);
    if (!cached) return null;
    setBoundedMapEntry(this.mergedPrInfoCache, key, cached, MAX_MERGED_PR_CACHE_ENTRIES);
    return cached;
  }

  private setCachedMergedPrInfo(target: DirectPrTarget, info: PrMergeInfo): void {
    if (info.state !== "MERGED") return;
    setBoundedMapEntry(
      this.mergedPrInfoCache,
      prMergeCacheKey(target),
      info,
      MAX_MERGED_PR_CACHE_ENTRIES,
    );
  }

  private async fetchLiveTerminals(): Promise<ReadonlyArray<TerminalEntry> | null> {
    if (typeof this.ctx.paseo.terminals?.list !== "function") return null;
    try {
      const result = await this.ctx.paseo.terminals.list();
      return result.entries.map((entry) => ({
        workspaceId: entry.workspaceId,
        cwd: entry.cwd,
      }));
    } catch (error) {
      logError("Skipped auto-archive terminal check", error);
      return null;
    }
  }

  private collectKnownProjectRoots(): string[] {
    const roots = new Set<string>();
    for (const project of this.ctx.projects.values()) {
      if (project.projectRootPath) roots.add(project.projectRootPath);
    }
    for (const ws of this.ctx.workspaces.values()) {
      if (ws.projectRootPath) roots.add(ws.projectRootPath);
    }
    return Array.from(roots);
  }

  private isWorkspaceDirectoryUnique(workspaceId: string, resolvedWorktreePath: string): boolean {
    let count = 0;
    for (const ws of this.ctx.workspaces.values()) {
      if (ws.background || ws.archivingAt != null || !ws.workspaceDirectory) continue;
      if (path.resolve(ws.workspaceDirectory) === resolvedWorktreePath) {
        if (ws.id !== workspaceId) return false;
        count += 1;
      }
    }
    return count === 1;
  }

  private async getRepoDefaultBranch(
    repositoryCwd: string,
    nowMs: number,
  ): Promise<{ readonly remoteName: string; readonly defaultBranch: string } | null> {
    const cached = this.repoDefaultBranchCache.get(repositoryCwd);
    if (cached && nowMs - cached.resolvedAtMs < REPO_BRANCH_CACHE_TTL_MS) {
      return cached.info;
    }
    const remoteName = await resolvePrimaryRemoteName(repositoryCwd);
    const defaultBranch = remoteName
      ? await resolveRemoteDefaultBranchName(repositoryCwd, remoteName)
      : null;
    const info = remoteName && defaultBranch ? { remoteName, defaultBranch } : null;
    setBoundedMapEntry(
      this.repoDefaultBranchCache,
      repositoryCwd,
      { resolvedAtMs: nowMs, info },
      MAX_REPO_CACHE_ENTRIES,
    );
    return info;
  }

  private async ensureDefaultRefFetched(
    repositoryCwd: string,
    remoteName: string,
    defaultBranch: string,
    nowMs: number,
  ): Promise<boolean> {
    const key = `${repositoryCwd}\0refs/remotes/${remoteName}/${defaultBranch}`;
    const lastFetched = this.lastDefaultRefFetchMs.get(key);
    if (lastFetched !== undefined && nowMs - lastFetched < DEFAULT_REF_FETCH_COOLDOWN_MS) {
      return true;
    }
    const fetched = await fetchRemoteTrackingBranch(repositoryCwd, remoteName, defaultBranch);
    if (!fetched) return false;
    setBoundedMapEntry(this.lastDefaultRefFetchMs, key, nowMs, MAX_REPO_CACHE_ENTRIES);
    return true;
  }

  private async resolvePrMergeState(
    workspace: PaseoWorkspace,
    state: WorkspaceSidebarState,
    worktreePath: string,
    branch: string,
    integrated: boolean,
    headSha: string,
    prefetch?: {
      readonly mergeInfo: ReadonlyMap<string, PrMergeInfo>;
      /** Keys the batch asked for; a miss there means it failed or the PR is gone. */
      readonly attemptedKeys: ReadonlySet<string>;
    },
  ): Promise<VerifiedPrMergeState | null> {
    const settings = this.ctx.getSettings();
    if (state.githubTarget) {
      if (state.githubTarget.kind !== "pr") return null;
      const cached = this.getCachedMergedPrInfo(state.githubTarget);
      if (cached) return cached;
      const key = prMergeCacheKey(state.githubTarget);
      const prefetched = prefetch?.mergeInfo.get(key);
      if (prefetched) {
        this.setCachedMergedPrInfo(state.githubTarget, prefetched);
        return prefetched;
      }
      // Don't retry one request per workspace when the batch just failed.
      if (prefetch?.attemptedKeys.has(key)) return null;
      const fresh = await fetchPrMergeInfo(state.githubTarget, this.ctx.authStore, settings);
      if (fresh) this.setCachedMergedPrInfo(state.githubTarget, fresh);
      return fresh;
    }

    const runtimePr = workspace.githubRuntime?.pullRequest ?? null;
    if (runtimePr && runtimePr.isMerged && integrated && runtimePr.headRefName === branch) {
      return {
        state: "MERGED",
        headRefName: runtimePr.headRefName,
        baseRefName: runtimePr.baseRefName,
        headRefOid: null,
      };
    }

    if (runtimePr?.url) {
      const parsed = parseGitHubUrl(runtimePr.url);
      if (parsed && parsed.kind === "pr") {
        const cached = this.getCachedMergedPrInfo(parsed);
        if (cached) return cached;
        const key = prMergeCacheKey(parsed);
        const prefetched = prefetch?.mergeInfo.get(key);
        if (prefetched) {
          this.setCachedMergedPrInfo(parsed, prefetched);
          return prefetched;
        }
        if (!prefetch?.attemptedKeys.has(key)) {
          const fresh = await fetchPrMergeInfo(parsed, this.ctx.authStore, settings);
          if (fresh) {
            this.setCachedMergedPrInfo(parsed, fresh);
            return fresh;
          }
        }
      }
    }

    const mirroredPr = readWorkspacePr(workspace.metadata);
    const parsedFromPr = mirroredPr?.url ? parseGitHubUrl(mirroredPr.url) : null;
    const parsedFromRemote = workspace.gitRuntime?.remoteUrl
      ? parseGitHubRemoteUrl(workspace.gitRuntime.remoteUrl)
      : null;

    const host = parsedFromPr?.host ?? parsedFromRemote?.host ?? null;
    const baseOwner =
      parsedFromPr?.owner ?? mirroredPr?.repoOwner ?? parsedFromRemote?.owner ?? null;
    const baseRepo = parsedFromPr?.repo ?? mirroredPr?.repoName ?? parsedFromRemote?.repo ?? null;
    if (!host || !baseOwner || !baseRepo) return null;

    // Every sweep (hourly, plus each settle) would otherwise search GitHub for
    // this branch's PRs again. Reuse the answer until the branch gets a new
    // commit; a merged result never changes, anything else expires.
    const lookupKey = `${workspace.id}\0${host.toLowerCase()}/${baseOwner.toLowerCase()}/${baseRepo.toLowerCase()}\0${branch}\0${headSha}`;
    const nowMs = Date.now();
    const cachedLookup = this.branchLookupCache.get(lookupKey);
    if (
      cachedLookup &&
      (cachedLookup.info?.state === "MERGED" ||
        nowMs - cachedLookup.resolvedAtMs < BRANCH_LOOKUP_TTL_MS)
    ) {
      return cachedLookup.info;
    }

    const lookup = await this.ctx.branchResolver.lookupPreferredPr({
      workspaceId: workspace.id,
      cwd: worktreePath,
      branch,
      host,
      baseOwner,
      baseRepo,
      forceRefresh: true,
      // Only merge state matters here; skip CI rollups on every open PR.
      includeChecks: false,
      authStore: this.ctx.authStore,
      settings,
    });
    if (lookup.failed) return null;
    const preferred = lookup.pr;
    const result: PrMergeInfo | null = preferred
      ? {
          state: preferred.state,
          headRefName: preferred.headRefName ?? null,
          baseRefName: preferred.baseRefName ?? null,
          headRefOid: preferred.headRefOid,
        }
      : null;
    setBoundedMapEntry(
      this.branchLookupCache,
      lookupKey,
      { resolvedAtMs: nowMs, info: result },
      MAX_BRANCH_LOOKUP_CACHE_ENTRIES,
    );
    if (preferred && result) {
      this.setCachedMergedPrInfo(
        { host, owner: baseOwner, repo: baseRepo, number: preferred.number },
        result,
      );
    }
    return result;
  }

  private async runSweep(nowMs: number): Promise<void> {
    if (this.ctx.isDisposed() || !hasAnyAutoArchiveRule(this.ctx.getSettings())) return;

    const snapshotWorkspaces = Array.from(this.ctx.workspaces.values());
    const allProjectRoots = this.collectKnownProjectRoots();

    let resolvedProjectRootsPromise: Promise<ReadonlyArray<ResolvedProjectRoot>> | null = null;
    const getResolvedProjectRoots = () => {
      if (!resolvedProjectRootsPromise) {
        resolvedProjectRootsPromise = resolveProjectRootEntries(allProjectRoots);
      }
      return resolvedProjectRootsPromise;
    };

    let activeAgentsPromise: Promise<PaseoActiveAgentEntries | null> | null = null;
    const getActiveAgents = () => {
      if (!activeAgentsPromise) {
        activeAgentsPromise = this.ctx.fetchActiveAgentsForAutoSettle();
      }
      return activeAgentsPromise;
    };

    let liveTerminalsPromise: Promise<ReadonlyArray<TerminalEntry> | null> | null = null;
    const getLiveTerminals = () => {
      if (!liveTerminalsPromise) {
        liveTerminalsPromise = this.fetchLiveTerminals();
      }
      return liveTerminalsPromise;
    };

    type ReadyArchiveCandidate = {
      readonly workspace: PaseoWorkspace;
      readonly reason: AutoArchiveReason;
      readonly activityAtMs: number;
      readonly resolvedWorktreePath: string;
      readonly safetyRealPath: string;
      readonly expectedBranch: string;
      readonly headSha: string;
      readonly resolvedProjectRoots: ReadonlyArray<ResolvedProjectRoot>;
    };

    type PendingPrArchiveCandidate = {
      readonly workspace: PaseoWorkspace;
      readonly state: WorkspaceSidebarState;
      readonly activityAtMs: number;
      readonly resolvedWorktreePath: string;
      readonly safetyRealPath: string;
      readonly expectedBranch: string;
      readonly headSha: string;
      readonly resolvedProjectRoots: ReadonlyArray<ResolvedProjectRoot>;
      readonly repositoryCwd: string;
      readonly remoteName: string;
      readonly defaultBranch: string;
      readonly integrated: boolean | null;
      readonly prOnlyNotRuntimeMerged: boolean;
      readonly directTarget: DirectPrTarget | null;
    };

    const readyToArchive: ReadyArchiveCandidate[] = [];
    const pendingPrChecks: PendingPrArchiveCandidate[] = [];

    // Phase 1: Local prechecks, safety verification, and git inspection.
    for (const workspace of snapshotWorkspaces) {
      const settings = this.ctx.getSettings();
      if (this.ctx.isDisposed() || !hasAnyAutoArchiveRule(settings)) return;
      if (this.archiveInFlight.has(workspace.id)) continue;

      const state = readSidebarState(workspace.metadata);
      const snooze = readWorkspaceSnooze(workspace.metadata);
      const archiveInput = toAutoArchiveWorkspaceInput(workspace);

      if (!isAutoArchiveEligiblePrecheck({ workspace: archiveInput, state, snooze, settings })) {
        continue;
      }

      const activityAtMs = computeAutoArchiveActivityAtMs({
        createdAt: workspace.createdAt,
        lastPromptAt: workspace.lastUserMessageAt,
        statusEnteredAt: workspace.statusEnteredAt,
        settledAt: state.settledAt,
      });
      const inactivityEligible = isAutoArchiveInactivityEligible({
        activityAtMs,
        archiveSettledAfterDays: settings.archiveSettledAfterDays,
        nowMs,
      });

      if (!inactivityEligible) {
        if (!settings.archiveSettledUnchanged && !settings.archiveSettledOnPrMerged) continue;
        if (!settings.archiveSettledUnchanged && settings.archiveSettledOnPrMerged) {
          const hasPrLookupSource =
            state.githubTarget?.kind === "pr" ||
            Boolean(workspace.githubRuntime?.pullRequest) ||
            Boolean(readWorkspacePr(workspace.metadata)) ||
            Boolean(workspace.gitRuntime?.remoteUrl);
          if (!hasPrLookupSource) continue;
        }
      }

      const worktreePath = archiveInput.workspaceDirectory!;
      const expectedBranch = archiveInput.branch!;
      const resolvedWorktreePath = path.resolve(worktreePath);
      if (!this.isWorkspaceDirectoryUnique(workspace.id, resolvedWorktreePath)) continue;

      const [activeAgents, liveTerminals, resolvedProjectRoots] = await Promise.all([
        getActiveAgents(),
        getLiveTerminals(),
        getResolvedProjectRoots(),
      ]);
      if (this.ctx.isDisposed() || activeAgents === null || liveTerminals === null) return;
      if (hasActiveAgentInWorkspace(activeAgents, workspace)) continue;
      if (isTerminalBlockingWorktree(liveTerminals, workspace.id, resolvedWorktreePath)) continue;

      const safety = await verifyWorktreeDirectorySafety(resolvedWorktreePath, resolvedProjectRoots);
      if (!safety.ok) continue;

      const initialGit = await inspectLocalWorktreeGitState(safety.realPath);
      if (
        !initialGit ||
        !initialGit.isRepo ||
        initialGit.branch !== expectedBranch ||
        initialGit.hasWorkingTreeChanges ||
        !initialGit.headSha ||
        initialGit.hasDisallowedIgnoredFiles
      ) {
        continue;
      }

      if (inactivityEligible) {
        readyToArchive.push({
          workspace,
          reason: "inactivity",
          activityAtMs,
          resolvedWorktreePath,
          safetyRealPath: safety.realPath,
          expectedBranch,
          headSha: initialGit.headSha,
          resolvedProjectRoots,
        });
        continue;
      }

      if (settings.archiveSettledUnchanged || settings.archiveSettledOnPrMerged) {
        const repositoryCwd = path.resolve(workspace.projectRootPath ?? safety.realPath);
        const repoInfo = await this.getRepoDefaultBranch(repositoryCwd, nowMs);
        if (!repoInfo) continue;
        const { remoteName, defaultBranch } = repoInfo;
        const defaultRef = `refs/remotes/${remoteName}/${defaultBranch}`;

        const prOnlyNotRuntimeMerged =
          !settings.archiveSettledUnchanged &&
          settings.archiveSettledOnPrMerged &&
          workspace.githubRuntime?.pullRequest?.isMerged !== true;

        if (prOnlyNotRuntimeMerged) {
          pendingPrChecks.push({
            workspace,
            state,
            activityAtMs,
            resolvedWorktreePath,
            safetyRealPath: safety.realPath,
            expectedBranch,
            headSha: initialGit.headSha,
            resolvedProjectRoots,
            repositoryCwd,
            remoteName,
            defaultBranch,
            integrated: null,
            prOnlyNotRuntimeMerged: true,
            directTarget: extractDirectArchivePrTarget(workspace, state),
          });
        } else {
          const fetched = await this.ensureDefaultRefFetched(
            repositoryCwd,
            remoteName,
            defaultBranch,
            nowMs,
          );
          if (!fetched) continue;
          const baseSha = await resolveCommitSha(safety.realPath, defaultRef);
          if (!baseSha) continue;
          const integrated = await isCommitAncestor(safety.realPath, initialGit.headSha, baseSha);

          if (integrated && settings.archiveSettledUnchanged) {
            readyToArchive.push({
              workspace,
              reason: "unchanged",
              activityAtMs,
              resolvedWorktreePath,
              safetyRealPath: safety.realPath,
              expectedBranch,
              headSha: initialGit.headSha,
              resolvedProjectRoots,
            });
          } else if (settings.archiveSettledOnPrMerged) {
            pendingPrChecks.push({
              workspace,
              state,
              activityAtMs,
              resolvedWorktreePath,
              safetyRealPath: safety.realPath,
              expectedBranch,
              headSha: initialGit.headSha,
              resolvedProjectRoots,
              repositoryCwd,
              remoteName,
              defaultBranch,
              integrated,
              prOnlyNotRuntimeMerged: false,
              directTarget: extractDirectArchivePrTarget(workspace, state),
            });
          }
        }
      }
    }

    // Phase 2: Batch all uncached direct PR merge-info lookups into one repo-grouped call per host.
    if (pendingPrChecks.length > 0 && !this.ctx.isDisposed()) {
      const batchByHost = new Map<string, Map<string, PrMergeInfoBatchItem>>();
      for (const candidate of pendingPrChecks) {
        const directTarget = candidate.directTarget;
        if (!directTarget) continue;
        if (this.getCachedMergedPrInfo(directTarget)) continue;
        const runtimePr = candidate.workspace.githubRuntime?.pullRequest ?? null;
        if (
          !candidate.state.githubTarget &&
          runtimePr &&
          runtimePr.isMerged &&
          candidate.integrated === true &&
          runtimePr.headRefName === candidate.expectedBranch
        ) {
          continue;
        }
        const host = directTarget.host.toLowerCase();
        const key = prMergeCacheKey(directTarget);
        let hostMap = batchByHost.get(host);
        if (!hostMap) {
          hostMap = new Map();
          batchByHost.set(host, hostMap);
        }
        if (!hostMap.has(key)) {
          hostMap.set(key, { key, target: directTarget });
        }
      }

      const prefetchedMergeInfo = new Map<string, PrMergeInfo>();
      const attemptedKeys = new Set<string>();
      if (batchByHost.size > 0) {
        await Promise.all(
          Array.from(batchByHost.entries(), async ([host, itemsMap]) => {
            if (this.ctx.isDisposed()) return;
            for (const key of itemsMap.keys()) attemptedKeys.add(key);
            const batchResult = await fetchPrMergeInfoBatch(
              host,
              Array.from(itemsMap.values()),
              this.ctx.authStore,
              this.ctx.getSettings(),
            );
            this.ctx.applyRateLimit(host, batchResult);
            for (const [key, info] of batchResult.snapshots) {
              prefetchedMergeInfo.set(key, info);
              const item = itemsMap.get(key);
              if (item) this.setCachedMergedPrInfo(item.target, info);
            }
          }),
        );
      }

      for (const candidate of pendingPrChecks) {
        if (this.ctx.isDisposed()) return;
        let verified = false;
        if (candidate.prOnlyNotRuntimeMerged) {
          const prMergeState = await this.resolvePrMergeState(
            candidate.workspace,
            candidate.state,
            candidate.safetyRealPath,
            candidate.expectedBranch,
            false,
            candidate.headSha,
            { mergeInfo: prefetchedMergeInfo, attemptedKeys },
          );
          if (prMergeState?.state === "MERGED") {
            if (
              isPullRequestVerifiedMerged(prMergeState, {
                branch: candidate.expectedBranch,
                defaultBranch: candidate.defaultBranch,
                headSha: candidate.headSha,
                integrated: false,
              })
            ) {
              verified = true;
            } else {
              const fetched = await this.ensureDefaultRefFetched(
                candidate.repositoryCwd,
                candidate.remoteName,
                candidate.defaultBranch,
                nowMs,
              );
              if (fetched) {
                const defaultRef = `refs/remotes/${candidate.remoteName}/${candidate.defaultBranch}`;
                const baseSha = await resolveCommitSha(candidate.safetyRealPath, defaultRef);
                const integrated = baseSha
                  ? await isCommitAncestor(candidate.safetyRealPath, candidate.headSha, baseSha)
                  : false;
                if (
                  integrated &&
                  isPullRequestVerifiedMerged(prMergeState, {
                    branch: candidate.expectedBranch,
                    defaultBranch: candidate.defaultBranch,
                    headSha: candidate.headSha,
                    integrated: true,
                  })
                ) {
                  verified = true;
                }
              }
            }
          }
        } else {
          const integrated = candidate.integrated === true;
          const prMergeState = await this.resolvePrMergeState(
            candidate.workspace,
            candidate.state,
            candidate.safetyRealPath,
            candidate.expectedBranch,
            integrated,
            candidate.headSha,
            { mergeInfo: prefetchedMergeInfo, attemptedKeys },
          );
          if (
            isPullRequestVerifiedMerged(prMergeState, {
              branch: candidate.expectedBranch,
              defaultBranch: candidate.defaultBranch,
              headSha: candidate.headSha,
              integrated,
            })
          ) {
            verified = true;
          }
        }

        if (verified) {
          readyToArchive.push({
            workspace: candidate.workspace,
            reason: "pr_merged",
            activityAtMs: candidate.activityAtMs,
            resolvedWorktreePath: candidate.resolvedWorktreePath,
            safetyRealPath: candidate.safetyRealPath,
            expectedBranch: candidate.expectedBranch,
            headSha: candidate.headSha,
            resolvedProjectRoots: candidate.resolvedProjectRoots,
          });
        }
      }
    }

    // Phase 3: Re-verify all invariants after network/git I/O before archiving.
    for (const candidate of readyToArchive) {
      const {
        workspace,
        reason,
        activityAtMs,
        resolvedWorktreePath,
        safetyRealPath,
        expectedBranch,
        headSha,
        resolvedProjectRoots,
      } = candidate;

      if (this.ctx.isDisposed() || this.archiveInFlight.has(workspace.id)) continue;
      const latestWorkspace = this.ctx.workspaces.get(workspace.id);
      if (!latestWorkspace) continue;
      const latestSettings = this.ctx.getSettings();
      if (!isRuleEnabledForReason(reason, latestSettings)) continue;
      if (
        reason === "inactivity" &&
        !isAutoArchiveInactivityEligible({
          activityAtMs,
          archiveSettledAfterDays: latestSettings.archiveSettledAfterDays,
          nowMs,
        })
      ) {
        continue;
      }

      const latestState = readSidebarState(latestWorkspace.metadata);
      const latestSnooze = readWorkspaceSnooze(latestWorkspace.metadata);
      const latestInput = toAutoArchiveWorkspaceInput(latestWorkspace);
      if (
        !isAutoArchiveEligiblePrecheck({
          workspace: latestInput,
          state: latestState,
          snooze: latestSnooze,
          settings: latestSettings,
        })
      ) {
        continue;
      }
      if (
        !latestInput.workspaceDirectory ||
        path.resolve(latestInput.workspaceDirectory) !== resolvedWorktreePath ||
        latestInput.branch !== expectedBranch
      ) {
        continue;
      }
      if (
        computeAutoArchiveActivityAtMs({
          createdAt: latestWorkspace.createdAt,
          lastPromptAt: latestWorkspace.lastUserMessageAt,
          statusEnteredAt: latestWorkspace.statusEnteredAt,
          settledAt: latestState.settledAt,
        }) !== activityAtMs
      ) {
        continue;
      }
      if (!this.isWorkspaceDirectoryUnique(workspace.id, resolvedWorktreePath)) continue;

      const latestProjectRoots = this.collectKnownProjectRoots();
      const rootsUnchanged =
        latestProjectRoots.length === allProjectRoots.length &&
        latestProjectRoots.every((root, idx) => root === allProjectRoots[idx]);
      const latestResolvedRoots = rootsUnchanged
        ? resolvedProjectRoots
        : await resolveProjectRootEntries(latestProjectRoots);
      const [latestSafety, latestAgents, latestTerminals, finalGit] = await Promise.all([
        verifyWorktreeDirectorySafety(resolvedWorktreePath, latestResolvedRoots),
        this.ctx.fetchActiveAgentsForAutoSettle(),
        this.fetchLiveTerminals(),
        inspectLocalWorktreeGitState(safetyRealPath),
      ]);
      if (
        this.ctx.isDisposed() ||
        !latestSafety.ok ||
        latestSafety.realPath !== safetyRealPath ||
        latestAgents === null ||
        latestTerminals === null ||
        hasActiveAgentInWorkspace(latestAgents, latestWorkspace) ||
        isTerminalBlockingWorktree(latestTerminals, workspace.id, resolvedWorktreePath) ||
        !finalGit ||
        !finalGit.isRepo ||
        finalGit.branch !== expectedBranch ||
        finalGit.hasWorkingTreeChanges ||
        finalGit.headSha !== headSha ||
        finalGit.hasDisallowedIgnoredFiles
      ) {
        continue;
      }

      this.archiveInFlight.add(workspace.id);
      try {
        const res = await this.ctx.paseo.workspaces.ref(workspace.id).archive();
        if (res?.error) {
          logError(`Auto-archive failed for workspace ${workspace.id} (${reason})`, res.error);
        }
      } catch (error) {
        logError(`Auto-archive threw for workspace ${workspace.id} (${reason})`, error);
      } finally {
        this.archiveInFlight.delete(workspace.id);
      }
    }
  }
}
