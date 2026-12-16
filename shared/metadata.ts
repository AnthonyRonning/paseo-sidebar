import { z } from "zod";
import { parseGitHubUrl } from "./github-url";
import { isSafeHttpsUrl } from "./safe-content";

export const STATE_META_KEY = "paseo-sidebar.state";
export const SNOOZE_META_KEY = "paseo-sidebar.snooze";
export const PR_META_KEY = "paseo-sidebar.pr";
export const BABYSIT_META_KEY = "paseo-sidebar.babysit";
/** Legacy icon cache key from pre-0.21 versions; cleared automatically on startup. */
export const ICON_META_KEY = "paseo-sidebar.icon";

export interface GitHubTarget {
  kind: "pr" | "issue";
  host: string;
  owner: string;
  repo: string;
  number: number;
  url: string;
}

export const GitHubTriggersSchema = z.object({
  comments: z.boolean().default(true),
  reviews: z.boolean().default(true),
  commits: z.boolean().default(true),
  checks: z.boolean().default(false),
  prState: z.boolean().default(false),
});
export type GitHubTriggers = z.infer<typeof GitHubTriggersSchema>;

export const DEFAULT_GITHUB_TRIGGERS: GitHubTriggers = {
  comments: true,
  reviews: true,
  commits: true,
  checks: false,
  prState: false,
};

export type ChecksState = "passed" | "failed" | "running";

export interface GitHubBaseline {
  capturedAt: string;
  prState: string;
  updatedAt: string | null;
  headSha: string | null;
  lastCommentAt: string;
  lastReviewAt: string;
  checksState: ChecksState | null;
}

export type WokeReason =
  | "github_comment"
  | "github_review"
  | "github_commit"
  | "github_checks"
  | "github_pr_state"
  | "timer"
  | "fallback_timer"
  | "agent_attention";

export interface WokeInfo {
  at: string;
  reason: WokeReason;
  summary: string;
  actor: string | null;
  url: string | null;
}

export type SettledReason = "manual" | "pr_merged" | "pr_closed" | "inactivity";

export interface WorkspaceSidebarState {
  settled: boolean;
  settledAt: string | null;
  settledReason: SettledReason | null;
  unsettledAt: string | null;
  action: boolean;
  actionAt: string | null;
  actionOrderKey: string | null;
  hidden: boolean;
  hiddenAt: string | null;
  autoSettleDisabled: boolean;
  /** Per-workspace PR babysit override: null inherits host default, true forces on, false forces off. */
  babysit?: boolean | null;
  pinOrderKey: string | null;
  activeOrderKey: string | null;
  woke: WokeInfo | null;
  githubTarget: GitHubTarget | null;
  githubTargets?: GitHubTarget[] | null;
  regenerateTitleRequestedAt: string | null;
  regenerateTitleError: string | null;
}

export const DEFAULT_SIDEBAR_STATE: WorkspaceSidebarState = {
  settled: false,
  settledAt: null,
  settledReason: null,
  unsettledAt: null,
  action: false,
  actionAt: null,
  actionOrderKey: null,
  hidden: false,
  hiddenAt: null,
  autoSettleDisabled: false,
  babysit: null,
  pinOrderKey: null,
  activeOrderKey: null,
  woke: null,
  githubTarget: null,
  githubTargets: null,
  regenerateTitleRequestedAt: null,
  regenerateTitleError: null,
};

export interface GitHubWatchedTarget {
  target: GitHubTarget;
  baseline: GitHubBaseline | null;
}

export interface GitHubSnooze {
  target: GitHubTarget;
  triggers: GitHubTriggers;
  baseline: GitHubBaseline | null;
  /** Optional full watch list when snoozing on multiple PRs/issues (includes primary target at index 0). */
  targets?: GitHubWatchedTarget[] | null;
  status: "pending_baseline" | "watching" | "error";
  checkRequestedAt: string | null;
  lastError: string | null;
}

export interface WorkspaceSnooze {
  mode: "time" | "github" | "github+time";
  snoozedAt: string;
  snoozedUntil: string | null;
  github: GitHubSnooze | null;
  /** Timestamp of the most recent babysit-delivered prompt while snoozed (prevents auto-unsnooze). */
  lastBabysitPromptAt?: string | null;
}

export interface WorkspacePrSummary {
  number: number;
  url: string;
  state: string;
  isDraft: boolean;
  isMerged: boolean;
  checksState: ChecksState | null;
  reviewDecision: "approved" | "changes_requested" | "pending" | null;
  repoOwner: string | null;
  repoName: string | null;
  isManualOverride: boolean;
  stateChangedAt?: string | null;
}

export interface WorkspaceBabysitState {
  targetKey: string;
  lastReviewAt: string;
  lastCommentAt: string;
  deliveredIds: string[];
  lastRebaseNotifiedHeadSha: string | null;
}

const VALID_WOKE_REASONS = new Set<WokeReason>([
  "github_comment",
  "github_review",
  "github_commit",
  "github_checks",
  "github_pr_state",
  "timer",
  "fallback_timer",
  "agent_attention",
]);
const VALID_SETTLED_REASONS = new Set<SettledReason>([
  "manual",
  "pr_merged",
  "pr_closed",
  "inactivity",
]);
const VALID_CHECKS_STATES = new Set<ChecksState>(["passed", "failed", "running"]);
const VALID_REVIEW_DECISIONS = new Set<"approved" | "changes_requested" | "pending">([
  "approved",
  "changes_requested",
  "pending",
]);
const VALID_SNOOZE_MODES = new Set<WorkspaceSnooze["mode"]>(["time", "github", "github+time"]);
const VALID_GITHUB_STATUSES = new Set<GitHubSnooze["status"]>([
  "pending_baseline",
  "watching",
  "error",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nullableString(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === "string" ? value : undefined;
}

function parseGitHubTargetFast(raw: unknown): GitHubTarget | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const kind = obj.kind;
  if (kind !== "pr" && kind !== "issue") return null;
  const host = obj.host === undefined ? "github.com" : obj.host;
  if (
    typeof host !== "string" ||
    typeof obj.owner !== "string" ||
    typeof obj.repo !== "string" ||
    typeof obj.url !== "string" ||
    !isSafeHttpsUrl(obj.url) ||
    typeof obj.number !== "number" ||
    !Number.isInteger(obj.number) ||
    obj.number <= 0
  ) {
    return null;
  }
  return { kind, host, owner: obj.owner, repo: obj.repo, number: obj.number, url: obj.url };
}

function parseGitHubTriggersFast(raw: unknown): GitHubTriggers | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const comments = obj.comments === undefined ? true : obj.comments;
  const reviews = obj.reviews === undefined ? true : obj.reviews;
  const commits = obj.commits === undefined ? true : obj.commits;
  const checks = obj.checks === undefined ? false : obj.checks;
  const prState = obj.prState === undefined ? false : obj.prState;
  if (
    typeof comments !== "boolean" ||
    typeof reviews !== "boolean" ||
    typeof commits !== "boolean" ||
    typeof checks !== "boolean" ||
    typeof prState !== "boolean"
  ) {
    return null;
  }
  return { comments, reviews, commits, checks, prState };
}

function parseGitHubBaselineFast(raw: unknown): GitHubBaseline | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const updatedAt = nullableString(obj.updatedAt);
  const headSha = nullableString(obj.headSha);
  const checksState = obj.checksState === undefined ? null : obj.checksState;
  if (
    typeof obj.capturedAt !== "string" ||
    typeof obj.prState !== "string" ||
    typeof obj.lastCommentAt !== "string" ||
    typeof obj.lastReviewAt !== "string" ||
    updatedAt === undefined ||
    headSha === undefined ||
    (checksState !== null && !VALID_CHECKS_STATES.has(checksState as ChecksState))
  ) {
    return null;
  }
  return {
    capturedAt: obj.capturedAt,
    prState: obj.prState,
    updatedAt,
    headSha,
    lastCommentAt: obj.lastCommentAt,
    lastReviewAt: obj.lastReviewAt,
    checksState: checksState as ChecksState | null,
  };
}

function parseWokeInfoFast(raw: unknown): WokeInfo | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const actor = nullableString(obj.actor);
  const url = nullableString(obj.url);
  if (
    typeof obj.at !== "string" ||
    typeof obj.summary !== "string" ||
    !VALID_WOKE_REASONS.has(obj.reason as WokeReason) ||
    actor === undefined ||
    url === undefined ||
    (url !== null && !isSafeHttpsUrl(url))
  ) {
    return null;
  }
  return {
    at: obj.at,
    reason: obj.reason as WokeReason,
    summary: obj.summary,
    actor,
    url,
  };
}

function parseGitHubTargetListFast(raw: unknown): GitHubTarget[] | null {
  if (!Array.isArray(raw)) return null;
  const targets: GitHubTarget[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const parsed = parseGitHubTargetFast(item);
    if (!parsed) return null;
    const key = gitHubTargetIdentity(parsed);
    if (!seen.has(key)) {
      seen.add(key);
      targets.push(parsed);
    }
  }
  return targets;
}

function parseGitHubWatchedTargetListFast(raw: unknown): GitHubWatchedTarget[] | null {
  if (!Array.isArray(raw)) return null;
  const watches: GitHubWatchedTarget[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const obj = asRecord(item);
    if (!obj) return null;
    const target = parseGitHubTargetFast(obj.target);
    if (!target) return null;
    const baseline =
      obj.baseline === undefined || obj.baseline === null
        ? null
        : parseGitHubBaselineFast(obj.baseline);
    if (obj.baseline !== undefined && obj.baseline !== null && baseline === null) {
      return null;
    }
    const key = gitHubTargetIdentity(target);
    if (!seen.has(key)) {
      seen.add(key);
      watches.push({ target, baseline });
    }
  }
  return watches.length > 0 ? watches : null;
}

export function gitHubTargetIdentity(target: GitHubTarget): string {
  return `${target.kind}:${target.host.toLowerCase()}:${target.owner.toLowerCase()}/${target.repo.toLowerCase()}#${target.number}`;
}

export function dedupeGitHubTargets(targets: ReadonlyArray<GitHubTarget>): GitHubTarget[] {
  const result: GitHubTarget[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const key = gitHubTargetIdentity(target);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(target);
    }
  }
  return result;
}

export function getGitHubSnoozeWatches(github: GitHubSnooze): readonly GitHubWatchedTarget[] {
  if (github.targets && github.targets.length > 0) {
    return github.targets;
  }
  return [{ target: github.target, baseline: github.baseline }];
}

export function hasPendingGitHubBaselines(github: GitHubSnooze): boolean {
  return getGitHubSnoozeWatches(github).some((watch) => watch.baseline === null);
}

export function createSingleTargetSnoozeView(
  github: GitHubSnooze,
  watch: GitHubWatchedTarget,
): GitHubSnooze {
  return {
    ...github,
    target: watch.target,
    baseline: watch.baseline,
    targets: null,
  };
}

export function withUpdatedGitHubWatchBaselines(
  github: GitHubSnooze,
  updatesByIdentity: ReadonlyMap<string, GitHubBaseline>,
  options?: {
    readonly status?: GitHubSnooze["status"];
    readonly lastError?: string | null;
  },
): GitHubSnooze {
  const currentWatches = getGitHubSnoozeWatches(github);
  const nextWatches: GitHubWatchedTarget[] = currentWatches.map((watch) => {
    const updated = updatesByIdentity.get(gitHubTargetIdentity(watch.target));
    return updated ? { target: watch.target, baseline: updated } : watch;
  });
  const primary = nextWatches[0]!;
  const allReady = nextWatches.every((watch) => watch.baseline !== null);
  const nextStatus =
    options?.status ?? (allReady ? "watching" : github.status === "error" ? "error" : "pending_baseline");
  const nextLastError = options?.lastError !== undefined ? options.lastError : allReady ? null : github.lastError;
  return {
    ...github,
    target: primary.target,
    baseline: primary.baseline,
    ...(nextWatches.length > 1 ? { targets: nextWatches } : {}),
    status: nextStatus,
    lastError: nextLastError,
  };
}

/**
 * Storage form of a snooze. A multi-target snooze keeps every baseline in
 * `targets`, so the top-level `baseline` (a copy of `targets[0]`'s) is
 * dropped to keep it out of every workspace broadcast. `parseWorkspaceSnoozeValue`
 * restores it. `target` stays for readers that predate `targets`.
 */
export function compactWorkspaceSnooze(snooze: WorkspaceSnooze): WorkspaceSnooze {
  const github = snooze.github;
  if (!github?.targets || github.targets.length < 2 || github.baseline === null) return snooze;
  const primary = github.targets[0]!;
  if (gitHubTargetIdentity(primary.target) !== gitHubTargetIdentity(github.target)) return snooze;
  return { ...snooze, github: { ...github, baseline: null } };
}

/** Applies storage compaction to a metadata patch before it is written. */
export function compactMetadataPatch<T extends Record<string, unknown>>(patch: T): T {
  const raw = asRecord(patch[SNOOZE_META_KEY]);
  const rawGithub = raw ? asRecord(raw.github) : null;
  if (!raw || !rawGithub || rawGithub.baseline === null || rawGithub.baseline === undefined) {
    return patch;
  }
  const snooze = parseWorkspaceSnoozeValue(raw);
  if (!snooze || compactWorkspaceSnooze(snooze) === snooze) return patch;
  // Edit the raw value rather than the parsed one so unknown fields survive.
  return { ...patch, [SNOOZE_META_KEY]: { ...raw, github: { ...rawGithub, baseline: null } } };
}

const stateParseCache = new WeakMap<object, WorkspaceSidebarState>();
const snoozeParseCache = new WeakMap<object, WorkspaceSnooze | null>();
const prParseCache = new WeakMap<object, WorkspacePrSummary | null>();
const babysitParseCache = new WeakMap<object, WorkspaceBabysitState | null>();

export function resolveEffectiveBabysit(
  state: Pick<WorkspaceSidebarState, "babysit">,
  babysitByDefault: boolean,
): boolean {
  if (state.babysit !== null && state.babysit !== undefined) {
    return state.babysit;
  }
  return babysitByDefault;
}

export function nextBabysitOverride(
  currentOverride: boolean | null | undefined,
  babysitByDefault: boolean,
): boolean | null {
  const currentlyEnabled =
    currentOverride !== null && currentOverride !== undefined ? currentOverride : babysitByDefault;
  const nextEnabled = !currentlyEnabled;
  return nextEnabled === babysitByDefault ? null : nextEnabled;
}

export function parseSidebarStateValue(raw: unknown): WorkspaceSidebarState {
  const obj = asRecord(raw);
  if (!obj) return DEFAULT_SIDEBAR_STATE;
  const cached = stateParseCache.get(obj);
  if (cached !== undefined) return cached;

  const settled = obj.settled === undefined ? false : obj.settled;
  const action = obj.action === undefined ? false : obj.action;
  const hidden = obj.hidden === undefined ? false : obj.hidden;
  const autoSettleDisabled = obj.autoSettleDisabled === undefined ? false : obj.autoSettleDisabled;
  const babysit = obj.babysit === undefined ? null : obj.babysit;
  const settledAt = nullableString(obj.settledAt);
  const unsettledAt = nullableString(obj.unsettledAt);
  const actionAt = nullableString(obj.actionAt);
  const actionOrderKey = nullableString(obj.actionOrderKey);
  const hiddenAt = nullableString(obj.hiddenAt);
  const pinOrderKey = nullableString(obj.pinOrderKey);
  const activeOrderKey = nullableString(obj.activeOrderKey);
  const regenerateTitleRequestedAt = nullableString(obj.regenerateTitleRequestedAt);
  const regenerateTitleError = nullableString(obj.regenerateTitleError);
  const settledReason = obj.settledReason === undefined ? null : obj.settledReason;

  let result: WorkspaceSidebarState = DEFAULT_SIDEBAR_STATE;
  if (
    typeof settled === "boolean" &&
    typeof action === "boolean" &&
    typeof hidden === "boolean" &&
    typeof autoSettleDisabled === "boolean" &&
    (babysit === null || typeof babysit === "boolean") &&
    settledAt !== undefined &&
    unsettledAt !== undefined &&
    actionAt !== undefined &&
    actionOrderKey !== undefined &&
    hiddenAt !== undefined &&
    pinOrderKey !== undefined &&
    activeOrderKey !== undefined &&
    regenerateTitleRequestedAt !== undefined &&
    regenerateTitleError !== undefined &&
    (settledReason === null || VALID_SETTLED_REASONS.has(settledReason as SettledReason))
  ) {
    const woke = obj.woke === undefined || obj.woke === null ? null : parseWokeInfoFast(obj.woke);
    const githubTarget =
      obj.githubTarget === undefined || obj.githubTarget === null
        ? null
        : parseGitHubTargetFast(obj.githubTarget);
    const githubTargets =
      obj.githubTargets === undefined || obj.githubTargets === null
        ? null
        : parseGitHubTargetListFast(obj.githubTargets);
    const wokeValid = obj.woke === undefined || obj.woke === null || woke !== null;
    const targetValid =
      obj.githubTarget === undefined || obj.githubTarget === null || githubTarget !== null;
    const targetsValid =
      obj.githubTargets === undefined || obj.githubTargets === null || githubTargets !== null;
    if (wokeValid && targetValid && targetsValid) {
      result = {
        settled,
        settledAt,
        settledReason: settledReason as SettledReason | null,
        unsettledAt,
        action,
        actionAt,
        actionOrderKey,
        hidden,
        hiddenAt,
        autoSettleDisabled,
        babysit,
        pinOrderKey,
        activeOrderKey,
        woke,
        githubTarget,
        githubTargets: githubTargets && githubTargets.length > 0 ? githubTargets : null,
        regenerateTitleRequestedAt,
        regenerateTitleError,
      };
    }
  }
  stateParseCache.set(obj, result);
  return result;
}

export function readSidebarState(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): WorkspaceSidebarState {
  return parseSidebarStateValue(metadata?.[STATE_META_KEY]);
}

export function parseWorkspaceSnoozeValue(raw: unknown): WorkspaceSnooze | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  if (snoozeParseCache.has(obj)) return snoozeParseCache.get(obj) ?? null;

  let result: WorkspaceSnooze | null = null;
  const snoozedUntil = nullableString(obj.snoozedUntil);
  const lastBabysitPromptAt = nullableString(obj.lastBabysitPromptAt);
  if (
    VALID_SNOOZE_MODES.has(obj.mode as WorkspaceSnooze["mode"]) &&
    typeof obj.snoozedAt === "string" &&
    snoozedUntil !== undefined &&
    lastBabysitPromptAt !== undefined
  ) {
    if (obj.github === undefined || obj.github === null) {
      result = {
        mode: obj.mode as WorkspaceSnooze["mode"],
        snoozedAt: obj.snoozedAt,
        snoozedUntil,
        github: null,
        ...(lastBabysitPromptAt ? { lastBabysitPromptAt } : {}),
      };
    } else {
      const ghObj = asRecord(obj.github);
      const target = ghObj ? parseGitHubTargetFast(ghObj.target) : null;
      const triggers = ghObj ? parseGitHubTriggersFast(ghObj.triggers) : null;
      const status = ghObj?.status === undefined ? "pending_baseline" : ghObj.status;
      const checkRequestedAt = ghObj ? nullableString(ghObj.checkRequestedAt) : undefined;
      const lastError = ghObj ? nullableString(ghObj.lastError) : undefined;
      const baseline =
        !ghObj || ghObj.baseline === undefined || ghObj.baseline === null
          ? null
          : parseGitHubBaselineFast(ghObj.baseline);
      const targets =
        !ghObj || ghObj.targets === undefined || ghObj.targets === null
          ? null
          : parseGitHubWatchedTargetListFast(ghObj.targets);
      const baselineValid =
        ghObj !== null &&
        (ghObj.baseline === undefined || ghObj.baseline === null || baseline !== null);
      const targetsValid =
        ghObj !== null &&
        (ghObj.targets === undefined || ghObj.targets === null || targets !== null);
      if (
        ghObj &&
        target &&
        triggers &&
        baselineValid &&
        targetsValid &&
        VALID_GITHUB_STATUSES.has(status as GitHubSnooze["status"]) &&
        checkRequestedAt !== undefined &&
        lastError !== undefined
      ) {
        // Multi-target snoozes store the primary baseline only in `targets[0]`
        // (see `compactWorkspaceSnooze`); restore the top-level copy.
        const primaryWatch = targets?.[0];
        const effectiveBaseline =
          baseline ??
          (primaryWatch &&
          gitHubTargetIdentity(primaryWatch.target) === gitHubTargetIdentity(target)
            ? primaryWatch.baseline
            : null);
        result = {
          mode: obj.mode as WorkspaceSnooze["mode"],
          snoozedAt: obj.snoozedAt,
          snoozedUntil,
          ...(lastBabysitPromptAt ? { lastBabysitPromptAt } : {}),
          github: {
            target,
            triggers,
            baseline: effectiveBaseline,
            ...(targets ? { targets } : {}),
            status: status as GitHubSnooze["status"],
            checkRequestedAt,
            lastError,
          },
        };
      }
    }
  }
  snoozeParseCache.set(obj, result);
  return result;
}

export function readWorkspaceSnooze(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): WorkspaceSnooze | null {
  return parseWorkspaceSnoozeValue(metadata?.[SNOOZE_META_KEY]);
}

export function parseWorkspacePrValue(raw: unknown): WorkspacePrSummary | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  if (prParseCache.has(obj)) return prParseCache.get(obj) ?? null;

  let result: WorkspacePrSummary | null = null;
  const isDraft = obj.isDraft === undefined ? false : obj.isDraft;
  const isMerged = obj.isMerged === undefined ? false : obj.isMerged;
  const isManualOverride = obj.isManualOverride === undefined ? false : obj.isManualOverride;
  const checksState = obj.checksState === undefined ? null : obj.checksState;
  const reviewDecision = obj.reviewDecision === undefined ? null : obj.reviewDecision;
  const repoOwner = nullableString(obj.repoOwner);
  const repoName = nullableString(obj.repoName);
  const stateChangedAt = nullableString(obj.stateChangedAt);

  if (
    typeof obj.number === "number" &&
    Number.isInteger(obj.number) &&
    obj.number > 0 &&
    typeof obj.url === "string" &&
    isSafeHttpsUrl(obj.url) &&
    typeof obj.state === "string" &&
    typeof isDraft === "boolean" &&
    typeof isMerged === "boolean" &&
    typeof isManualOverride === "boolean" &&
    (checksState === null || VALID_CHECKS_STATES.has(checksState as ChecksState)) &&
    (reviewDecision === null ||
      VALID_REVIEW_DECISIONS.has(reviewDecision as "approved" | "changes_requested" | "pending")) &&
    repoOwner !== undefined &&
    repoName !== undefined &&
    stateChangedAt !== undefined
  ) {
    result = {
      number: obj.number,
      url: obj.url,
      state: obj.state,
      isDraft,
      isMerged,
      checksState: checksState as ChecksState | null,
      reviewDecision: reviewDecision as "approved" | "changes_requested" | "pending" | null,
      repoOwner,
      repoName,
      isManualOverride,
      stateChangedAt,
    };
  }
  prParseCache.set(obj, result);
  return result;
}

export function readWorkspacePr(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): WorkspacePrSummary | null {
  return parseWorkspacePrValue(metadata?.[PR_META_KEY]);
}

export function parseWorkspaceBabysitValue(raw: unknown): WorkspaceBabysitState | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  if (babysitParseCache.has(obj)) return babysitParseCache.get(obj) ?? null;

  let result: WorkspaceBabysitState | null = null;
  const lastRebaseNotifiedHeadSha = nullableString(obj.lastRebaseNotifiedHeadSha);
  const rawIds = obj.deliveredIds === undefined ? [] : obj.deliveredIds;
  const idsValid =
    Array.isArray(rawIds) && rawIds.every((id) => typeof id === "string" && id.length > 0);
  if (
    typeof obj.targetKey === "string" &&
    obj.targetKey.length > 0 &&
    typeof obj.lastReviewAt === "string" &&
    typeof obj.lastCommentAt === "string" &&
    idsValid &&
    lastRebaseNotifiedHeadSha !== undefined
  ) {
    result = {
      targetKey: obj.targetKey,
      lastReviewAt: obj.lastReviewAt,
      lastCommentAt: obj.lastCommentAt,
      deliveredIds: rawIds as string[],
      lastRebaseNotifiedHeadSha,
    };
  }
  babysitParseCache.set(obj, result);
  return result;
}

export function readWorkspaceBabysit(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): WorkspaceBabysitState | null {
  return parseWorkspaceBabysitValue(metadata?.[BABYSIT_META_KEY]);
}

export function prSummariesEqual(
  a: WorkspacePrSummary | null,
  b: WorkspacePrSummary | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.number === b.number &&
    a.url === b.url &&
    a.state === b.state &&
    a.isDraft === b.isDraft &&
    a.isMerged === b.isMerged &&
    a.checksState === b.checksState &&
    a.reviewDecision === b.reviewDecision &&
    a.repoOwner === b.repoOwner &&
    a.repoName === b.repoName &&
    a.isManualOverride === b.isManualOverride &&
    (a.stateChangedAt ?? null) === (b.stateChangedAt ?? null)
  );
}

/**
 * Resolve the GitHub PR/Issue target for a workspace: manual override first,
 * otherwise derived from the mirrored Paseo PR summary.
 */
export function resolveEffectiveGitHubTarget(
  state: WorkspaceSidebarState,
  pr: WorkspacePrSummary | null,
): GitHubTarget | null {
  if (state.githubTarget) return state.githubTarget;
  if (state.githubTargets && state.githubTargets.length > 0) return state.githubTargets[0]!;
  if (!pr) return null;
  const fromUrl = parseGitHubUrl(pr.url);
  if (fromUrl) return fromUrl;
  if (pr.repoOwner && pr.repoName) {
    return {
      kind: "pr",
      host: "github.com",
      owner: pr.repoOwner.toLowerCase(),
      repo: pr.repoName.toLowerCase(),
      number: pr.number,
      url: pr.url,
    };
  }
  return null;
}

/**
 * Resolve all known GitHub targets for a workspace (saved multi-target list,
 * manual override, or auto-detected branch PR), deduplicated in display order.
 */
export function resolveEffectiveGitHubTargets(
  state: WorkspaceSidebarState,
  pr: WorkspacePrSummary | null,
): GitHubTarget[] {
  const candidates: GitHubTarget[] = [];
  if (state.githubTargets && state.githubTargets.length > 0) {
    candidates.push(...state.githubTargets);
  }
  const primary = resolveEffectiveGitHubTarget(state, pr);
  if (primary) {
    candidates.push(primary);
  }
  return dedupeGitHubTargets(candidates);
}

export function formatTriggersSummary(triggers: GitHubTriggers): string {
  const parts: string[] = [];
  if (triggers.comments) parts.push("Comments");
  if (triggers.reviews) parts.push("reviews");
  if (triggers.commits) parts.push("commits");
  if (triggers.checks) parts.push("CI");
  if (triggers.prState) parts.push("merge/close");
  if (parts.length === 0) return "No triggers";
  const joined = parts.join(", ");
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}
