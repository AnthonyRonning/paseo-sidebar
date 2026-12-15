import { execCommand } from "@getpaseo/plugin/server";
import { parseGitHubRemoteUrl } from "../shared/github-url";
import type { ChecksState } from "../shared/metadata";
import type { SidebarHostValues } from "../shared/settings";
import { setBoundedTimedMapEntry } from "./async-utils";
import type { GitHubAuthStore } from "./github-auth";
import {
  gqlStr,
  normalizeReviewDecision,
  normalizeRollupState,
  runGraphQL,
  safeOptionalUrl,
} from "./github-graphql";

export interface BranchPrCandidate {
  readonly number: number;
  readonly url: string;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly isDraft: boolean;
  readonly updatedAt: string;
  readonly headRefOid: string | null;
  readonly headRefName?: string | null;
  readonly baseRefName?: string | null;
  readonly headRepositoryOwner: string | null;
  readonly checksState: ChecksState | null;
  readonly reviewDecision: "approved" | "changes_requested" | "pending" | null;
}

/**
 * Pure selector implementing the getpaseo/paseo#11644 fix:
 * Prefer an OPEN PR across checkout-owned head owners (primary remote owner,
 * base repo owner, and other configured non-ephemeral remotes on the same host)
 * so a closed fork-head PR never masks an open upstream-head PR (or vice versa).
 * Keeps primary-owner precedence when multiple owners have an OPEN PR, and
 * ignores unrelated strangers' forks.
 */
export function selectPreferredBranchPr(
  candidates: ReadonlyArray<BranchPrCandidate>,
  options: {
    readonly primaryOwner: string | null;
    readonly allowedOwners: ReadonlySet<string>;
  },
): BranchPrCandidate | null {
  const primary = options.primaryOwner?.toLowerCase() ?? null;
  const eligible = candidates.filter((candidate) => {
    const owner = candidate.headRepositoryOwner?.toLowerCase() ?? null;
    if (!owner) return false;
    return options.allowedOwners.has(owner);
  });
  if (eligible.length === 0) return null;

  const byRecency = (a: BranchPrCandidate, b: BranchPrCandidate) =>
    Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.number - a.number;

  const openCandidates = eligible.filter((c) => c.state === "OPEN");
  if (openCandidates.length > 0) {
    if (primary) {
      const primaryOpen = openCandidates
        .filter((c) => c.headRepositoryOwner?.toLowerCase() === primary)
        .sort(byRecency);
      if (primaryOpen[0]) return primaryOpen[0];
    }
    return openCandidates.sort(byRecency)[0] ?? null;
  }

  // No open PRs: prefer primary owner's most recent merged/closed PR, else any allowed owner's.
  if (primary) {
    const primaryClosed = eligible
      .filter((c) => c.headRepositoryOwner?.toLowerCase() === primary)
      .sort(byRecency);
    if (primaryClosed[0]) return primaryClosed[0];
  }
  return eligible.sort(byRecency)[0] ?? null;
}

/**
 * Parse `git remote -v` output and return all non-ephemeral remote owners on `targetHost`,
 * ignoring Paseo's temporary `paseo-pr-*` review remotes.
 */
export function extractCheckoutGitHubRemotes(
  gitRemoteOutput: string,
  targetHost: string,
): {
  readonly remotes: Map<string, { readonly host: string; readonly owner: string; readonly repo: string }>;
  readonly allowedOwners: Set<string>;
} {
  const normalizedHost = targetHost.toLowerCase().replace(/\.$/, "");
  const remotes = new Map<string, { host: string; owner: string; repo: string }>();
  const allowedOwners = new Set<string>();

  for (const line of gitRemoteOutput.split(/\r?\n/)) {
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(line.trim());
    if (!match) continue;
    const [, remoteName, remoteUrl] = match;
    if (!remoteName || !remoteUrl) continue;
    if (remoteName.startsWith("paseo-pr-")) continue;
    const parsed = parseGitHubRemoteUrl(remoteUrl);
    if (!parsed || parsed.host !== normalizedHost) continue;
    if (!remotes.has(remoteName)) {
      remotes.set(remoteName, parsed);
    }
    allowedOwners.add(parsed.owner);
  }

  return { remotes, allowedOwners };
}

interface BranchLookupCacheEntry {
  readonly resolvedAtMs: number;
  readonly pr: BranchPrCandidate | null;
}

interface CheckoutRemotesCacheEntry {
  readonly resolvedAtMs: number;
  readonly primaryOwner: string;
  readonly allowedOwners: ReadonlySet<string>;
}

const BRANCH_LOOKUP_CACHE_TTL_MS = 10 * 60_000;
const MAX_BRANCH_CACHE_ENTRIES = 128;

export interface BranchPrLookupInput {
  readonly workspaceId: string;
  readonly cwd: string;
  readonly branch: string;
  readonly host: string;
  readonly baseOwner: string;
  readonly baseRepo: string;
  readonly closedPrNumber?: number | null;
  readonly forceRefresh?: boolean;
  /**
   * Select each open PR's CI rollup (default true). Callers that only need
   * merge state can skip it; those results stay out of the shared cache.
   */
  readonly includeChecks?: boolean;
  readonly authStore: GitHubAuthStore;
  readonly settings: SidebarHostValues;
  readonly nowMs?: number;
}

export interface BranchPrLookupResult {
  readonly pr: BranchPrCandidate | null;
  /** True when the GitHub request failed, as opposed to finding no PR. */
  readonly failed: boolean;
}

export class BranchPrResolver {
  private readonly cache = new Map<string, BranchLookupCacheEntry>();
  private readonly inFlight = new Map<string, Promise<BranchPrLookupResult>>();
  private readonly remotesCache = new Map<string, CheckoutRemotesCacheEntry>();

  clearForWorkspace(workspaceId: string): void {
    const prefix = `${workspaceId}:`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
    for (const key of this.inFlight.keys()) {
      if (key.startsWith(prefix)) this.inFlight.delete(key);
    }
  }

  private async resolveCheckoutOwners(
    cwd: string,
    host: string,
    baseOwner: string,
    nowMs: number,
  ): Promise<{ readonly primaryOwner: string; readonly allowedOwners: ReadonlySet<string> }> {
    const normalizedBase = baseOwner.toLowerCase();
    const remotesKey = `${cwd}:${host.toLowerCase()}:${normalizedBase}`;
    const cached = this.remotesCache.get(remotesKey);
    if (cached && nowMs - cached.resolvedAtMs < BRANCH_LOOKUP_CACHE_TTL_MS) {
      return cached;
    }

    const allowedOwners = new Set<string>([normalizedBase]);
    let primaryOwner = normalizedBase;
    try {
      const { stdout } = await execCommand("git", ["remote", "-v"], {
        cwd,
        timeout: 5_000,
      });
      const { remotes, allowedOwners: remoteOwners } = extractCheckoutGitHubRemotes(stdout, host);
      for (const owner of remoteOwners) allowedOwners.add(owner);
      primaryOwner = remotes.get("origin")?.owner ?? normalizedBase;
    } catch {
      primaryOwner = normalizedBase;
    }

    const entry: CheckoutRemotesCacheEntry = {
      resolvedAtMs: nowMs,
      primaryOwner,
      allowedOwners,
    };
    setBoundedTimedMapEntry(
      this.remotesCache,
      remotesKey,
      entry,
      nowMs,
      BRANCH_LOOKUP_CACHE_TTL_MS,
      MAX_BRANCH_CACHE_ENTRIES,
    );
    return entry;
  }

  /**
   * Look up the preferred PR for a branch on the base repository, guarding against #11644.
   * Queries OPEN PRs separately from CLOSED/MERGED PRs before slicing so closed attempts
   * can never push an open PR out of the window.
   */
  async resolvePreferredPr(input: BranchPrLookupInput): Promise<BranchPrCandidate | null> {
    return (await this.lookupPreferredPr(input)).pr;
  }

  /** Like `resolvePreferredPr`, but tells a failed request apart from "no PR". */
  async lookupPreferredPr(input: BranchPrLookupInput): Promise<BranchPrLookupResult> {
    const nowMs = input.nowMs ?? Date.now();
    const includeChecks = input.includeChecks !== false;
    const cacheKey = `${input.workspaceId}:${input.branch}:${input.closedPrNumber ?? "none"}${includeChecks ? "" : ":nochecks"}`;
    const cached = this.cache.get(cacheKey);
    if (!input.forceRefresh && cached && nowMs - cached.resolvedAtMs < BRANCH_LOOKUP_CACHE_TTL_MS) {
      return { pr: cached.pr, failed: false };
    }

    const existing = this.inFlight.get(cacheKey);
    if (existing) {
      return existing;
    }

    const promise = this.fetchPreferredPr(input, includeChecks, cacheKey, nowMs).finally(() => {
      if (this.inFlight.get(cacheKey) === promise) {
        this.inFlight.delete(cacheKey);
      }
    });
    this.inFlight.set(cacheKey, promise);
    return promise;
  }

  private async fetchPreferredPr(
    input: BranchPrLookupInput,
    includeChecks: boolean,
    cacheKey: string,
    nowMs: number,
  ): Promise<BranchPrLookupResult> {
    const { primaryOwner, allowedOwners } = await this.resolveCheckoutOwners(
      input.cwd,
      input.host,
      input.baseOwner,
      nowMs,
    );

    const openPrFields = `number url state isDraft updatedAt headRefOid headRefName baseRefName reviewDecision headRepositoryOwner { login }${includeChecks ? " commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }" : ""}`;
    const closedPrFields = `number url state isDraft updatedAt headRefOid headRefName baseRefName headRepositoryOwner { login }`;
    const query = `query {
rateLimit { remaining resetAt }
repository(owner: ${gqlStr(input.baseOwner)}, name: ${gqlStr(input.baseRepo)}) {
  openPrs: pullRequests(headRefName: ${gqlStr(input.branch)}, states: [OPEN], last: 20) {
    nodes { ${openPrFields} }
  }
  closedPrs: pullRequests(headRefName: ${gqlStr(input.branch)}, states: [MERGED, CLOSED], last: 5) {
    nodes { ${closedPrFields} }
  }
}
}`;

    const result = await runGraphQL(input.host, query, input.authStore, input.settings);
    if (result.error || !result.data) {
      return { pr: null, failed: true };
    }

    const repoNode = result.data.repository as
      | {
          openPrs?: { nodes?: Array<Record<string, unknown>> };
          closedPrs?: { nodes?: Array<Record<string, unknown>> };
        }
      | null
      | undefined;

    const rawNodes = [
      ...(repoNode?.openPrs?.nodes ?? []),
      ...(repoNode?.closedPrs?.nodes ?? []),
    ];

    const candidates: BranchPrCandidate[] = [];
    for (const node of rawNodes) {
      const number = Number(node.number);
      const url = safeOptionalUrl(node.url);
      const state = String(node.state ?? "").toUpperCase();
      if (
        !Number.isInteger(number) ||
        number <= 0 ||
        !url ||
        (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED")
      ) {
        continue;
      }
      const commitNodes = (
        node.commits as
          | { nodes?: Array<{ commit?: { statusCheckRollup?: { state?: string } | null } }> }
          | undefined
      )?.nodes;
      const rollup = commitNodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
      const headOwner =
        (node.headRepositoryOwner as { login?: string } | null | undefined)?.login ?? null;
      candidates.push({
        number,
        url,
        state,
        isDraft: Boolean(node.isDraft),
        updatedAt: typeof node.updatedAt === "string" ? node.updatedAt : "",
        headRefOid: typeof node.headRefOid === "string" ? node.headRefOid : null,
        headRefName: typeof node.headRefName === "string" ? node.headRefName : null,
        baseRefName: typeof node.baseRefName === "string" ? node.baseRefName : null,
        headRepositoryOwner: headOwner,
        checksState: normalizeRollupState(rollup),
        reviewDecision: normalizeReviewDecision(
          typeof node.reviewDecision === "string" ? node.reviewDecision : null,
        ),
      });
    }

    const selected = selectPreferredBranchPr(candidates, { primaryOwner, allowedOwners });
    setBoundedTimedMapEntry(
      this.cache,
      cacheKey,
      { resolvedAtMs: nowMs, pr: selected },
      nowMs,
      BRANCH_LOOKUP_CACHE_TTL_MS,
      MAX_BRANCH_CACHE_ENTRIES,
    );
    return { pr: selected, failed: false };
  }
}
