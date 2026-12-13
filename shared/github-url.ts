export interface ParsedGitHubTarget {
  kind: "pr" | "issue";
  host: string;
  owner: string;
  repo: string;
  number: number;
  url: string;
}

export interface ParsedGitHubRemote {
  host: string;
  owner: string;
  repo: string;
}

const GITHUB_URL_RE =
  /^https:\/\/([a-z0-9.-]+)\/([a-z0-9_-]+)\/([a-z0-9_.-]+)\/(pull|issues)\/(\d+)\/?(?:[?#][^\s]*)?$/i;

const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const MAX_ISSUE_NUMBER = 2_147_483_647;

/**
 * Normalize and strictly validate a GitHub hostname (e.g. "github.com" or "ghe.example.com").
 * Accepts an optional `https://` prefix and trailing slash/dot, and rejects ports, paths,
 * userinfo, whitespace, leading hyphens, or single-label hostnames.
 */
export function normalizeGitHubHost(input: string): string | null {
  let candidate = input.trim().toLowerCase();
  if (!candidate) return null;
  if (candidate.startsWith("https://")) {
    candidate = candidate.slice("https://".length);
    if (candidate.endsWith("/")) {
      candidate = candidate.slice(0, -1);
    }
  }
  candidate = candidate.replace(/\.$/, "");
  if (candidate.length === 0 || candidate.length > 253) return null;
  return HOSTNAME_RE.test(candidate) ? candidate : null;
}

/**
 * Parse a GitHub pull request or issue URL into a normalized target.
 * Supports github.com as well as GitHub Enterprise hostnames.
 */
export function parseGitHubUrl(input: string): ParsedGitHubTarget | null {
  const match = GITHUB_URL_RE.exec(input.trim());
  if (!match) return null;
  const [, rawHost, rawOwner, rawRepo, rawSegment, rawNumber] = match;
  if (!rawHost || !rawOwner || !rawRepo || !rawSegment || !rawNumber) return null;

  const host = normalizeGitHubHost(rawHost);
  const owner = rawOwner.toLowerCase();
  const repo = rawRepo.toLowerCase();
  if (!host || repo === "." || repo === "..") return null;

  const number = Number(rawNumber);
  if (!Number.isInteger(number) || number < 1 || number > MAX_ISSUE_NUMBER) return null;

  const kind: "pr" | "issue" = rawSegment.toLowerCase() === "pull" ? "pr" : "issue";
  const segment = kind === "pr" ? "pull" : "issues";
  return {
    kind,
    host,
    owner,
    repo,
    number,
    url: `https://${host}/${owner}/${repo}/${segment}/${number}`,
  };
}

/**
 * Parse a git remote URL (HTTPS, ssh://, or SCP-style git@host:owner/repo.git)
 * into `{ host, owner, repo }`.
 */
export function parseGitHubRemoteUrl(remoteUrl: string): ParsedGitHubRemote | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  // SCP-style: git@github.com:owner/repo.git
  const scpMatch = /^(?:[^@\s]+@)?([a-z0-9.-]+):([a-z0-9_-]+)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
    trimmed,
  );
  if (scpMatch) {
    const [, rawHost, rawOwner, rawRepo] = scpMatch;
    const host = rawHost ? normalizeGitHubHost(rawHost) : null;
    if (host && rawOwner && rawRepo && rawRepo !== "." && rawRepo !== "..") {
      return {
        host,
        owner: rawOwner.toLowerCase(),
        repo: rawRepo.toLowerCase(),
      };
    }
  }

  // URL-style: https://github.com/owner/repo(.git) or ssh://git@github.com/owner/repo(.git)
  const urlMatch =
    /^(?:https?|ssh):\/\/(?:[^@/\s]+@)?([a-z0-9.-]+)(?::\d+)?\/([a-z0-9_-]+)\/([a-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
      trimmed,
    );
  if (urlMatch) {
    const [, rawHost, rawOwner, rawRepo] = urlMatch;
    const host = rawHost ? normalizeGitHubHost(rawHost) : null;
    if (host && rawOwner && rawRepo && rawRepo !== "." && rawRepo !== "..") {
      return {
        host,
        owner: rawOwner.toLowerCase(),
        repo: rawRepo.toLowerCase(),
      };
    }
  }

  return null;
}

export function formatGitHubTargetShort(target: Pick<ParsedGitHubTarget, "kind" | "number">): string {
  return target.kind === "pr" ? `PR #${target.number}` : `Issue #${target.number}`;
}

/**
 * Parse one or more GitHub PR/issue URLs separated by newlines, whitespace, or commas.
 * Deduplicates normalized targets while preserving order and reports any unparseable tokens.
 */
export function parseGitHubUrls(input: string): {
  readonly targets: ParsedGitHubTarget[];
  readonly invalid: string[];
} {
  const tokens = input
    .split(/[\s,]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  const targets: ParsedGitHubTarget[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const parsed = parseGitHubUrl(token);
    if (!parsed) {
      invalid.push(token);
      continue;
    }
    const key = `${parsed.kind}:${parsed.host}:${parsed.owner}/${parsed.repo}#${parsed.number}`;
    if (!seen.has(key)) {
      seen.add(key);
      targets.push(parsed);
    }
  }
  return { targets, invalid };
}
