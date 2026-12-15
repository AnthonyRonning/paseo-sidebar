import type {
  ChecksState,
  GitHubBaseline,
  GitHubSnooze,
  GitHubTarget,
  GitHubTriggers,
  WokeInfo,
  WorkspaceSidebarState,
  WorkspaceSnooze,
} from "../shared/metadata";
import type { SidebarHostValues } from "../shared/settings";
import type {
  GitHubActivityActor,
  TargetDetailSnapshot,
  TargetProbeSnapshot,
} from "./github-client";

export interface ProbeMemoryState {
  readonly updatedAt: string | null;
  readonly headSha: string | null;
  readonly state: string;
  readonly commentsCount: number;
  readonly reviewsCount: number;
  readonly reviewThreadsCount: number;
  readonly checksState: string | null;
}

export type GitHubActivityOutcome =
  | { readonly kind: "noop" }
  | { readonly kind: "wake"; readonly woke: WokeInfo }
  | { readonly kind: "auto_settle"; readonly reason: "pr_merged" | "pr_closed" };

export function isActorIgnored(
  actor: GitHubActivityActor,
  options: {
    readonly selfLogin: string | null;
    readonly selfEmails?: ReadonlySet<string>;
    readonly settings: Pick<SidebarHostValues, "ignoreBots" | "ignoreAllBots" | "ignoredActors">;
  },
): boolean {
  const login = actor.login?.toLowerCase() ?? null;
  if (login && options.selfLogin && login === options.selfLogin.toLowerCase()) {
    return true;
  }
  if (!login && actor.email && options.selfEmails?.has(actor.email.toLowerCase())) {
    return true;
  }
  if (options.settings.ignoreAllBots && (actor.isBot || (login !== null && login.endsWith("[bot]")))) {
    return true;
  }
  if (options.settings.ignoreBots && login) {
    const ignored = options.settings.ignoredActors.some(
      (entry) => entry.trim().toLowerCase() === login,
    );
    if (ignored) return true;
  }
  return false;
}

export function buildBaselineFromDetail(
  detail: TargetDetailSnapshot,
  snoozedAt: string,
  capturedAt: string,
): GitHubBaseline {
  const snoozedMs = Date.parse(snoozedAt);
  let maxCommentMs = Number.isNaN(snoozedMs) ? 0 : snoozedMs;
  let lastCommentAt = snoozedAt;
  for (const comment of detail.comments) {
    const ts = Date.parse(comment.createdAt);
    if (!Number.isNaN(ts) && ts > maxCommentMs) {
      maxCommentMs = ts;
      lastCommentAt = comment.createdAt;
    }
  }

  let maxReviewMs = Number.isNaN(snoozedMs) ? 0 : snoozedMs;
  let lastReviewAt = snoozedAt;
  for (const review of detail.reviews) {
    const ts = Date.parse(review.submittedAt);
    if (!Number.isNaN(ts) && ts > maxReviewMs) {
      maxReviewMs = ts;
      lastReviewAt = review.submittedAt;
    }
  }

  return {
    capturedAt,
    prState: detail.state,
    updatedAt: detail.updatedAt,
    headSha: detail.headSha,
    lastCommentAt,
    lastReviewAt,
    checksState: detail.checksState,
  };
}

/**
 * Returns true when a Stage-1 probe can initialize a snooze baseline without a
 * Stage-2 detail query (no activity occurred after `snoozedAt`, so `snoozedAt`
 * is already an exact floor for comments and reviews).
 */
export function canBuildBaselineFromProbe(
  probe: Pick<TargetProbeSnapshot, "updatedAt">,
  snoozedAt: string,
): boolean {
  if (!probe.updatedAt) return true;
  const updatedMs = Date.parse(probe.updatedAt);
  const snoozedMs = Date.parse(snoozedAt);
  if (Number.isNaN(updatedMs) || Number.isNaN(snoozedMs)) return false;
  return updatedMs <= snoozedMs;
}

export function buildBaselineFromProbe(
  probe: TargetProbeSnapshot,
  snoozedAt: string,
  capturedAt: string,
): GitHubBaseline {
  return {
    capturedAt,
    prState: probe.state,
    updatedAt: probe.updatedAt,
    headSha: probe.headSha,
    lastCommentAt: snoozedAt,
    lastReviewAt: snoozedAt,
    checksState: probe.checksState,
  };
}

export type ProbeDeltaPlan =
  | { readonly kind: "none" }
  | { readonly kind: "checks_only"; readonly checksState: ChecksState | null }
  | {
      readonly kind: "detail";
      readonly includeComments: boolean;
      readonly includeReviews: boolean;
      readonly includeReviewThreads: boolean;
      readonly includeCommits: boolean;
    };

/**
 * Trigger-aware Stage-1 delta planner: decides whether a Stage-1 probe can be
 * skipped, resolved purely from Stage-1 CI check state, or narrowed to only the
 * Stage-2 GraphQL connections that actually changed.
 */
export function analyzeProbeDelta(
  probe: TargetProbeSnapshot,
  previous: ProbeMemoryState | undefined,
  baseline: GitHubBaseline,
  triggers: GitHubTriggers,
): ProbeDeltaPlan {
  const isIssue = probe.target.kind === "issue";

  if (!previous) {
    const stateChanged = probe.state !== baseline.prState;
    const headChanged = !isIssue && triggers.commits && probe.headSha !== baseline.headSha;
    const updatedChanged = Boolean(
      probe.updatedAt && baseline.updatedAt && probe.updatedAt !== baseline.updatedAt,
    );
    const checksChanged = !isIssue && triggers.checks && probe.checksState !== baseline.checksState;

    const needComments = triggers.comments && updatedChanged;
    const needReviews = !isIssue && triggers.reviews && updatedChanged;
    const needReviewThreads = !isIssue && triggers.comments && updatedChanged;
    const needCommits = headChanged;

    if (needComments || needReviews || needReviewThreads || needCommits || stateChanged) {
      return {
        kind: "detail",
        includeComments: needComments,
        includeReviews: needReviews,
        includeReviewThreads: needReviewThreads,
        includeCommits: needCommits,
      };
    }
    if (checksChanged) {
      return { kind: "checks_only", checksState: probe.checksState };
    }
    return { kind: "none" };
  }

  const stateChanged = probe.state !== previous.state;
  const commentsChanged = triggers.comments && probe.commentsCount !== previous.commentsCount;
  const threadsChanged =
    !isIssue && triggers.comments && probe.reviewThreadsCount !== previous.reviewThreadsCount;
  const reviewsChanged = !isIssue && triggers.reviews && probe.reviewsCount !== previous.reviewsCount;
  const commitsChanged = !isIssue && triggers.commits && probe.headSha !== previous.headSha;
  const checksChanged = !isIssue && triggers.checks && probe.checksState !== previous.checksState;
  const updatedChanged = probe.updatedAt !== previous.updatedAt;
  // The head is probed whenever comments are watched, even if the commits
  // trigger is off, so a push can be told apart from a thread reply.
  const headMoved =
    !isIssue &&
    probe.headSha !== null &&
    previous.headSha !== null &&
    probe.headSha !== previous.headSha;

  // Replies inside an existing PR review thread bump `updatedAt` without changing
  // `reviewThreads.totalCount`, so fetch only `reviewThreads` when comments are watched.
  // A push also bumps `updatedAt`; skip the (large) thread fetch when the head moved.
  const possibleThreadReply =
    !isIssue &&
    triggers.comments &&
    updatedChanged &&
    !commentsChanged &&
    !threadsChanged &&
    !reviewsChanged &&
    !commitsChanged &&
    !headMoved &&
    !stateChanged;

  const includeComments = commentsChanged;
  const includeReviews = reviewsChanged;
  const includeReviewThreads = threadsChanged || possibleThreadReply;
  const includeCommits = commitsChanged;

  if (
    includeComments ||
    includeReviews ||
    includeReviewThreads ||
    includeCommits ||
    (stateChanged && triggers.prState)
  ) {
    return {
      kind: "detail",
      includeComments,
      includeReviews,
      includeReviewThreads,
      includeCommits,
    };
  }

  if (checksChanged) {
    return { kind: "checks_only", checksState: probe.checksState };
  }

  return { kind: "none" };
}

export function hasProbeChanged(
  probe: TargetProbeSnapshot,
  previous: ProbeMemoryState | undefined,
  baseline: GitHubBaseline,
  includeChecks: boolean,
  triggers?: GitHubTriggers,
): boolean {
  const effectiveTriggers: GitHubTriggers = triggers ?? {
    comments: true,
    reviews: true,
    commits: true,
    checks: includeChecks,
    prState: true,
  };
  return analyzeProbeDelta(probe, previous, baseline, effectiveTriggers).kind !== "none";
}

/**
 * Stage-1 fast-path check for CI check state transitions when no comments,
 * reviews, commits, or PR state changes occurred.
 */
function formatWatchSummary(
  summary: string,
  target: GitHubTarget,
  isMultiTarget?: boolean,
): string {
  if (!isMultiTarget) return summary;
  const tag = `#${target.number}`;
  return summary.includes(tag) ? summary : `${tag}: ${summary}`;
}

export function evaluateProbeChecksTransition(input: {
  readonly github: GitHubSnooze;
  readonly probe: TargetProbeSnapshot;
  readonly nowIso: string;
  readonly isMultiTarget?: boolean;
}): GitHubActivityOutcome {
  const { github, probe, nowIso, isMultiTarget } = input;
  const baseline = github.baseline;
  if (
    !baseline ||
    !github.triggers.checks ||
    github.target.kind !== "pr" ||
    probe.checksState === null ||
    probe.checksState === baseline.checksState
  ) {
    return { kind: "noop" };
  }
  if (probe.checksState === "failed" || probe.checksState === "passed") {
    const rawSummary =
      probe.checksState === "failed" ? "CI checks failed" : "All CI checks passed";
    return {
      kind: "wake",
      woke: {
        at: probe.updatedAt ?? nowIso,
        reason: "github_checks",
        summary: formatWatchSummary(rawSummary, github.target, isMultiTarget),
        actor: null,
        url: github.target.url,
      },
    };
  }
  return { kind: "noop" };
}

export function toProbeMemoryState(probe: TargetProbeSnapshot): ProbeMemoryState {
  return {
    updatedAt: probe.updatedAt,
    headSha: probe.headSha,
    state: probe.state,
    commentsCount: probe.commentsCount,
    reviewsCount: probe.reviewsCount,
    reviewThreadsCount: probe.reviewThreadsCount,
    checksState: probe.checksState,
  };
}

function actorHandle(actor: GitHubActivityActor): string {
  return actor.login ? `@${actor.login}` : "someone";
}

function parseMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Fast-path state transition check from Stage-1 probe or Stage-2 detail:
 * when an OPEN PR merges/closes or an OPEN issue closes, returns the final
 * auto-settle or wake outcome immediately without requiring a Stage-2 detail fetch.
 */
export function evaluateTargetStateTransition(input: {
  readonly github: GitHubSnooze;
  readonly state: WorkspaceSidebarState;
  readonly currentState: string;
  readonly updatedAt: string | null;
  readonly settings: Pick<SidebarHostValues, "settleOnPrMerged" | "settleOnPrClosed">;
  readonly nowIso: string;
  readonly isMultiTarget?: boolean;
  readonly allowAutoSettle?: boolean;
}): GitHubActivityOutcome | null {
  const {
    github,
    state,
    currentState,
    updatedAt,
    settings,
    nowIso,
    isMultiTarget,
    allowAutoSettle,
  } = input;
  const baseline = github.baseline;
  if (!baseline || baseline.prState !== "OPEN") return null;

  const canAutoSettle = allowAutoSettle ?? !isMultiTarget;
  const target: GitHubTarget = github.target;
  if (target.kind === "pr" && currentState !== "OPEN") {
    if (currentState === "MERGED") {
      if (canAutoSettle && settings.settleOnPrMerged && !state.autoSettleDisabled) {
        return { kind: "auto_settle", reason: "pr_merged" };
      }
      return {
        kind: "wake",
        woke: {
          at: updatedAt ?? nowIso,
          reason: "github_pr_state",
          summary: `PR #${target.number} merged`,
          actor: null,
          url: target.url,
        },
      };
    }
    if (currentState === "CLOSED") {
      if (canAutoSettle && settings.settleOnPrClosed && !state.autoSettleDisabled) {
        return { kind: "auto_settle", reason: "pr_closed" };
      }
      return {
        kind: "wake",
        woke: {
          at: updatedAt ?? nowIso,
          reason: "github_pr_state",
          summary: `PR #${target.number} closed`,
          actor: null,
          url: target.url,
        },
      };
    }
  }

  if (target.kind === "issue" && currentState === "CLOSED") {
    return {
      kind: "wake",
      woke: {
        at: updatedAt ?? nowIso,
        reason: "github_pr_state",
        summary: `Issue #${target.number} closed`,
        actor: null,
        url: target.url,
      },
    };
  }

  return null;
}

/**
 * Pure event-diffing engine: compares fresh Stage-2 PR/Issue detail against the
 * workspace's snooze baseline, applying self + configurable bot filters and
 * returning the highest-signal wake reason (or auto-settle on PR merge/close).
 */
export function evaluateGitHubActivity(input: {
  readonly snooze: WorkspaceSnooze;
  readonly github: GitHubSnooze;
  readonly state: WorkspaceSidebarState;
  readonly detail: TargetDetailSnapshot;
  readonly selfLogin: string | null;
  readonly selfEmails?: ReadonlySet<string>;
  readonly settings: SidebarHostValues;
  readonly nowIso: string;
  readonly isMultiTarget?: boolean;
  readonly allowAutoSettle?: boolean;
}): GitHubActivityOutcome {
  const {
    snooze,
    github,
    state,
    detail,
    selfLogin,
    selfEmails,
    settings,
    nowIso,
    isMultiTarget,
    allowAutoSettle,
  } = input;
  const baseline = github.baseline;
  if (!baseline) return { kind: "noop" };

  const target: GitHubTarget = github.target;
  const triggers = github.triggers;
  const filterOpts = { selfLogin, selfEmails, settings };

  // 1. PR merged / closed and issue closed handling (interacts with auto-settle rules)
  const stateTransition = evaluateTargetStateTransition({
    github,
    state,
    currentState: detail.state,
    updatedAt: detail.updatedAt,
    settings,
    nowIso,
    isMultiTarget,
    allowAutoSettle,
  });
  if (stateTransition) return stateTransition;

  const snoozedMs = parseMs(snooze.snoozedAt);
  const reviewFloorMs = Math.max(parseMs(baseline.lastReviewAt), snoozedMs);
  const commentFloorMs = Math.max(parseMs(baseline.lastCommentAt), snoozedMs);

  // 2. New PR reviews (from non-self, non-ignored actors)
  const freshReviews = triggers.reviews
    ? detail.reviews
        .filter((r) => parseMs(r.submittedAt) > reviewFloorMs && !isActorIgnored(r.actor, filterOpts))
        .sort((a, b) => parseMs(b.submittedAt) - parseMs(a.submittedAt))
    : [];

  // 3. New comments / review comments
  const freshComments = triggers.comments
    ? detail.comments
        .filter((c) => parseMs(c.createdAt) > commentFloorMs && !isActorIgnored(c.actor, filterOpts))
        .sort((a, b) => parseMs(b.createdAt) - parseMs(a.createdAt))
    : [];

  // Highest-signal priority: CHANGES_REQUESTED > APPROVED > Comments/Review comments > Commits > Checks
  const changesReq = freshReviews.find((r) => r.state === "CHANGES_REQUESTED");
  if (changesReq) {
    return {
      kind: "wake",
      woke: {
        at: changesReq.submittedAt,
        reason: "github_review",
        summary: formatWatchSummary(
          `Changes requested by ${actorHandle(changesReq.actor)}`,
          target,
          isMultiTarget,
        ),
        actor: changesReq.actor.login,
        url: changesReq.url ?? target.url,
      },
    };
  }

  const approved = freshReviews.find((r) => r.state === "APPROVED");
  if (approved) {
    return {
      kind: "wake",
      woke: {
        at: approved.submittedAt,
        reason: "github_review",
        summary: formatWatchSummary(
          `Approved by ${actorHandle(approved.actor)}`,
          target,
          isMultiTarget,
        ),
        actor: approved.actor.login,
        url: approved.url ?? target.url,
      },
    };
  }

  if (freshComments.length > 0) {
    const latest = freshComments[0]!;
    const summary =
      freshComments.length === 1
        ? `Comment from ${actorHandle(latest.actor)}`
        : `${freshComments.length} comments (latest ${actorHandle(latest.actor)})`;
    return {
      kind: "wake",
      woke: {
        at: latest.createdAt,
        reason: "github_comment",
        summary: formatWatchSummary(summary, target, isMultiTarget),
        actor: latest.actor.login,
        url: latest.url ?? target.url,
      },
    };
  }

  const commentedReview = freshReviews[0];
  if (commentedReview) {
    return {
      kind: "wake",
      woke: {
        at: commentedReview.submittedAt,
        reason: "github_review",
        summary: formatWatchSummary(
          `Review from ${actorHandle(commentedReview.actor)}`,
          target,
          isMultiTarget,
        ),
        actor: commentedReview.actor.login,
        url: commentedReview.url ?? target.url,
      },
    };
  }

  // 4. New commits pushed to the PR branch (by others)
  if (triggers.commits && target.kind === "pr" && detail.headSha && detail.headSha !== baseline.headSha) {
    const freshCommits = detail.commits
      .filter((c) => c.oid !== baseline.headSha && parseMs(c.committedDate) >= snoozedMs - 60_000)
      .filter((c) => !isActorIgnored(c.actor, filterOpts))
      .sort((a, b) => parseMs(b.committedDate) - parseMs(a.committedDate));

    if (freshCommits.length > 0) {
      const latest = freshCommits[0]!;
      const summary =
        freshCommits.length === 1
          ? `New commit by ${actorHandle(latest.actor)}`
          : `${freshCommits.length} new commits (latest ${actorHandle(latest.actor)})`;
      return {
        kind: "wake",
        woke: {
          at: latest.committedDate,
          reason: "github_commit",
          summary: formatWatchSummary(summary, target, isMultiTarget),
          actor: latest.actor.login,
          url: latest.url ?? target.url,
        },
      };
    }
  }

  // 5. Opt-in CI / checks status transition
  if (
    triggers.checks &&
    target.kind === "pr" &&
    detail.checksState !== null &&
    detail.checksState !== baseline.checksState
  ) {
    if (detail.checksState === "failed" || detail.checksState === "passed") {
      const rawSummary =
        detail.checksState === "failed" ? "CI checks failed" : "All CI checks passed";
      return {
        kind: "wake",
        woke: {
          at: detail.updatedAt ?? nowIso,
          reason: "github_checks",
          summary: formatWatchSummary(rawSummary, target, isMultiTarget),
          actor: null,
          url: target.url,
        },
      };
    }
  }

  // 6. Opt-in explicit PR state change (e.g. draft -> ready or reopened)
  if (triggers.prState && detail.state !== baseline.prState) {
    return {
      kind: "wake",
      woke: {
        at: detail.updatedAt ?? nowIso,
        reason: "github_pr_state",
        summary: `${target.kind === "pr" ? "PR" : "Issue"} #${target.number} ${detail.state.toLowerCase()}`,
        actor: null,
        url: target.url,
      },
    };
  }

  return { kind: "noop" };
}
