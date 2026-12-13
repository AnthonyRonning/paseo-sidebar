import { z } from "zod";
import { parseGitHubUrl } from "./github-url";
import { isSafeHttpsUrl } from "./safe-content";

export const STATE_META_KEY = "paseo-sidebar.state";
export const SNOOZE_META_KEY = "paseo-sidebar.snooze";
export const PR_META_KEY = "paseo-sidebar.pr";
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
  pinOrderKey: string | null;
  activeOrderKey: string | null;
  woke: WokeInfo | null;
  githubTarget: GitHubTarget | null;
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
  pinOrderKey: null,
  activeOrderKey: null,
  woke: null,
  githubTarget: null,
  regenerateTitleRequestedAt: null,
  regenerateTitleError: null,
};

export interface GitHubSnooze {
  target: GitHubTarget;
  triggers: GitHubTriggers;
  baseline: GitHubBaseline | null;
  status: "pending_baseline" | "watching" | "error";
  checkRequestedAt: string | null;
  lastError: string | null;
}

export interface WorkspaceSnooze {
  mode: "time" | "github" | "github+time";
  snoozedAt: string;
  snoozedUntil: string | null;
  github: GitHubSnooze | null;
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

const stateParseCache = new WeakMap<object, WorkspaceSidebarState>();
const snoozeParseCache = new WeakMap<object, WorkspaceSnooze | null>();
const prParseCache = new WeakMap<object, WorkspacePrSummary | null>();

export function parseSidebarStateValue(raw: unknown): WorkspaceSidebarState {
  const obj = asRecord(raw);
  if (!obj) return DEFAULT_SIDEBAR_STATE;
  const cached = stateParseCache.get(obj);
  if (cached !== undefined) return cached;

  const settled = obj.settled === undefined ? false : obj.settled;
  const action = obj.action === undefined ? false : obj.action;
  const hidden = obj.hidden === undefined ? false : obj.hidden;
  const autoSettleDisabled = obj.autoSettleDisabled === undefined ? false : obj.autoSettleDisabled;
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
    const wokeValid = obj.woke === undefined || obj.woke === null || woke !== null;
    const targetValid =
      obj.githubTarget === undefined || obj.githubTarget === null || githubTarget !== null;
    if (wokeValid && targetValid) {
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
        pinOrderKey,
        activeOrderKey,
        woke,
        githubTarget,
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
  if (
    VALID_SNOOZE_MODES.has(obj.mode as WorkspaceSnooze["mode"]) &&
    typeof obj.snoozedAt === "string" &&
    snoozedUntil !== undefined
  ) {
    if (obj.github === undefined || obj.github === null) {
      result = {
        mode: obj.mode as WorkspaceSnooze["mode"],
        snoozedAt: obj.snoozedAt,
        snoozedUntil,
        github: null,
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
      const baselineValid =
        ghObj !== null &&
        (ghObj.baseline === undefined || ghObj.baseline === null || baseline !== null);
      if (
        ghObj &&
        target &&
        triggers &&
        baselineValid &&
        VALID_GITHUB_STATUSES.has(status as GitHubSnooze["status"]) &&
        checkRequestedAt !== undefined &&
        lastError !== undefined
      ) {
        result = {
          mode: obj.mode as WorkspaceSnooze["mode"],
          snoozedAt: obj.snoozedAt,
          snoozedUntil,
          github: {
            target,
            triggers,
            baseline,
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
