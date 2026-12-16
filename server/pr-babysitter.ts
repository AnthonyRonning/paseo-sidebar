import { parseGitHubUrl } from "../shared/github-url";
import {
  getGitHubSnoozeWatches,
  gitHubTargetIdentity,
  resolveEffectiveBabysit,
  resolveEffectiveGitHubTarget,
  type GitHubTarget,
  type WorkspaceBabysitState,
  type WorkspacePrSummary,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "../shared/metadata";
import type { SidebarHostValues } from "../shared/settings";
import type {
  GitHubActivityActor,
  GitHubCommentEvent,
  GitHubReviewEvent,
  MergeableState,
  TargetDetailSnapshot,
  TargetProbeSnapshot,
} from "./github-client";
import { isActorIgnored, type ProbeMemoryState } from "./github-watcher";
import type { PaseoActiveAgentEntries, PaseoWorkspace } from "./monitor-types";
import { normalizeRuntimePrSummary } from "./pr-sync";

const MAX_DELIVERED_IDS = 50;
const MAX_COMMENT_BODY_CHARS = 2_000;
const MAX_TOTAL_MESSAGE_CHARS = 8_000;

function parseMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function maxIsoTimestamp(a: string, b: string | null | undefined): string {
  if (!b) return a;
  return parseMs(b) > parseMs(a) ? b : a;
}

function actorHandle(actor: GitHubActivityActor): string {
  return actor.login ? `@${actor.login}` : "someone";
}

function sanitizeInlineCode(value: string): string {
  return value.replace(/[`\r\n]+/g, " ").trim();
}

function formatBlockquote(body: string, maxChars = MAX_COMMENT_BODY_CHARS): string {
  const normalized = body.replace(/\r\n?/g, "\n").trim();
  const clipped =
    normalized.length > maxChars
      ? `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
      : normalized;
  return clipped
    .split("\n")
    .map((line) => `  > ${line}`)
    .join("\n");
}

function commentEffectiveMs(comment: GitHubCommentEvent): number {
  return Math.max(parseMs(comment.createdAt), parseMs(comment.reviewSubmittedAt));
}

function commentEffectiveIso(comment: GitHubCommentEvent): string {
  return maxIsoTimestamp(comment.createdAt, comment.reviewSubmittedAt);
}

/**
 * Resolves the snoozed PR target to babysit for a workspace, or `null` when
 * babysit is disabled, the workspace is not snoozed on GitHub activity, is
 * settled/hidden/background/archiving, or has no watched open PR.
 */
export function resolveBabysitPrTarget(
  workspace: PaseoWorkspace,
  state: WorkspaceSidebarState,
  snooze: WorkspaceSnooze | null,
  currentPr: WorkspacePrSummary | null,
  settings: Pick<SidebarHostValues, "babysitByDefault">,
): GitHubTarget | null {
  if (workspace.background || workspace.archivingAt != null) return null;
  if (state.settled || state.hidden) return null;
  if (!resolveEffectiveBabysit(state, settings.babysitByDefault)) return null;
  if (
    !snooze ||
    (snooze.mode !== "github" && snooze.mode !== "github+time") ||
    !snooze.github
  ) {
    return null;
  }

  const prWatches = getGitHubSnoozeWatches(snooze.github).filter(
    (watch) => watch.target.kind === "pr",
  );
  if (prWatches.length === 0) return null;

  const effectivePr = currentPr ?? normalizeRuntimePrSummary(workspace.githubRuntime?.pullRequest);
  const workspacePrimaryTarget = resolveEffectiveGitHubTarget(state, effectivePr);
  const workspacePrimaryId =
    workspacePrimaryTarget?.kind === "pr" ? gitHubTargetIdentity(workspacePrimaryTarget) : null;

  const chosenWatch =
    (workspacePrimaryId
      ? prWatches.find((watch) => gitHubTargetIdentity(watch.target) === workspacePrimaryId)
      : undefined) ?? prWatches[0]!;

  if (
    chosenWatch.baseline &&
    chosenWatch.baseline.prState !== "OPEN"
  ) {
    return null;
  }
  if (
    effectivePr &&
    effectivePr.url === chosenWatch.target.url &&
    effectivePr.number === chosenWatch.target.number &&
    (effectivePr.isMerged || effectivePr.state === "MERGED" || effectivePr.state === "CLOSED")
  ) {
    return null;
  }

  return chosenWatch.target;
}

export function isPrConflicting(snapshot: {
  readonly mergeable?: MergeableState | null;
  readonly mergeStateStatus?: string | null;
}): boolean {
  return (
    snapshot.mergeable === "CONFLICTING" ||
    snapshot.mergeStateStatus?.toUpperCase() === "DIRTY"
  );
}

export function isPrCleanlyMergeable(snapshot: {
  readonly mergeable?: MergeableState | null;
  readonly mergeStateStatus?: string | null;
}): boolean {
  return (
    snapshot.mergeable === "MERGEABLE" &&
    snapshot.mergeStateStatus?.toUpperCase() !== "DIRTY"
  );
}

export function initBabysitStateFromProbe(
  target: GitHubTarget,
  probe: Pick<TargetProbeSnapshot, "updatedAt">,
  nowIso: string,
  previousCursor?: WorkspaceBabysitState | null,
): WorkspaceBabysitState {
  const targetKey = gitHubTargetIdentity(target);
  const floorIso = maxIsoTimestamp(nowIso, probe.updatedAt);
  const reusePrevious = previousCursor && previousCursor.targetKey === targetKey;
  return {
    targetKey,
    lastReviewAt: reusePrevious ? maxIsoTimestamp(floorIso, previousCursor.lastReviewAt) : floorIso,
    lastCommentAt: reusePrevious ? maxIsoTimestamp(floorIso, previousCursor.lastCommentAt) : floorIso,
    deliveredIds: reusePrevious ? [...previousCursor.deliveredIds] : [],
    lastRebaseNotifiedHeadSha: reusePrevious ? previousCursor.lastRebaseNotifiedHeadSha : null,
  };
}

export interface BabysitDetailPlan {
  readonly includeComments: boolean;
  readonly includeReviews: boolean;
  readonly includeReviewThreads: boolean;
}

/**
 * Decides whether a Stage-1 probe for a babysat PR requires a Stage-2 detail
 * fetch (with comment/review bodies) to check for new review feedback.
 */
export function planBabysitDetailFetch(
  probe: TargetProbeSnapshot,
  previous: ProbeMemoryState | undefined,
  babysitState: WorkspaceBabysitState,
): BabysitDetailPlan | null {
  if (probe.target.kind !== "pr" || probe.state !== "OPEN") return null;

  if (!previous) {
    const floorMs = Math.min(parseMs(babysitState.lastReviewAt), parseMs(babysitState.lastCommentAt));
    const updatedMs = parseMs(probe.updatedAt);
    if (updatedMs > floorMs) {
      return {
        includeComments: true,
        includeReviews: true,
        includeReviewThreads: true,
      };
    }
    return null;
  }

  const commentsChanged = probe.commentsCount !== previous.commentsCount;
  const threadsChanged = probe.reviewThreadsCount !== previous.reviewThreadsCount;
  const reviewsChanged = probe.reviewsCount !== previous.reviewsCount;
  const updatedChanged = probe.updatedAt !== previous.updatedAt;
  const headMoved =
    probe.headSha !== null && previous.headSha !== null && probe.headSha !== previous.headSha;

  const possibleThreadReply =
    updatedChanged &&
    !commentsChanged &&
    !threadsChanged &&
    !reviewsChanged &&
    !headMoved &&
    probe.state === previous.state;

  if (commentsChanged || threadsChanged || reviewsChanged || possibleThreadReply) {
    return {
      includeComments: commentsChanged,
      includeReviews: reviewsChanged,
      // Submitting a review can add replies to an existing review thread without
      // changing reviewThreads.totalCount, so fetch threads alongside reviews too.
      includeReviewThreads: threadsChanged || possibleThreadReply || reviewsChanged,
    };
  }

  return null;
}

export function babysitStatesEqual(
  a: WorkspaceBabysitState | null,
  b: WorkspaceBabysitState | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.targetKey !== b.targetKey ||
    a.lastReviewAt !== b.lastReviewAt ||
    a.lastCommentAt !== b.lastCommentAt ||
    a.lastRebaseNotifiedHeadSha !== b.lastRebaseNotifiedHeadSha ||
    a.deliveredIds.length !== b.deliveredIds.length
  ) {
    return false;
  }
  for (let i = 0; i < a.deliveredIds.length; i += 1) {
    if (a.deliveredIds[i] !== b.deliveredIds[i]) return false;
  }
  return true;
}

export function formatBabysitMessage(input: {
  readonly target: GitHubTarget;
  readonly baseRefName: string | null;
  readonly reviews: ReadonlyArray<GitHubReviewEvent>;
  readonly comments: ReadonlyArray<GitHubCommentEvent>;
  readonly needsRebase: boolean;
}): string | null {
  const { target, baseRefName, reviews, comments, needsRebase } = input;
  const hasFeedback = reviews.length > 0 || comments.length > 0;
  if (!hasFeedback && !needsRebase) return null;

  const parts: string[] = [];

  if (needsRebase) {
    const cleanBase = baseRefName ? sanitizeInlineCode(baseRefName) : "";
    const withBase = cleanBase ? ` with \`${cleanBase}\`` : "";
    parts.push(
      `PR #${target.number} has merge conflicts${withBase} and needs a rebase (${target.url}).`,
    );
  }

  if (hasFeedback) {
    const header = needsRebase
      ? `PR #${target.number} also received new review feedback:`
      : `PR #${target.number} received new review feedback (${target.url}):`;

    const entries: string[] = [];
    for (const review of reviews) {
      const handle = actorHandle(review.actor);
      const body = review.body?.trim() ?? "";
      const action =
        review.state === "CHANGES_REQUESTED"
          ? "requested changes"
          : review.state === "APPROVED"
            ? "approved with comment"
            : "reviewed";
      if (body) {
        entries.push(`- **${handle}** ${action}:\n${formatBlockquote(body)}`);
      } else {
        entries.push(`- **${handle}** ${action}`);
      }
    }

    for (const comment of comments) {
      const handle = actorHandle(comment.actor);
      const body = comment.body?.trim() ?? "";
      if (!body) continue;
      const location = comment.path
        ? ` on \`${sanitizeInlineCode(comment.path)}${comment.line != null ? `:${comment.line}` : ""}\``
        : "";
      entries.push(`- **${handle}** commented${location}:\n${formatBlockquote(body)}`);
    }

    if (entries.length > 0) {
      parts.push(`${header}\n\n${entries.join("\n")}`);
    }
  }

  if (parts.length === 0) return null;
  const full = parts.join("\n\n");
  if (full.length <= MAX_TOTAL_MESSAGE_CHARS) return full;
  return `${full.slice(0, MAX_TOTAL_MESSAGE_CHARS - 20).trimEnd()}\n\n…(truncated)`;
}

export interface BabysitEvaluationResult {
  readonly message: string | null;
  readonly nextState: WorkspaceBabysitState;
  readonly stateChanged: boolean;
  readonly hasReviewFeedback: boolean;
  readonly hasRebaseNeeded: boolean;
}

export function evaluateBabysitUpdate(input: {
  readonly target: GitHubTarget;
  readonly babysitState: WorkspaceBabysitState;
  readonly probe: TargetProbeSnapshot;
  readonly detail: TargetDetailSnapshot | null;
  readonly selfLogin: string | null;
  readonly settings: Pick<SidebarHostValues, "ignoreBots" | "ignoreAllBots" | "ignoredActors">;
}): BabysitEvaluationResult {
  const { target, babysitState, probe, detail, selfLogin, settings } = input;
  const targetKey = gitHubTargetIdentity(target);
  const currentState = (detail?.state ?? probe.state).toUpperCase();
  if (currentState !== "OPEN") {
    return {
      message: null,
      nextState: babysitState,
      stateChanged: false,
      hasReviewFeedback: false,
      hasRebaseNeeded: false,
    };
  }

  const deliveredSet = new Set(babysitState.deliveredIds);
  const filterOpts = { selfLogin, settings };

  let nextLastReviewAt = babysitState.lastReviewAt;
  let nextLastCommentAt = babysitState.lastCommentAt;
  const nextDeliveredIds = [...babysitState.deliveredIds];

  const freshReviews: GitHubReviewEvent[] = [];
  const freshComments: GitHubCommentEvent[] = [];

  if (detail) {
    const reviewFloorMs = parseMs(babysitState.lastReviewAt);
    const commentFloorMs = parseMs(babysitState.lastCommentAt);

    const sortedReviews = [...detail.reviews].sort(
      (a, b) => parseMs(a.submittedAt) - parseMs(b.submittedAt),
    );
    for (const review of sortedReviews) {
      if (review.state === "PENDING" || review.state === "DISMISSED") continue;
      const submittedMs = parseMs(review.submittedAt);
      if (submittedMs <= reviewFloorMs || deliveredSet.has(review.id)) continue;

      nextLastReviewAt = maxIsoTimestamp(nextLastReviewAt, review.submittedAt);
      deliveredSet.add(review.id);
      nextDeliveredIds.push(review.id);

      if (isActorIgnored(review.actor, filterOpts)) continue;

      const hasBody = Boolean(review.body?.trim());
      // Skip bare approvals (no body) and empty COMMENTED review shells (inline
      // thread comments are processed individually below).
      if (review.state === "APPROVED" && !hasBody) continue;
      if (review.state === "COMMENTED" && !hasBody) continue;

      freshReviews.push(review);
    }

    const sortedComments = [...detail.comments].sort(
      (a, b) => commentEffectiveMs(a) - commentEffectiveMs(b),
    );
    for (const comment of sortedComments) {
      const effectiveMs = commentEffectiveMs(comment);
      if (effectiveMs <= commentFloorMs || deliveredSet.has(comment.id)) continue;

      nextLastCommentAt = maxIsoTimestamp(nextLastCommentAt, commentEffectiveIso(comment));
      deliveredSet.add(comment.id);
      nextDeliveredIds.push(comment.id);

      if (isActorIgnored(comment.actor, filterOpts)) continue;
      if (comment.isReviewThreadComment && comment.isResolved === true) continue;
      if (!comment.body?.trim()) continue;

      freshComments.push(comment);
    }
  }

  const mergeSource = detail?.mergeable !== undefined || detail?.mergeStateStatus !== undefined
    ? detail
    : probe;
  const headSha = detail?.headSha ?? probe.headSha;
  const baseRefName = detail?.baseRefName ?? probe.baseRefName ?? null;

  let hasRebaseNeeded = false;
  let nextLastRebaseNotifiedHeadSha = babysitState.lastRebaseNotifiedHeadSha;

  if (isPrConflicting(mergeSource)) {
    const conflictKey = headSha ?? "unknown-head";
    if (babysitState.lastRebaseNotifiedHeadSha !== conflictKey) {
      hasRebaseNeeded = true;
      nextLastRebaseNotifiedHeadSha = conflictKey;
    }
  } else if (isPrCleanlyMergeable(mergeSource)) {
    nextLastRebaseNotifiedHeadSha = null;
  }

  const message = formatBabysitMessage({
    target,
    baseRefName,
    reviews: freshReviews,
    comments: freshComments,
    needsRebase: hasRebaseNeeded,
  });

  const boundedDeliveredIds =
    nextDeliveredIds.length > MAX_DELIVERED_IDS
      ? nextDeliveredIds.slice(nextDeliveredIds.length - MAX_DELIVERED_IDS)
      : nextDeliveredIds;

  const nextState: WorkspaceBabysitState = {
    targetKey,
    lastReviewAt: nextLastReviewAt,
    lastCommentAt: nextLastCommentAt,
    deliveredIds: boundedDeliveredIds,
    lastRebaseNotifiedHeadSha: nextLastRebaseNotifiedHeadSha,
  };

  return {
    message,
    nextState,
    stateChanged: !babysitStatesEqual(babysitState, nextState),
    hasReviewFeedback: freshReviews.length > 0 || freshComments.length > 0,
    hasRebaseNeeded,
  };
}

/**
 * Selects the primary active root agent belonging to a workspace so babysit can
 * feed review feedback / rebase notices directly into its thread.
 */
export function findPrimaryWorkspaceAgent(
  entries: PaseoActiveAgentEntries,
  workspace: PaseoWorkspace,
): PaseoActiveAgentEntries[number]["agent"] | null {
  const cwd = workspace.workspaceDirectory ?? workspace.projectRootPath;
  const matching = entries
    .map((entry) => entry.agent)
    .filter((agent) => {
      if (agent.background || agent.archivedAt != null) return false;
      if (agent.status === "closed" || agent.status === "initializing") return false;
      const agentWsId = (agent as { workspaceId?: string | null }).workspaceId ?? null;
      return agentWsId ? agentWsId === workspace.id : agent.cwd === cwd;
    })
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  return matching.find((agent) => !agent.labels?.["paseo.parent-agent-id"]) ?? matching[0] ?? null;
}

export function isPrTargetUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  return parseGitHubUrl(url)?.kind === "pr";
}
