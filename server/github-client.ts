import type { ChecksState, GitHubTarget } from "../shared/metadata";
import type { SidebarHostValues } from "../shared/settings";
import type { GitHubAuthStore } from "./github-auth";
import {
  gqlPositiveInt,
  gqlStr,
  normalizeReviewDecision,
  normalizeRollupState,
  runGraphQL,
  runRepoGroupedGraphQLBatch,
  safeOptionalUrl,
  type GitHubRateLimitInfo,
  type GraphQLCallResult,
} from "./github-graphql";

export {
  BranchPrResolver,
  extractCheckoutGitHubRemotes,
  selectPreferredBranchPr,
  type BranchPrCandidate,
} from "./branch-pr-resolver";
export {
  normalizeReviewDecision,
  normalizeRollupState,
  type GitHubRateLimitInfo,
  type GraphQLCallResult,
} from "./github-graphql";

export type MergeableState = "MERGEABLE" | "CONFLICTING" | "UNKNOWN";

export interface TargetProbeSnapshot {
  readonly target: GitHubTarget;
  readonly state: string;
  readonly isDraft: boolean;
  readonly updatedAt: string | null;
  readonly mergedAt?: string | null;
  readonly closedAt?: string | null;
  readonly headSha: string | null;
  readonly commentsCount: number;
  readonly reviewsCount: number;
  readonly reviewThreadsCount: number;
  readonly checksState: ChecksState | null;
  readonly reviewDecision?: "approved" | "changes_requested" | "pending" | null;
  readonly mergeable?: MergeableState | null;
  readonly mergeStateStatus?: string | null;
  readonly baseRefName?: string | null;
}

export interface GitHubActivityActor {
  readonly login: string | null;
  readonly isBot: boolean;
  readonly email: string | null;
}

export interface GitHubCommentEvent {
  readonly id: string;
  readonly createdAt: string;
  readonly url: string | null;
  readonly actor: GitHubActivityActor;
  readonly body?: string | null;
  readonly path?: string | null;
  readonly line?: number | null;
  readonly diffHunk?: string | null;
  readonly isReviewThreadComment?: boolean;
  readonly isResolved?: boolean;
  readonly reviewSubmittedAt?: string | null;
}

export interface GitHubReviewEvent {
  readonly id: string;
  readonly state: string;
  readonly submittedAt: string;
  readonly url: string | null;
  readonly actor: GitHubActivityActor;
  readonly body?: string | null;
}

export interface GitHubCommitEvent {
  readonly oid: string;
  readonly committedDate: string;
  readonly url: string | null;
  readonly actor: GitHubActivityActor;
}

export interface TargetDetailSnapshot {
  readonly target: GitHubTarget;
  readonly state: string;
  readonly isDraft: boolean;
  readonly updatedAt: string | null;
  readonly mergedAt?: string | null;
  readonly closedAt?: string | null;
  readonly headSha: string | null;
  readonly headRefName?: string | null;
  readonly baseRefName?: string | null;
  readonly mergeable?: MergeableState | null;
  readonly mergeStateStatus?: string | null;
  readonly checksState: ChecksState | null;
  readonly reviewDecision: "approved" | "changes_requested" | "pending" | null;
  readonly comments: ReadonlyArray<GitHubCommentEvent>;
  readonly reviews: ReadonlyArray<GitHubReviewEvent>;
  readonly commits: ReadonlyArray<GitHubCommitEvent>;
}

export interface ProbeTargetItem {
  readonly key: string;
  readonly target: GitHubTarget;
  readonly includeChecks: boolean;
  readonly includeComments?: boolean;
  readonly includeReviews?: boolean;
  readonly includeHeadSha?: boolean;
  readonly includeReviewDecision?: boolean;
  readonly includeMergeable?: boolean;
}

export interface TargetDetailFetchOptions {
  readonly includeChecks: boolean;
  readonly includeComments?: boolean;
  readonly includeReviews?: boolean;
  readonly includeReviewThreads?: boolean;
  readonly includeCommits?: boolean;
  readonly includeBodies?: boolean;
  readonly includeMergeable?: boolean;
}

export interface DetailTargetBatchItem {
  readonly key: string;
  readonly target: GitHubTarget;
  readonly options: TargetDetailFetchOptions;
}

export interface PrMergeInfo {
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly headRefName: string | null;
  readonly baseRefName: string | null;
  readonly headRefOid: string | null;
}

export interface PrMergeInfoBatchItem {
  readonly key: string;
  readonly target: Pick<GitHubTarget, "host" | "owner" | "repo" | "number">;
}

function normalizeMergeableState(value: unknown): MergeableState | null {
  if (typeof value !== "string") return null;
  const upper = value.toUpperCase();
  if (upper === "MERGEABLE" || upper === "CONFLICTING" || upper === "UNKNOWN") {
    return upper;
  }
  return null;
}

function parseActor(raw: unknown): GitHubActivityActor {
  if (!raw || typeof raw !== "object") {
    return { login: null, isBot: false, email: null };
  }
  const obj = raw as {
    __typename?: string;
    login?: string;
    email?: string | null;
    user?: { __typename?: string; login?: string } | null;
  };
  const login = obj.user?.login ?? obj.login ?? null;
  const typeName = obj.user?.__typename ?? obj.__typename;
  const isBot = typeName === "Bot" || (login !== null && login.toLowerCase().endsWith("[bot]"));
  const email =
    typeof obj.email === "string" && obj.email.trim() ? obj.email.trim().toLowerCase() : null;
  return { login, isBot, email };
}

function parseProbeNode(
  target: GitHubTarget,
  node: Record<string, unknown>,
): TargetProbeSnapshot {
  if (target.kind === "issue") {
    return {
      target,
      state: String(node.state ?? "OPEN").toUpperCase(),
      isDraft: false,
      updatedAt: typeof node.updatedAt === "string" ? node.updatedAt : null,
      headSha: null,
      commentsCount: Number(
        (node.comments as { totalCount?: number } | undefined)?.totalCount ?? 0,
      ),
      reviewsCount: 0,
      reviewThreadsCount: 0,
      checksState: null,
    };
  }

  const commitNodes = (
    node.commits as
      | { nodes?: Array<{ commit?: { statusCheckRollup?: { state?: string } | null } }> }
      | undefined
  )?.nodes;
  const rollupState = commitNodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
  return {
    target,
    state: String(node.state ?? "OPEN").toUpperCase(),
    isDraft: Boolean(node.isDraft),
    updatedAt: typeof node.updatedAt === "string" ? node.updatedAt : null,
    mergedAt: typeof node.mergedAt === "string" ? node.mergedAt : null,
    closedAt: typeof node.closedAt === "string" ? node.closedAt : null,
    headSha: typeof node.headRefOid === "string" ? node.headRefOid : null,
    commentsCount: Number((node.comments as { totalCount?: number } | undefined)?.totalCount ?? 0),
    reviewsCount: Number((node.reviews as { totalCount?: number } | undefined)?.totalCount ?? 0),
    reviewThreadsCount: Number(
      (node.reviewThreads as { totalCount?: number } | undefined)?.totalCount ?? 0,
    ),
    checksState: normalizeRollupState(rollupState),
    reviewDecision: normalizeReviewDecision(
      typeof node.reviewDecision === "string" ? node.reviewDecision : null,
    ),
    ...(node.mergeable !== undefined ? { mergeable: normalizeMergeableState(node.mergeable) } : {}),
    ...(typeof node.mergeStateStatus === "string"
      ? { mergeStateStatus: node.mergeStateStatus.toUpperCase() }
      : {}),
    ...(typeof node.baseRefName === "string" ? { baseRefName: node.baseRefName } : {}),
  };
}

/**
 * Stage 1 cheap probe: groups targets by repository inside chunks of up to 40
 * targets per GraphQL call and requests only the scalar/totalCount fields
 * actually required by each target's active triggers.
 */
export async function probeTargetsBatch(
  host: string,
  items: ReadonlyArray<ProbeTargetItem>,
  authStore: GitHubAuthStore,
  settings: SidebarHostValues,
): Promise<{
  readonly snapshots: Map<string, TargetProbeSnapshot>;
  readonly missingKeys: Set<string>;
  readonly rateLimit: GitHubRateLimitInfo | null;
  readonly retryAfterSeconds: number | null;
  readonly error: string | null;
}> {
  return runRepoGroupedGraphQLBatch<ProbeTargetItem, TargetProbeSnapshot>({
    host,
    items,
    chunkSize: 40,
    concurrency: 3,
    aliasPrefix: "t",
    authStore,
    settings,
    defaultError: "GitHub probe failed",
    buildMemberSelection: (alias, item) => {
      const number = gqlPositiveInt(item.target.number);
      if (item.target.kind === "issue") {
        const fields = ["state", "updatedAt"];
        if (item.includeComments !== false) fields.push("comments { totalCount }");
        return `    ${alias}: issue(number: ${number}) {\n      ${fields.join("\n      ")}\n    }`;
      }
      const fields = ["state", "isDraft", "updatedAt", "mergedAt", "closedAt"];
      if (item.includeReviewDecision !== false) fields.push("reviewDecision");
      if (item.includeHeadSha !== false) fields.push("headRefOid");
      if (item.includeMergeable) {
        fields.push("mergeable", "mergeStateStatus", "baseRefName");
      }
      if (item.includeComments !== false) {
        fields.push("comments { totalCount }");
        fields.push("reviewThreads { totalCount }");
      }
      if (item.includeReviews !== false) fields.push("reviews { totalCount }");
      if (item.includeChecks) {
        fields.push("commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }");
      }
      return `    ${alias}: pullRequest(number: ${number}) {\n      ${fields.join("\n      ")}\n    }`;
    },
    extractMemberNode: (data, repoNode, alias, item) => {
      if (repoNode) return repoNode[alias];
      // Legacy test-mock fallback (`{ t0: { pullRequest | issue } }`).
      const legacyNode = data[alias] as
        | { pullRequest?: Record<string, unknown> | null; issue?: Record<string, unknown> | null }
        | null
        | undefined;
      return item.target.kind === "issue" ? legacyNode?.issue : legacyNode?.pullRequest;
    },
    parseMemberNode: (item, node) => parseProbeNode(item.target, node),
  });
}

function buildTargetDetailSelection(
  alias: string | null,
  target: GitHubTarget,
  options: TargetDetailFetchOptions,
): string {
  const number = gqlPositiveInt(target.number);
  const includeComments = options.includeComments !== false;
  const includeReviews = options.includeReviews !== false;
  const includeReviewThreads = options.includeReviewThreads !== false;
  const includeCommits = options.includeCommits !== false;
  const prefix = alias ? `${alias}: ` : "";

  if (target.kind === "issue") {
    const fields = ["state", "updatedAt"];
    if (includeComments) {
      fields.push(
        `comments(last: 10) {\n        nodes { id createdAt url author { __typename login } }\n      }`,
      );
    }
    return `    ${prefix}issue(number: ${number}) {\n      ${fields.join("\n      ")}\n    }`;
  }

  const sections: string[] = [
    "state",
    "isDraft",
    "updatedAt",
    "mergedAt",
    "closedAt",
    "headRefOid",
    "reviewDecision",
  ];
  if (options.includeMergeable) {
    sections.push("mergeable", "mergeStateStatus", "baseRefName", "headRefName");
  }
  if (includeCommits) {
    sections.push(`commits(last: 5) {
        nodes {
          url
          commit {
            oid
            committedDate
            author { email user { __typename login } }
          }
        }
      }`);
  }
  // Only the head commit's check rollup is used; selecting it on every
  // fetched commit makes GitHub compute (and send) up to five rollups.
  if (includeCommits && options.includeChecks) {
    sections.push(`latestCommit: commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup { state }
          }
        }
      }`);
  } else if (options.includeChecks) {
    sections.push(`commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup { state }
          }
        }
      }`);
  }
  if (includeComments) {
    const commentFields = options.includeBodies
      ? "id body createdAt url author { __typename login }"
      : "id createdAt url author { __typename login }";
    sections.push(`comments(last: 10) {
        nodes { ${commentFields} }
      }`);
  }
  if (includeReviews) {
    const reviewFields = options.includeBodies
      ? "id state body submittedAt url author { __typename login }"
      : "id state submittedAt url author { __typename login }";
    sections.push(`reviews(last: 10) {
        nodes { ${reviewFields} }
      }`);
  }
  if (includeReviewThreads) {
    if (options.includeBodies) {
      sections.push(`reviewThreads(last: 15) {
        nodes {
          isResolved
          path
          line
          originalLine
          comments(last: 10) {
            nodes { id body createdAt url diffHunk author { __typename login } pullRequestReview { submittedAt } }
          }
        }
      }`);
    } else {
      sections.push(`reviewThreads(last: 15) {
        nodes {
          comments(last: 5) {
            nodes { id createdAt url author { __typename login } }
          }
        }
      }`);
    }
  }
  return `    ${prefix}pullRequest(number: ${number}) {\n      ${sections.join("\n      ")}\n    }`;
}

function parseTargetDetailNode(
  target: GitHubTarget,
  node: Record<string, unknown>,
): TargetDetailSnapshot {
  if (target.kind === "issue") {
    const rawComments =
      (node.comments as { nodes?: Array<Record<string, unknown>> } | undefined)?.nodes ?? [];
    const comments: GitHubCommentEvent[] = rawComments
      .filter((c) => typeof c.id === "string" && typeof c.createdAt === "string")
      .map((c) => ({
        id: String(c.id),
        createdAt: String(c.createdAt),
        url: safeOptionalUrl(c.url),
        actor: parseActor(c.author),
      }));
    return {
      target,
      state: String(node.state ?? "OPEN").toUpperCase(),
      isDraft: false,
      updatedAt: typeof node.updatedAt === "string" ? node.updatedAt : null,
      headSha: null,
      checksState: null,
      reviewDecision: null,
      comments,
      reviews: [],
      commits: [],
    };
  }

  const comments: GitHubCommentEvent[] = [];
  const rawIssueComments =
    (node.comments as { nodes?: Array<Record<string, unknown>> } | undefined)?.nodes ?? [];
  for (const c of rawIssueComments) {
    if (typeof c.id === "string" && typeof c.createdAt === "string") {
      comments.push({
        id: c.id,
        createdAt: c.createdAt,
        url: safeOptionalUrl(c.url),
        actor: parseActor(c.author),
        ...(typeof c.body === "string" ? { body: c.body } : {}),
        isReviewThreadComment: false,
      });
    }
  }
  const rawThreads =
    (
      node.reviewThreads as
        | {
            nodes?: Array<{
              isResolved?: unknown;
              path?: unknown;
              line?: unknown;
              originalLine?: unknown;
              comments?: { nodes?: Array<Record<string, unknown>> };
            }>;
          }
        | undefined
    )?.nodes ?? [];
  for (const thread of rawThreads) {
    const threadComments = thread.comments?.nodes ?? [];
    const threadPath = typeof thread.path === "string" ? thread.path : null;
    const threadLine =
      typeof thread.line === "number"
        ? thread.line
        : typeof thread.originalLine === "number"
          ? thread.originalLine
          : null;
    const threadResolved = typeof thread.isResolved === "boolean" ? thread.isResolved : undefined;
    for (const c of threadComments) {
      if (typeof c.id === "string" && typeof c.createdAt === "string") {
        const reviewObj =
          c.pullRequestReview && typeof c.pullRequestReview === "object"
            ? (c.pullRequestReview as { submittedAt?: unknown })
            : null;
        const reviewSubmittedAt =
          typeof reviewObj?.submittedAt === "string" ? reviewObj.submittedAt : null;
        comments.push({
          id: c.id,
          createdAt: c.createdAt,
          url: safeOptionalUrl(c.url),
          actor: parseActor(c.author),
          ...(typeof c.body === "string" ? { body: c.body } : {}),
          ...(threadPath !== null ? { path: threadPath } : {}),
          ...(threadLine !== null ? { line: threadLine } : {}),
          ...(typeof c.diffHunk === "string" ? { diffHunk: c.diffHunk } : {}),
          isReviewThreadComment: true,
          ...(threadResolved !== undefined ? { isResolved: threadResolved } : {}),
          ...(reviewSubmittedAt !== null ? { reviewSubmittedAt } : {}),
        });
      }
    }
  }

  const rawReviews =
    (node.reviews as { nodes?: Array<Record<string, unknown>> } | undefined)?.nodes ?? [];
  const reviews: GitHubReviewEvent[] = rawReviews
    .filter((r) => typeof r.id === "string" && typeof r.submittedAt === "string")
    .map((r) => ({
      id: String(r.id),
      state: String(r.state ?? "COMMENTED").toUpperCase(),
      submittedAt: String(r.submittedAt),
      url: safeOptionalUrl(r.url),
      actor: parseActor(r.author),
      ...(typeof r.body === "string" ? { body: r.body } : {}),
    }));

  const rawCommits =
    (
      node.commits as
        | {
            nodes?: Array<{
              url?: string;
              commit?: {
                oid?: string;
                committedDate?: string;
                author?: unknown;
                statusCheckRollup?: { state?: string } | null;
              };
            }>;
          }
        | undefined
    )?.nodes ?? [];

  const commits: GitHubCommitEvent[] = [];
  let checksState: ChecksState | null = null;
  const latestRollup = (
    node.latestCommit as
      | { nodes?: Array<{ commit?: { statusCheckRollup?: { state?: string } | null } }> }
      | undefined
  )?.nodes?.at(-1)?.commit?.statusCheckRollup?.state;
  for (const commitEdge of rawCommits) {
    const commit = commitEdge.commit;
    if (!commit) continue;
    if (commit.statusCheckRollup?.state) {
      checksState = normalizeRollupState(commit.statusCheckRollup.state);
    }
    if (!commit.oid || !commit.committedDate) continue;
    commits.push({
      oid: commit.oid,
      committedDate: commit.committedDate,
      url: safeOptionalUrl(commitEdge.url),
      actor: parseActor(commit.author),
    });
  }
  if (latestRollup) checksState = normalizeRollupState(latestRollup);

  return {
    target,
    state: String(node.state ?? "OPEN").toUpperCase(),
    isDraft: Boolean(node.isDraft),
    updatedAt: typeof node.updatedAt === "string" ? node.updatedAt : null,
    mergedAt: typeof node.mergedAt === "string" ? node.mergedAt : null,
    closedAt: typeof node.closedAt === "string" ? node.closedAt : null,
    headSha: typeof node.headRefOid === "string" ? node.headRefOid : null,
    headRefName: typeof node.headRefName === "string" ? node.headRefName : null,
    baseRefName: typeof node.baseRefName === "string" ? node.baseRefName : null,
    ...(node.mergeable !== undefined ? { mergeable: normalizeMergeableState(node.mergeable) } : {}),
    ...(typeof node.mergeStateStatus === "string"
      ? { mergeStateStatus: node.mergeStateStatus.toUpperCase() }
      : {}),
    checksState,
    reviewDecision: normalizeReviewDecision(
      typeof node.reviewDecision === "string" ? node.reviewDecision : null,
    ),
    comments,
    reviews,
    commits,
  };
}

/**
 * Stage 2 single-target detail fetch (used by explicit "Check now" requests).
 */
export async function fetchTargetDetail(
  target: GitHubTarget,
  options: TargetDetailFetchOptions,
  authStore: GitHubAuthStore,
  settings: SidebarHostValues,
): Promise<GraphQLCallResult<TargetDetailSnapshot>> {
  const { host, owner, repo, kind } = target;
  const number = gqlPositiveInt(target.number);
  const selection = buildTargetDetailSelection(null, target, options);
  const query = `query {\n  rateLimit { remaining resetAt }\n  repository(owner: ${gqlStr(owner)}, name: ${gqlStr(repo)}) {\n${selection}\n  }\n}`;

  const result = await runGraphQL(host, query, authStore, settings);
  if (result.error || !result.data) {
    return {
      data: null,
      rateLimit: result.rateLimit,
      retryAfterSeconds: result.retryAfterSeconds,
      error: result.error ?? "Failed to fetch GitHub target detail",
    };
  }

  const repoNode = result.data.repository as
    | { pullRequest?: Record<string, unknown> | null; issue?: Record<string, unknown> | null }
    | null
    | undefined;
  const node = kind === "issue" ? repoNode?.issue : repoNode?.pullRequest;
  if (!node) {
    return {
      data: null,
      rateLimit: result.rateLimit,
      retryAfterSeconds: result.retryAfterSeconds,
      error: `${kind === "issue" ? "Issue" : "PR"} #${number} not found in ${owner}/${repo}`,
    };
  }

  return {
    data: parseTargetDetailNode(target, node),
    rateLimit: result.rateLimit,
    retryAfterSeconds: result.retryAfterSeconds,
    error: null,
  };
}

/**
 * Stage 2 batched detail fetch: groups targets by repository inside chunks of
 * up to 10 targets per GraphQL call, requesting only the changed connections
 * per target and optionally piggybacking `viewer { login }` on the first chunk.
 */
export async function fetchTargetsDetailBatch(
  host: string,
  items: ReadonlyArray<DetailTargetBatchItem>,
  authStore: GitHubAuthStore,
  settings: SidebarHostValues,
  options?: { readonly includeViewerLogin?: boolean },
): Promise<{
  readonly snapshots: Map<string, TargetDetailSnapshot>;
  readonly missingKeys: Set<string>;
  readonly viewerLogin: string | null;
  readonly rateLimit: GitHubRateLimitInfo | null;
  readonly retryAfterSeconds: number | null;
  readonly error: string | null;
}> {
  let viewerLogin: string | null = null;
  const batch = await runRepoGroupedGraphQLBatch<DetailTargetBatchItem, TargetDetailSnapshot>({
    host,
    items,
    chunkSize: 10,
    concurrency: 3,
    aliasPrefix: "d",
    authStore,
    settings,
    defaultError: "Failed to fetch GitHub target detail batch",
    extraRootFields: (chunkIndex) =>
      options?.includeViewerLogin && chunkIndex === 0 ? ["viewer { login }"] : [],
    buildMemberSelection: (alias, item) =>
      buildTargetDetailSelection(alias, item.target, item.options),
    onChunkData: (data, chunkIndex) => {
      if (options?.includeViewerLogin && chunkIndex === 0) {
        const rawViewer = data.viewer as { login?: string } | null | undefined;
        if (typeof rawViewer?.login === "string" && rawViewer.login.trim()) {
          viewerLogin = rawViewer.login.trim().toLowerCase();
          authStore.setCachedSelfLogin(host, viewerLogin);
        }
      }
    },
    parseMemberNode: (item, node) => parseTargetDetailNode(item.target, node),
  });

  return {
    ...batch,
    viewerLogin,
  };
}

function parsePrMergeInfoNode(node: Record<string, unknown>): PrMergeInfo | null {
  const state = String(node.state ?? "").toUpperCase();
  if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") return null;
  return {
    state,
    headRefName: typeof node.headRefName === "string" ? node.headRefName : null,
    baseRefName: typeof node.baseRefName === "string" ? node.baseRefName : null,
    headRefOid: typeof node.headRefOid === "string" ? node.headRefOid : null,
  };
}

/**
 * Batched repo-grouped lookup of PR merge state and head/base refs,
 * used by worktree auto-archive to verify multiple settled PRs in one call.
 */
export async function fetchPrMergeInfoBatch(
  host: string,
  items: ReadonlyArray<PrMergeInfoBatchItem>,
  authStore: GitHubAuthStore,
  settings: SidebarHostValues,
): Promise<{
  readonly snapshots: Map<string, PrMergeInfo>;
  readonly rateLimit: GitHubRateLimitInfo | null;
  readonly retryAfterSeconds: number | null;
  readonly error: string | null;
}> {
  const batch = await runRepoGroupedGraphQLBatch<PrMergeInfoBatchItem, PrMergeInfo>({
    host,
    items,
    chunkSize: 40,
    concurrency: 3,
    aliasPrefix: "m",
    authStore,
    settings,
    defaultError: "Failed to fetch PR merge info batch",
    buildMemberSelection: (alias, item) => {
      const number = gqlPositiveInt(item.target.number);
      return `    ${alias}: pullRequest(number: ${number}) {\n      state\n      headRefName\n      baseRefName\n      headRefOid\n    }`;
    },
    extractMemberNode: (data, repoNode, alias, _item, chunkLength) => {
      if (repoNode) return repoNode[alias];
      if (chunkLength === 1) {
        const legacyRepo = data.repository as { pullRequest?: Record<string, unknown> | null } | undefined;
        return legacyRepo?.pullRequest;
      }
      return undefined;
    },
    parseMemberNode: (_item, node) => parsePrMergeInfoNode(node),
  });

  return {
    snapshots: batch.snapshots,
    rateLimit: batch.rateLimit,
    retryAfterSeconds: batch.retryAfterSeconds,
    error: batch.error,
  };
}

/**
 * Lightweight fresh lookup of a pull request's merge state and head/base refs,
 * used by worktree auto-archive to verify squash/rebase merges by exact HEAD SHA.
 */
export async function fetchPrMergeInfo(
  target: Pick<GitHubTarget, "host" | "owner" | "repo" | "number">,
  authStore: GitHubAuthStore,
  settings: SidebarHostValues,
): Promise<PrMergeInfo | null> {
  const number = gqlPositiveInt(target.number);
  const query = `query {
  rateLimit { remaining resetAt }
  repository(owner: ${gqlStr(target.owner)}, name: ${gqlStr(target.repo)}) {
    pullRequest(number: ${number}) {
      state
      headRefName
      baseRefName
      headRefOid
    }
  }
}`;
  const result = await runGraphQL(target.host, query, authStore, settings);
  if (result.error || !result.data) return null;
  const repoNode = result.data.repository as
    | { pullRequest?: Record<string, unknown> | null }
    | null
    | undefined;
  const pr = repoNode?.pullRequest;
  if (!pr) return null;
  return parsePrMergeInfoNode(pr);
}
