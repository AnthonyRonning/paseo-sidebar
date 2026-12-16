import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import type { PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import {
  isDarkSurface,
  LIGHT_ROW_HOVER_BG,
  LIGHT_ROW_SELECTED_BG,
  rowHighlightColors,
  RUNNING_STATUS_COLOR_DARK,
  RUNNING_STATUS_COLOR_LIGHT,
  runningStatusColor,
} from "../shared/colors";
import {
  normalizeGitHubHost,
  parseGitHubRemoteUrl,
  parseGitHubUrl,
  parseGitHubUrls,
} from "../shared/github-url";
import {
  BABYSIT_META_KEY,
  compactMetadataPatch,
  DEFAULT_GITHUB_TRIGGERS,
  DEFAULT_SIDEBAR_STATE,
  getGitHubSnoozeWatches,
  ICON_META_KEY,
  nextBabysitOverride,
  parseSidebarStateValue,
  parseWorkspacePrValue,
  PR_META_KEY,
  prSummariesEqual,
  readSidebarState,
  readWorkspaceBabysit,
  readWorkspaceSnooze,
  resolveEffectiveBabysit,
  resolveEffectiveGitHubTargets,
  SNOOZE_META_KEY,
  STATE_META_KEY,
  type GitHubSnooze,
  type WorkspaceBabysitState,
  type WorkspacePrSummary,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "../shared/metadata";
import {
  classifyWorkspaces,
  computeReorderAssignments,
  createSidebarWorkspaceQuery,
  formatWorkingDuration,
  isActionWorkspaceResumed,
  isSettledWorkspaceResumed,
  isWokeClearedByActivity,
  resolveWorkspaceSection,
  shouldRecedeWorkspace,
  type SidebarGroupKey,
} from "../shared/sections";
import { createOptimisticMetadataStore } from "../shared/optimistic-metadata";
import { GitHubPoller } from "../server/github-poller";
import { AutoArchiveRunner } from "../server/auto-archive-runner";
import type { MonitorRuntimeContext } from "../server/monitor-types";
import { DEFAULT_HOST_SETTINGS, sidebarHostSettings, sidebarLayoutSettings } from "../shared/settings";
import {
  evaluateBabysitUpdate,
  initBabysitStateFromProbe,
  planBabysitDetailFetch,
  resolveBabysitPrTarget,
} from "../server/pr-babysitter";
import {
  BABYSIT_PROMPT_GRACE_MS,
  formatSnoozeBadge,
  formatSnoozeCountdown,
  formatTimeAmPm,
  isSnoozedWorkspaceResumed,
  nextSnoozeWakeMs,
  relativeAgeTickIntervalMs,
  resolveCustomSnooze,
  resolveSnoozePresets,
  snoozeBadgeTickIntervalMs,
} from "../shared/snooze";
import { resolveSidebarTypography, sameThemeFontSizes } from "../shared/typography";
import {
  computeAutoArchiveActivityAtMs,
  hasDisallowedIgnoredEntries,
  isAutoArchiveEligiblePrecheck,
  isAutoArchiveInactivityEligible,
  isPullRequestVerifiedMerged,
  isTerminalBlockingWorktree,
  parseDefaultBranchFromRemoteHeadRef,
  parsePorcelainV2WorktreeStatus,
  resolveProjectRootEntries,
  verifyWorktreeDirectorySafety,
  type AutoArchiveWorkspaceInput,
} from "../server/auto-archive";
import { computeNextInactivitySettleMs, evaluateAutoSettleCandidate } from "../server/auto-settle";
import {
  assertAuthMatchesEndpoint,
  buildScopedGhAuthEnv,
  GitHubAuthStore,
} from "../server/github-auth";
import {
  extractCheckoutGitHubRemotes,
  fetchPrMergeInfoBatch,
  fetchTargetDetail,
  probeTargetsBatch,
  selectPreferredBranchPr,
  type BranchPrCandidate,
  type TargetDetailSnapshot,
} from "../server/github-client";
import {
  analyzeProbeDelta,
  buildBaselineFromDetail,
  evaluateGitHubActivity,
  hasProbeChanged,
  isActorIgnored,
} from "../server/github-watcher";
import {
  buildManualPrSummary,
  deriveChecksState,
  normalizeRuntimePrSummary,
} from "../server/pr-sync";
import { buildSnoozeWakeNotification, WorkspaceMonitor } from "../server/workspace-monitor";
import {
  buildTextOnlyTitleAgentConfig,
  resolveTitleGenerationCandidates,
  sanitizeGeneratedTitle,
  supportsEnforcedTextOnlyTitleGeneration,
  type ProviderSnapshotLike,
} from "../server/title-generator";
import { isSafeHttpsUrl } from "../shared/safe-content";
import { reconcileWorkingHolds } from "../shared/working-hold";

function makeWorkspace(
  id: string,
  overrides: Partial<PluginWorkspaceSnapshot> = {},
): PluginWorkspaceSnapshot {
  return {
    ref: { kind: "workspace", hostId: "host-1", id, key: `host-1:${id}` },
    hostId: "host-1",
    project: { kind: "project", hostId: "host-1", id: "proj-1", key: "host-1:proj-1" },
    pinnedAt: null,
    labels: [],
    background: false,
    branch: "feat/test",
    createdAt: "2026-12-01T10:00:00.000Z",
    lastPromptAt: "2026-12-01T10:05:00.000Z",
    parentAgent: null,
    parentWorkspace: null,
    indicator: "done",
    indicatorLabel: "Done",
    id,
    projectId: "proj-1",
    projectDisplayName: "paseo",
    projectRootPath: "/repo",
    directory: "/repo",
    projectKind: "git",
    kind: "worktree",
    name: id,
    title: id,
    status: "done",
    statusEnteredAt: "2026-12-01T10:10:00.000Z",
    archivingAt: null,
    diffStat: null,
    metadata: {},
    ...overrides,
  };
}

describe("GitHub URL & remote parsing", () => {
  it("parses PR and issue URLs including enterprise hosts and strips query/hash", () => {
    expect(parseGitHubUrl("https://github.com/GetPaseo/Paseo/pull/11644?w=1#discussion")).toEqual({
      kind: "pr",
      host: "github.com",
      owner: "getpaseo",
      repo: "paseo",
      number: 11644,
      url: "https://github.com/getpaseo/paseo/pull/11644",
    });

    expect(parseGitHubUrl("https://git.corp.example/Org/Repo/issues/42")).toEqual({
      kind: "issue",
      host: "git.corp.example",
      owner: "org",
      repo: "repo",
      number: 42,
      url: "https://git.corp.example/org/repo/issues/42",
    });

    expect(parseGitHubUrl("https://github.com/owner/repo/commits/main")).toBeNull();
    expect(parseGitHubUrl("not a url")).toBeNull();
  });

  it("parses SSH, SCP, and HTTPS git remotes", () => {
    expect(parseGitHubRemoteUrl("git@github.com:benthecarman/paseo.git")).toEqual({
      host: "github.com",
      owner: "benthecarman",
      repo: "paseo",
    });
    expect(parseGitHubRemoteUrl("https://github.com/getpaseo/paseo.git")).toEqual({
      host: "github.com",
      owner: "getpaseo",
      repo: "paseo",
    });
    expect(parseGitHubRemoteUrl("ssh://git@git.corp.example:22/team/app.git")).toEqual({
      host: "git.corp.example",
      owner: "team",
      repo: "app",
    });
  });
});

describe("Snooze presets, AM/PM formatting, and countdowns", () => {
  it("formats AM/PM times and collapses Next week on Sunday when identical to Tomorrow", () => {
    // 2026-12-06 is a Sunday at 10:00 AM local time
    const sunday = new Date(2026, 11, 6, 10, 0, 0);
    const presets = resolveSnoozePresets(sunday);
    expect(presets.map((p) => p.id)).toEqual(["hour", "three-hours", "evening", "tomorrow"]);
    expect(formatTimeAmPm(new Date(2026, 11, 6, 0, 5))).toBe("12:05 AM");
    expect(formatTimeAmPm(new Date(2026, 11, 6, 18, 0))).toBe("6:00 PM");
  });

  it("hides This evening when less than 1 hour before 6:00 PM", () => {
    const wednesday530 = new Date(2026, 11, 2, 17, 30, 0);
    const presets = resolveSnoozePresets(wednesday530);
    expect(presets.map((p) => p.id)).toEqual(["hour", "three-hours", "tomorrow", "next-week"]);
  });

  it("validates custom snooze durations and rejects past dates", () => {
    const now = new Date(2026, 11, 5, 16, 0, 0);
    const plus2h = resolveCustomSnooze({ mode: "duration", amount: "2", unit: "hours" }, now);
    expect(plus2h).toBe(new Date(now.getTime() + 2 * 3_600_000).toISOString());
    expect(resolveCustomSnooze({ mode: "duration", amount: "0", unit: "hours" }, now)).toBeNull();
    expect(resolveCustomSnooze({ mode: "date", date: "2020-01-01", time: "09:00" }, now)).toBeNull();
  });

  it("computes countdowns, badges, and soonest wake time cleanly", () => {
    const nowMs = Date.parse("2026-12-05T16:00:00.000Z");
    expect(formatSnoozeCountdown("2026-12-05T16:00:10.000Z", nowMs)).toBe("1m");
    expect(formatSnoozeCountdown("2026-12-05T18:00:00.000Z", nowMs)).toBe("2h");

    const ghSnooze: WorkspaceSnooze = {
      mode: "github+time",
      snoozedAt: "2026-12-05T15:00:00.000Z",
      snoozedUntil: "2026-12-07T16:00:00.000Z",
      github: {
        target: {
          kind: "pr",
          host: "github.com",
          owner: "o",
          repo: "r",
          number: 266,
          url: "https://github.com/o/r/pull/266",
        },
        triggers: DEFAULT_GITHUB_TRIGGERS,
        baseline: null,
        status: "watching",
        checkRequestedAt: null,
        lastError: null,
      },
    };
    expect(formatSnoozeBadge(ghSnooze, nowMs)).toBe("#266 · 2d");
    expect(
      nextSnoozeWakeMs(
        [
          ghSnooze,
          { mode: "time", snoozedAt: "2026-12-05T15:00:00.000Z", snoozedUntil: "2026-12-05T17:00:00.000Z", github: null },
        ],
        nowMs,
      ),
    ).toBe(Date.parse("2026-12-05T17:00:00.000Z"));
  });
});

describe("Section classification & ordering", () => {
  it("enforces hidden > snoozed > settled > pinned > active precedence", () => {
    const nowMs = Date.parse("2026-12-05T16:00:00.000Z");
    const futureSnooze: WorkspaceSnooze = {
      mode: "time",
      snoozedAt: "2026-12-05T15:00:00.000Z",
      snoozedUntil: "2026-12-05T18:00:00.000Z",
      github: null,
    };

    // Snoozed wins over pinned & running
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: "2026-12-01T00:00:00.000Z", indicator: "running" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: futureSnooze,
        nowMs,
      }),
    ).toBe("snoozed");

    // Pinned stays in Pinned even when running
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: "2026-12-01T00:00:00.000Z", indicator: "running" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        nowMs,
      }),
    ).toBe("pinned");

    // Unpinned running stays in Active (receded inline, no Working shelf)
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "running" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        nowMs,
      }),
    ).toBe("active");
  });

  it("filters background/archiving workspaces and computes minimal reorder assignments", () => {
    const nowMs = Date.parse("2026-12-05T16:00:00.000Z");
    const buckets = classifyWorkspaces(
      [
        makeWorkspace("bg", { background: true }),
        makeWorkspace("arch", { archivingAt: "2026-12-05T15:00:00.000Z" }),
        makeWorkspace("a", {
          metadata: { [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, activeOrderKey: "00001000" } },
        }),
        makeWorkspace("b", {
          metadata: { [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, activeOrderKey: "00002000" } },
        }),
        makeWorkspace("settled", {
          metadata: {
            [STATE_META_KEY]: {
              ...DEFAULT_SIDEBAR_STATE,
              settled: true,
              settledAt: "2026-12-05T12:00:00.000Z",
            },
          },
        }),
      ],
      { nowMs },
    );

    expect(buckets.active.map((x) => x.snapshot.id)).toEqual(["a", "b"]);
    expect(buckets.settled.map((x) => x.snapshot.id)).toEqual(["settled"]);

    const assignments = computeReorderAssignments(
      [
        { key: "host-1:a", currentOrderKey: "00001000" },
        { key: "host-1:b", currentOrderKey: "00002000" },
      ],
      1,
      0,
    );
    // Only the moved row is rewritten; it takes a key above its new neighbour.
    expect(assignments).toEqual([{ key: "host-1:b", orderKey: "00000500" }]);
  });

  it("reorders by rewriting as few rows as possible while producing the requested order", () => {
    // Mirrors the sidebar sort: keyless rows first in their fallback order, then by key.
    const sortLikeSidebar = (
      rows: ReadonlyArray<{ key: string; currentOrderKey: string | null; fallback: number }>,
    ) =>
      rows.slice().sort((a, b) => {
        if (a.currentOrderKey === null || b.currentOrderKey === null) {
          if (a.currentOrderKey !== b.currentOrderKey) return a.currentOrderKey === null ? -1 : 1;
        } else if (a.currentOrderKey !== b.currentOrderKey) {
          return a.currentOrderKey < b.currentOrderKey ? -1 : 1;
        }
        return a.fallback - b.fallback;
      });

    let seed = 42;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };

    for (let trial = 0; trial < 300; trial += 1) {
      const count = 2 + rand(7);
      let rows = sortLikeSidebar(
        Array.from({ length: count }, (_, i) => ({
          key: `ws${i}`,
          currentOrderKey: rand(3) === 0 ? null : String(1000 * (1 + rand(9))).padStart(8, "0"),
          fallback: i,
        })),
      );
      // Several moves in a row, so gaps shrink and keyless rows get mixed in.
      for (let step = 0; step < 12; step += 1) {
        const from = rand(rows.length);
        const to = from + (rand(2) === 0 ? -1 : 1);
        if (to < 0 || to >= rows.length) continue;
        const expected = rows.map((r) => r.key);
        expected.splice(to, 0, expected.splice(from, 1)[0]!);

        const assignments = computeReorderAssignments(rows, from, to);
        const byKey = new Map(assignments.map((a) => [a.key, a.orderKey]));
        rows = sortLikeSidebar(
          rows.map((r) => ({ ...r, currentOrderKey: byKey.get(r.key) ?? r.currentOrderKey })),
        );
        expect(rows.map((r) => r.key)).toEqual(expected);
      }
    }
  });

  it("writes one row per move in an already-arranged section", () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      key: `ws${i}`,
      currentOrderKey: String((i + 1) * 1000).padStart(8, "0"),
    }));
    expect(computeReorderAssignments(rows, 15, 14)).toHaveLength(1);
    expect(computeReorderAssignments(rows, 0, 1)).toHaveLength(1);
    expect(computeReorderAssignments(rows, 19, 18)).toHaveLength(1);
  });
});

describe("getpaseo/paseo#11644 regression guard — multi-owner open PR preference", () => {
  const mkCandidate = (overrides: Partial<BranchPrCandidate>): BranchPrCandidate => ({
    number: 1,
    url: "https://github.com/upstream/repo/pull/1",
    state: "OPEN",
    isDraft: false,
    updatedAt: "2026-12-05T10:00:00.000Z",
    headRefOid: "abc",
    headRepositoryOwner: "forkowner",
    checksState: "passed",
    reviewDecision: null,
    ...overrides,
  });

  it("prefers open upstream PR when primary fork owner only has a closed PR", () => {
    const selected = selectPreferredBranchPr(
      [
        mkCandidate({ number: 10, state: "CLOSED", headRepositoryOwner: "forkowner", updatedAt: "2026-12-05T12:00:00.000Z" }),
        mkCandidate({ number: 11, state: "OPEN", headRepositoryOwner: "upstream", updatedAt: "2026-12-05T11:00:00.000Z" }),
      ],
      { primaryOwner: "forkowner", allowedOwners: new Set(["forkowner", "upstream"]) },
    );
    expect(selected?.number).toBe(11);
  });

  it("keeps primary owner precedence when both owners have open PRs and ignores strangers", () => {
    const selected = selectPreferredBranchPr(
      [
        mkCandidate({ number: 12, state: "OPEN", headRepositoryOwner: "stranger", updatedAt: "2026-12-05T15:00:00.000Z" }),
        mkCandidate({ number: 11, state: "OPEN", headRepositoryOwner: "upstream", updatedAt: "2026-12-05T14:00:00.000Z" }),
        mkCandidate({ number: 10, state: "OPEN", headRepositoryOwner: "forkowner", updatedAt: "2026-12-05T13:00:00.000Z" }),
      ],
      { primaryOwner: "forkowner", allowedOwners: new Set(["forkowner", "upstream"]) },
    );
    expect(selected?.number).toBe(10);
  });

  it("excludes ephemeral paseo-pr-* remotes when collecting checkout owners", () => {
    const remoteOut = [
      "origin\tgit@github.com:benthecarman/paseo.git (fetch)",
      "upstream\thttps://github.com/getpaseo/paseo.git (fetch)",
      "paseo-pr-999\thttps://github.com/stranger/paseo.git (fetch)",
    ].join("\n");
    const { allowedOwners } = extractCheckoutGitHubRemotes(remoteOut, "github.com");
    expect([...allowedOwners].sort()).toEqual(["benthecarman", "getpaseo"]);
  });
});

describe("GitHub watcher activity diffing, bot filtering, and 2-stage probe", () => {
  const target = {
    kind: "pr" as const,
    host: "github.com",
    owner: "getpaseo",
    repo: "paseo",
    number: 266,
    url: "https://github.com/getpaseo/paseo/pull/266",
  };

  const baseDetail: TargetDetailSnapshot = {
    target,
    state: "OPEN",
    isDraft: false,
    updatedAt: "2026-12-05T15:00:00.000Z",
    headSha: "sha-1",
    checksState: "passed",
    reviewDecision: null,
    comments: [
      {
        id: "c0",
        createdAt: "2026-12-05T14:50:00.000Z",
        url: "https://github.com/getpaseo/paseo/pull/266#issuecomment-0",
        actor: { login: "alice", isBot: false, email: null },
      },
    ],
    reviews: [],
    commits: [
      {
        oid: "sha-1",
        committedDate: "2026-12-05T14:00:00.000Z",
        url: null,
        actor: { login: "benthecarman", isBot: false, email: "ben@example.com" },
      },
    ],
  };

  const baseline = buildBaselineFromDetail(
    baseDetail,
    "2026-12-05T15:00:00.000Z",
    "2026-12-05T15:00:05.000Z",
  );

  const githubSnooze: GitHubSnooze = {
    target,
    triggers: DEFAULT_GITHUB_TRIGGERS,
    baseline,
    status: "watching",
    checkRequestedAt: null,
    lastError: null,
  };

  const snooze: WorkspaceSnooze = {
    mode: "github",
    snoozedAt: "2026-12-05T15:00:00.000Z",
    snoozedUntil: null,
    github: githubSnooze,
  };

  it("ignores self activity and configured bots, but wakes on non-ignored review bots unless ignoreAllBots is on", () => {
    expect(
      isActorIgnored(
        { login: "benthecarman", isBot: false, email: null },
        { selfLogin: "benthecarman", settings: DEFAULT_HOST_SETTINGS },
      ),
    ).toBe(true);
    expect(
      isActorIgnored(
        { login: "dependabot[bot]", isBot: true, email: null },
        { selfLogin: "benthecarman", settings: DEFAULT_HOST_SETTINGS },
      ),
    ).toBe(true);
    expect(
      isActorIgnored(
        { login: "coderabbitai[bot]", isBot: true, email: null },
        { selfLogin: "benthecarman", settings: DEFAULT_HOST_SETTINGS },
      ),
    ).toBe(false);
    expect(
      isActorIgnored(
        { login: "coderabbitai[bot]", isBot: true, email: null },
        {
          selfLogin: "benthecarman",
          settings: { ...DEFAULT_HOST_SETTINGS, ignoreAllBots: true },
        },
      ),
    ).toBe(true);
  });

  it("wakes with highest-signal summary on changes requested over comment", () => {
    const outcome = evaluateGitHubActivity({
      snooze,
      github: githubSnooze,
      state: DEFAULT_SIDEBAR_STATE,
      detail: {
        ...baseDetail,
        updatedAt: "2026-12-05T15:10:00.000Z",
        comments: [
          ...baseDetail.comments,
          {
            id: "c1",
            createdAt: "2026-12-05T15:09:00.000Z",
            url: null,
            actor: { login: "alice", isBot: false, email: null },
          },
        ],
        reviews: [
          {
            id: "r1",
            state: "CHANGES_REQUESTED",
            submittedAt: "2026-12-05T15:10:00.000Z",
            url: "https://github.com/getpaseo/paseo/pull/266#pullrequestreview-1",
            actor: { login: "bob", isBot: false, email: null },
          },
        ],
      },
      selfLogin: "benthecarman",
      settings: DEFAULT_HOST_SETTINGS,
      nowIso: "2026-12-05T15:11:00.000Z",
    });

    expect(outcome).toEqual({
      kind: "wake",
      woke: {
        at: "2026-12-05T15:10:00.000Z",
        reason: "github_review",
        summary: "Changes requested by @bob",
        actor: "bob",
        url: "https://github.com/getpaseo/paseo/pull/266#pullrequestreview-1",
      },
    });
  });

  it("wakes on new commits from others, ignores commits matching self email", () => {
    const selfCommitOutcome = evaluateGitHubActivity({
      snooze,
      github: githubSnooze,
      state: DEFAULT_SIDEBAR_STATE,
      detail: {
        ...baseDetail,
        headSha: "sha-2",
        commits: [
          ...baseDetail.commits,
          {
            oid: "sha-2",
            committedDate: "2026-12-05T15:05:00.000Z",
            url: null,
            actor: { login: null, isBot: false, email: "ben@example.com" },
          },
        ],
      },
      selfLogin: "benthecarman",
      selfEmails: new Set(["ben@example.com"]),
      settings: DEFAULT_HOST_SETTINGS,
      nowIso: "2026-12-05T15:06:00.000Z",
    });
    expect(selfCommitOutcome).toEqual({ kind: "noop" });

    const otherCommitOutcome = evaluateGitHubActivity({
      snooze,
      github: githubSnooze,
      state: DEFAULT_SIDEBAR_STATE,
      detail: {
        ...baseDetail,
        headSha: "sha-3",
        commits: [
          ...baseDetail.commits,
          {
            oid: "sha-3",
            committedDate: "2026-12-05T15:07:00.000Z",
            url: null,
            actor: { login: "carol", isBot: false, email: "carol@example.com" },
          },
        ],
      },
      selfLogin: "benthecarman",
      selfEmails: new Set(["ben@example.com"]),
      settings: DEFAULT_HOST_SETTINGS,
      nowIso: "2026-12-05T15:08:00.000Z",
    });
    expect(otherCommitOutcome.kind).toBe("wake");
    if (otherCommitOutcome.kind === "wake") {
      expect(otherCommitOutcome.woke.summary).toBe("New commit by @carol");
    }
  });

  it("auto-settles when snoozed PR merges (or wakes if auto-settle disabled)", () => {
    const mergedDetail: TargetDetailSnapshot = {
      ...baseDetail,
      state: "MERGED",
      updatedAt: "2026-12-05T16:00:00.000Z",
    };
    expect(
      evaluateGitHubActivity({
        snooze,
        github: githubSnooze,
        state: DEFAULT_SIDEBAR_STATE,
        detail: mergedDetail,
        selfLogin: "benthecarman",
        settings: DEFAULT_HOST_SETTINGS,
        nowIso: "2026-12-05T16:01:00.000Z",
      }),
    ).toEqual({ kind: "auto_settle", reason: "pr_merged" });

    const wakeInstead = evaluateGitHubActivity({
      snooze,
      github: githubSnooze,
      state: { ...DEFAULT_SIDEBAR_STATE, autoSettleDisabled: true },
      detail: mergedDetail,
      selfLogin: "benthecarman",
      settings: DEFAULT_HOST_SETTINGS,
      nowIso: "2026-12-05T16:01:00.000Z",
    });
    expect(wakeInstead.kind).toBe("wake");
  });

  it("detects Stage-1 probe deltas accurately", () => {
    const unchanged = {
      target,
      state: "OPEN",
      isDraft: false,
      updatedAt: "2026-12-05T15:00:00.000Z",
      headSha: "sha-1",
      commentsCount: 1,
      reviewsCount: 0,
      reviewThreadsCount: 0,
      checksState: "passed" as const,
    };
    expect(hasProbeChanged(unchanged, undefined, baseline, false)).toBe(false);
    expect(
      hasProbeChanged({ ...unchanged, updatedAt: "2026-12-05T15:05:00.000Z" }, undefined, baseline, false),
    ).toBe(true);
  });
});

describe("Auto-settle guards & PR summary normalization", () => {
  it("never settles running/needs_input/failed/disabled or snoozed-inactivity workspaces", () => {
    const nowMs = Date.parse("2026-12-10T16:00:00.000Z");
    const mergedPr: WorkspacePrSummary = {
      number: 266,
      url: "https://github.com/o/r/pull/266",
      state: "MERGED",
      isDraft: false,
      isMerged: true,
      checksState: "passed",
      reviewDecision: "approved",
      repoOwner: "o",
      repoName: "r",
      isManualOverride: false,
    };

    expect(
      evaluateAutoSettleCandidate({
        workspace: { id: "1", status: "running" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        pr: mergedPr,
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }).shouldSettle,
    ).toBe(false);

    expect(
      evaluateAutoSettleCandidate({
        workspace: { id: "1", status: "waiting" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        pr: mergedPr,
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }).shouldSettle,
    ).toBe(false);

    expect(
      evaluateAutoSettleCandidate({
        workspace: { id: "1", status: "done", prRefreshedAt: "2026-12-10T15:00:00.000Z" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        pr: mergedPr,
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }),
    ).toEqual({ shouldSettle: true, reason: "pr_merged", verifyClosedPrNotMasked: false });

    expect(
      evaluateAutoSettleCandidate({
        workspace: { id: "1", status: "done", prRefreshedAt: "2026-12-10T15:00:00.000Z" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        pr: { ...mergedPr, isMerged: false, state: "CLOSED" },
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }),
    ).toEqual({ shouldSettle: true, reason: "pr_closed", verifyClosedPrNotMasked: true });

    // Snoozed workspace must NOT auto-settle for inactivity
    const activeSnooze: WorkspaceSnooze = {
      mode: "github",
      snoozedAt: "2026-12-01T00:00:00.000Z",
      snoozedUntil: null,
      github: null,
    };
    expect(
      evaluateAutoSettleCandidate({
        workspace: { id: "1", status: "done", createdAt: "2026-12-01T00:00:00.000Z" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: activeSnooze,
        pr: null,
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }).shouldSettle,
    ).toBe(false);
  });

  it("normalizes Paseo runtime PR checks without churning on individual check counts", () => {
    expect(
      deriveChecksState({
        checks: [{ status: "success" }, { status: "pending" }],
        checksStatus: "pending",
      }),
    ).toBe("running");

    const pr1 = normalizeRuntimePrSummary({
      number: 266,
      url: "https://github.com/o/r/pull/266",
      state: "open",
      isMerged: false,
      checks: [{ status: "success" }, { status: "pending" }],
      checksStatus: "pending",
      repoOwner: "o",
      repoName: "r",
    });
    const pr2 = normalizeRuntimePrSummary({
      number: 266,
      url: "https://github.com/o/r/pull/266",
      state: "open",
      isMerged: false,
      checks: [{ status: "success" }, { status: "success" }, { status: "pending" }],
      checksStatus: "pending",
      repoOwner: "o",
      repoName: "r",
    });
    expect(prSummariesEqual(pr1, pr2)).toBe(true);
    expect(PR_META_KEY).toBe("paseo-sidebar.pr");
    expect(SNOOZE_META_KEY).toBe("paseo-sidebar.snooze");
  });
});

describe("Legacy project icon metadata cleanup & typography scaling", () => {
  it("clears legacy cached paseo-sidebar.icon metadata on startup", async () => {
    const metadataByWorkspace = new Map<string, Record<string, unknown>>([
      ["ws_legacy", { [ICON_META_KEY]: { kind: "svg", rev: "old", svg: "<svg/>" } }],
      ["ws_clean", {}],
    ]);
    const patches: Array<{ id: string; patch: Record<string, unknown> }> = [];

    const makeWs = (id: string) => ({
      id,
      projectId: "prj_1",
      projectDisplayName: "demo",
      projectRootPath: "/tmp/demo",
      projectKind: "git" as const,
      workspaceKind: "worktree" as const,
      workspaceDirectory: "/tmp/demo",
      name: id,
      title: id,
      status: "done" as const,
      background: false,
      archivingAt: null,
      pinnedAt: null,
      createdAt: new Date().toISOString(),
      lastUserMessageAt: null,
      statusEnteredAt: new Date().toISOString(),
      activityAt: new Date().toISOString(),
      projectCustomIconRevision: null,
      metadata: metadataByWorkspace.get(id) ?? {},
    });

    const fakePaseo = {
      workspaces: {
        subscribe: () => () => {},
        list: async () => ({
          entries: [makeWs("ws_legacy"), makeWs("ws_clean")],
          subscription: { release: async () => {} },
        }),
        ref: (id: string) => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            patches.push({ id, patch });
            metadataByWorkspace.set(id, { ...(metadataByWorkspace.get(id) ?? {}), ...patch });
          },
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
    );

    try {
      await monitor.start();
      await new Promise((r) => setTimeout(r, 20));
      expect(patches).toEqual([{ id: "ws_legacy", patch: { [ICON_META_KEY]: null } }]);
      expect(metadataByWorkspace.get("ws_legacy")?.[ICON_META_KEY]).toBeNull();
    } finally {
      await monitor.stop();
    }
  });

  it("derives scaled sidebar typography from theme.fontSize with exact default fallbacks", () => {
    const defaults = resolveSidebarTypography(undefined);
    expect(defaults).toEqual({
      titleSize: 13.5,
      titleLineHeight: 20,
      slimTitleSize: 13,
      slimTitleLineHeight: 19,
      metaSize: 11.5,
      metaLineHeight: 16,
      captionSize: 11,
      captionLineHeight: 15,
      bodySize: 12,
      bodyLineHeight: 16,
      inputSize: 13,
      rowIconSize: 18,
      slimIconSize: 16,
    });

    const large = resolveSidebarTypography({
      sm: 14,
      base: 16,
      lg: 18,
      xl: 20,
      "2xl": 22,
      "3xl": 24,
      "4xl": 28,
      content: 17,
      code: 14,
    });
    expect(large.titleSize).toBe(15.5);
    expect(large.metaSize).toBe(13.5);
    expect(large.bodySize).toBe(14);
    expect(large.rowIconSize).toBe(21);
    expect(large.slimIconSize).toBe(18);

    const a = {
      sm: 12,
      base: 14,
      lg: 16,
      xl: 18,
      "2xl": 20,
      "3xl": 22,
      "4xl": 26,
      content: 15,
      code: 12,
    };
    expect(sameThemeFontSizes(a, { ...a })).toBe(true);
    expect(sameThemeFontSizes(a, { ...a, base: 16 })).toBe(false);
    expect(sameThemeFontSizes(undefined, undefined)).toBe(true);
    expect(sameThemeFontSizes(undefined, a)).toBe(false);
  });
});

describe("Working shelf exit-hold hysteresis", () => {
  it("holds a briefly-done workspace in Working across subagent handoffs and releases after hold window", () => {
    const t0 = 100_000;
    const step1 = reconcileWorkingHolds(new Map(), [{ key: "w1", indicator: "running" }], t0, 3_500);
    expect(step1.heldKeys.has("w1")).toBe(false);

    // Subagent finishes: workspace briefly drops to "done"
    const step2 = reconcileWorkingHolds(step1.entries, [{ key: "w1", indicator: "done" }], t0 + 100, 3_500);
    expect(step2.heldKeys.has("w1")).toBe(true);
    expect(step2.nextExpiryMs).toBe(t0 + 3_600);

    // Parent wakes up 500ms later: hold clears cleanly without ever leaving Working
    const step3 = reconcileWorkingHolds(step2.entries, [{ key: "w1", indicator: "running" }], t0 + 600, 3_500);
    expect(step3.heldKeys.has("w1")).toBe(false);
    expect(step3.nextExpiryMs).toBeNull();

    // Truly finishes: stays held for 3.5s, then releases to Active
    const step4 = reconcileWorkingHolds(step3.entries, [{ key: "w1", indicator: "attention" }], t0 + 1_000, 3_500);
    expect(step4.heldKeys.has("w1")).toBe(true);
    const step5 = reconcileWorkingHolds(step4.entries, [{ key: "w1", indicator: "attention" }], t0 + 4_500, 3_500);
    expect(step5.heldKeys.has("w1")).toBe(false);
  });

  it("releases immediately on needs_input, failed, or waiting without waiting for hold", () => {
    const t0 = 200_000;
    const step1 = reconcileWorkingHolds(
      new Map(),
      [
        { key: "w1", indicator: "running" },
        { key: "w2", indicator: "running" },
        { key: "w3", indicator: "running" },
      ],
      t0,
      3_500,
    );
    const step2 = reconcileWorkingHolds(
      step1.entries,
      [
        { key: "w1", indicator: "needs_input" },
        { key: "w2", indicator: "failed" },
        { key: "w3", indicator: "waiting" },
      ],
      t0 + 100,
      3_500,
    );
    expect(step2.heldKeys.size).toBe(0);
    expect(step2.nextExpiryMs).toBeNull();
  });
});

describe("Title regeneration provider selection & output cleanup", () => {
  const sampleProviders: ProviderSnapshotLike[] = [
    {
      provider: "claude",
      enabled: true,
      models: [
        { id: "claude-sonnet-4-6", isDefault: true },
        { id: "claude-haiku-4-5" },
      ],
    },
    {
      provider: "opencode",
      enabled: true,
      models: [
        { id: "anthropic/claude-haiku-4-5" },
        { id: "openai/gpt-5.4-mini", isDefault: true },
      ],
    },
    {
      provider: "codex",
      enabled: true,
      models: [
        { id: "gpt-5.4", isDefault: true },
        { id: "gpt-5.4-mini" },
      ],
    },
    {
      provider: "disabled-prov",
      enabled: false,
      models: [{ id: "disabled-haiku" }],
    },
  ];

  it("honors manual metadataGeneration.providers order, skipping disabled and non-text-only providers", () => {
    const candidates = resolveTitleGenerationCandidates({
      metadataGeneration: {
        providers: [
          { provider: "disabled-prov", model: "disabled-haiku" },
          { provider: "codex", model: "gpt-5.4-mini", thinkingOptionId: "low" },
          { provider: "opencode", model: "gpt-5.4-mini" },
          { provider: "claude" },
          { provider: "opencode", model: "openai/gpt-5.4-mini" },
        ],
      },
      providers: sampleProviders,
      fallbackSelection: { provider: "claude", model: "claude-sonnet-4-6" },
    });

    expect(candidates).toEqual([
      { provider: "opencode", model: "openai/gpt-5.4-mini" },
      { provider: "claude", model: "claude-sonnet-4-6" },
    ]);
  });

  it("uses automatic defaults strictly over enforced text-only providers and returns empty when none are enabled", () => {
    const candidates = resolveTitleGenerationCandidates({
      metadataGeneration: { providers: [] },
      providers: sampleProviders,
      fallbackSelection: { provider: "codex", model: "gpt-5.4" },
    });

    expect(candidates).toEqual([
      { provider: "claude", model: "claude-haiku-4-5" },
      { provider: "opencode", model: "openai/gpt-5.4-mini", thinkingOptionId: "low" },
    ]);

    const codexOnly = resolveTitleGenerationCandidates({
      metadataGeneration: { providers: [] },
      providers: [sampleProviders[2]!],
      fallbackSelection: { provider: "codex", model: "gpt-5.4" },
    });
    expect(codexOnly).toEqual([]);
  });

  it("builds enforced no-tool configs for claude and opencode and rejects unsupported providers", () => {
    expect(supportsEnforcedTextOnlyTitleGeneration("claude")).toBe(true);
    expect(supportsEnforcedTextOnlyTitleGeneration("opencode")).toBe(true);
    expect(supportsEnforcedTextOnlyTitleGeneration("codex")).toBe(false);

    const claudeCfg = buildTextOnlyTitleAgentConfig({
      provider: "claude",
      model: "claude-haiku-4-5",
    });
    expect(claudeCfg?.provider).toBe("claude/claude-haiku-4-5");
    expect(claudeCfg?.modeId).toBe("default");
    expect(claudeCfg?.mcpServers).toEqual({});
    expect(claudeCfg?.options?.allowedTools).toEqual([]);
    expect(claudeCfg?.options?.extraArgs).toEqual({
      tools: "",
      "disable-slash-commands": null,
      "strict-mcp-config": null,
    });
    expect(Array.isArray(claudeCfg?.options?.disallowedTools)).toBe(true);
    expect(
      (claudeCfg?.options?.settings as { permissions?: { deny?: string[] } } | undefined)?.permissions
        ?.deny,
    ).toContain("Bash(*)");

    const openCodeCfg = buildTextOnlyTitleAgentConfig({
      provider: "opencode",
      model: "openai/gpt-5.4-mini",
    });
    expect(openCodeCfg?.provider).toBe("opencode/openai/gpt-5.4-mini");
    expect(openCodeCfg?.mcpServers).toEqual({});
    expect(openCodeCfg?.options).toEqual({
      auto_accept: false,
      permission: "deny",
    });

    expect(
      buildTextOnlyTitleAgentConfig({ provider: "codex", model: "gpt-5.4-mini" }),
    ).toBeNull();
  });

  it("sanitizes quotes, code fences, JSON payloads, markdown prefixes, and trailing periods", () => {
    expect(sanitizeGeneratedTitle('  "Refactor PR #2638 specs."  ')).toBe("Refactor PR #2638 specs");
    expect(sanitizeGeneratedTitle('```json\n{"title": "Fix sidebar snooze flyout"}\n```')).toBe(
      "Fix sidebar snooze flyout",
    );
    expect(sanitizeGeneratedTitle("Title: **Add regenerate title**\nExtra explanation")).toBe(
      "Add regenerate title",
    );
    expect(sanitizeGeneratedTitle("# - Clean up watcher state...")).toBe("Clean up watcher state");
    expect(sanitizeGeneratedTitle("   \n  ")).toBeNull();
    expect(sanitizeGeneratedTitle("a".repeat(100))?.length).toBe(80);
  });
});

describe("Row recession & working duration formatting", () => {
  it("recedes unselected working, waiting, and read-done rows while keeping attention/input/failed/woke prominent", () => {
    expect(shouldRecedeWorkspace({ indicator: "running", isWoke: false, isSelected: false })).toBe(true);
    expect(shouldRecedeWorkspace({ indicator: "running", isWoke: true, isSelected: false })).toBe(true);
    expect(shouldRecedeWorkspace({ indicator: "running", isWoke: false, isSelected: true })).toBe(false);
    expect(shouldRecedeWorkspace({ indicator: "waiting", isWoke: false, isSelected: false })).toBe(true);
    expect(shouldRecedeWorkspace({ indicator: "waiting", isWoke: false, isSelected: true })).toBe(false);
    expect(shouldRecedeWorkspace({ indicator: "done", isWoke: false, isSelected: false })).toBe(true);
    expect(shouldRecedeWorkspace({ indicator: "done", isWoke: true, isSelected: false })).toBe(false);
    expect(shouldRecedeWorkspace({ indicator: "attention", isWoke: false, isSelected: false })).toBe(false);
    expect(shouldRecedeWorkspace({ indicator: "needs_input", isWoke: false, isSelected: false })).toBe(false);
    expect(shouldRecedeWorkspace({ indicator: "failed", isWoke: false, isSelected: false })).toBe(false);
  });

  it("formats elapsed working duration cleanly in seconds, minutes, and hours", () => {
    expect(formatWorkingDuration(0)).toBe("0s");
    expect(formatWorkingDuration(42_900)).toBe("42s");
    expect(formatWorkingDuration(60_000)).toBe("1m");
    expect(formatWorkingDuration(5 * 60_000 + 20_000)).toBe("5m");
    expect(formatWorkingDuration(75 * 60_000)).toBe("1h 15m");
  });
});

describe("Hidden shelf classification & auto-settle guard", () => {
  it("routes hidden workspaces to the hidden shelf and never auto-settles them", () => {
    const nowMs = Date.parse("2026-12-10T16:00:00.000Z");
    const hiddenState: WorkspaceSidebarState = {
      ...DEFAULT_SIDEBAR_STATE,
      hidden: true,
      hiddenAt: "2026-12-01T10:00:00.000Z",
    };

    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: "2026-12-01T00:00:00.000Z", indicator: "running" },
        state: hiddenState,
        snooze: null,
        nowMs,
      }),
    ).toBe("hidden");

    expect(
      evaluateAutoSettleCandidate({
        workspace: { id: "1", status: "done", createdAt: "2026-12-01T00:00:00.000Z" },
        state: hiddenState,
        snooze: null,
        pr: null,
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }).shouldSettle,
    ).toBe(false);
  });
});

describe("Theme running status color", () => {
  it("detects dark vs light surfaces across hex and rgb formats", () => {
    expect(isDarkSurface("#181B1A")).toBe(true);
    expect(isDarkSurface("#000000")).toBe(true);
    expect(isDarkSurface("#282c34")).toBe(true);
    expect(isDarkSurface("#111")).toBe(true);
    expect(isDarkSurface("rgb(24, 27, 26)")).toBe(true);
    expect(isDarkSurface("#ffffff")).toBe(false);
    expect(isDarkSurface("#fff")).toBe(false);
    expect(isDarkSurface("#f4f4f5ff")).toBe(false);
    expect(isDarkSurface("rgba(255, 255, 255, 0.9)")).toBe(false);
    expect(isDarkSurface("not-a-color")).toBe(true);
  });

  it("picks Paseo running blue matching the active theme brightness", () => {
    expect(runningStatusColor({ surface0: "#181B1A" })).toBe(RUNNING_STATUS_COLOR_DARK);
    expect(runningStatusColor({ surface0: "#ffffff" })).toBe(RUNNING_STATUS_COLOR_LIGHT);
  });

  it("uses higher-contrast translucent overlays for selected/hover rows in light mode", () => {
    const dark = rowHighlightColors({
      surface0: "#181B1A",
      surface1: "#202423",
      surface2: "#2c312f",
    });
    expect(dark.selectedBg).toBe("#2c312f");
    expect(dark.hoverBg).toBe("#202423");

    const light = rowHighlightColors({
      surface0: "#ffffff",
      surface1: "#f7f7f7",
      surface2: "#f1f1f1",
    });
    expect(light.selectedBg).toBe(LIGHT_ROW_SELECTED_BG);
    expect(light.hoverBg).toBe(LIGHT_ROW_HOVER_BG);
  });
});

describe("Single-pass sidebar collection queries & metadata caching", () => {
  it("matches classifyWorkspaces section membership and ordering across all shelves", () => {
    const nowMs = Date.parse("2026-12-06T12:00:00.000Z");
    const fixtures = [
      makeWorkspace("bg", { background: true }),
      makeWorkspace("arch", { archivingAt: "2026-12-06T11:00:00.000Z" }),
      makeWorkspace("pin-2", {
        pinnedAt: "2026-12-06T09:00:00.000Z",
        metadata: { [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, pinOrderKey: "00002000" } },
      }),
      makeWorkspace("pin-1", {
        pinnedAt: "2026-12-06T08:00:00.000Z",
        metadata: { [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, pinOrderKey: "00001000" } },
      }),
      makeWorkspace("pin-new", { pinnedAt: "2026-12-06T11:30:00.000Z" }),
      makeWorkspace("active-old", { createdAt: "2026-12-05T08:00:00.000Z" }),
      makeWorkspace("active-new", { createdAt: "2026-12-06T10:00:00.000Z" }),
      makeWorkspace("active-ordered", {
        createdAt: "2026-12-06T11:00:00.000Z",
        metadata: { [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, activeOrderKey: "00001000" } },
      }),
      makeWorkspace("snooze-later", {
        metadata: {
          [SNOOZE_META_KEY]: {
            mode: "time",
            snoozedAt: "2026-12-06T10:00:00.000Z",
            snoozedUntil: "2026-12-06T18:00:00.000Z",
            github: null,
          } satisfies WorkspaceSnooze,
        },
      }),
      makeWorkspace("snooze-sooner", {
        metadata: {
          [SNOOZE_META_KEY]: {
            mode: "time",
            snoozedAt: "2026-12-06T11:00:00.000Z",
            snoozedUntil: "2026-12-06T14:00:00.000Z",
            github: null,
          } satisfies WorkspaceSnooze,
        },
      }),
      makeWorkspace("snooze-gh", {
        metadata: {
          [SNOOZE_META_KEY]: {
            mode: "github",
            snoozedAt: "2026-12-06T11:30:00.000Z",
            snoozedUntil: null,
            github: {
              target: {
                kind: "pr",
                host: "github.com",
                owner: "org",
                repo: "repo",
                number: 1,
                url: "https://github.com/org/repo/pull/1",
              },
              triggers: DEFAULT_GITHUB_TRIGGERS,
              baseline: null,
              status: "watching",
              checkRequestedAt: null,
              lastError: null,
            },
          } satisfies WorkspaceSnooze,
        },
      }),
      makeWorkspace("settled-1", {
        metadata: {
          [STATE_META_KEY]: {
            ...DEFAULT_SIDEBAR_STATE,
            settled: true,
            settledAt: "2026-12-06T07:00:00.000Z",
          },
        },
      }),
      makeWorkspace("settled-2", {
        metadata: {
          [STATE_META_KEY]: {
            ...DEFAULT_SIDEBAR_STATE,
            settled: true,
            settledAt: "2026-12-06T09:00:00.000Z",
          },
        },
      }),
      makeWorkspace("hidden-1", {
        lastPromptAt: "2026-12-06T05:00:00.000Z",
        metadata: {
          [STATE_META_KEY]: {
            ...DEFAULT_SIDEBAR_STATE,
            hidden: true,
            hiddenAt: "2026-12-06T06:00:00.000Z",
          },
        },
      }),
    ];

    const expected = classifyWorkspaces(fixtures, { nowMs, wakeOnAgentAttention: false });
    const query = createSidebarWorkspaceQuery({ nowMs, wakeOnAgentAttention: false });

    const filtered = fixtures.filter(query.where);
    filtered.sort(query.orderBy);
    const grouped: Record<SidebarGroupKey, string[]> = {
      pinned: [],
      active: [],
      action: [],
      review: [],
      running: [],
      snoozed: [],
      settled: [],
      hidden: [],
      timed_snooze: [],
      title_error: [],
    };
    for (const item of filtered) {
      const rawKeys = query.groupBy(item);
      const keys = typeof rawKeys === "string" ? [rawKeys] : rawKeys;
      for (const k of keys) grouped[k].push(item.id);
    }

    expect(grouped.pinned).toEqual(expected.pinned.map((x) => x.snapshot.id));
    expect(grouped.active).toEqual(expected.active.map((x) => x.snapshot.id));
    expect(grouped.snoozed).toEqual(expected.snoozed.map((x) => x.snapshot.id));
    expect(grouped.settled).toEqual(expected.settled.map((x) => x.snapshot.id));
    expect(grouped.hidden).toEqual(expected.hidden.map((x) => x.snapshot.id));
    expect(grouped.timed_snooze).toEqual(["snooze-sooner", "snooze-later"]);
  });

  it("identifies timed-snooze and title-error rows and caches parsed metadata by reference", () => {
    const rawState = { ...DEFAULT_SIDEBAR_STATE, regenerateTitleError: "Provider timeout" };
    const rawSnooze: WorkspaceSnooze = {
      mode: "time",
      snoozedAt: "2026-12-06T10:00:00.000Z",
      snoozedUntil: "2026-12-06T15:00:00.000Z",
      github: null,
    };
    const ws = makeWorkspace("cached", {
      metadata: {
        [STATE_META_KEY]: rawState,
        [SNOOZE_META_KEY]: rawSnooze,
      },
    });
    const plain = makeWorkspace("plain");
    const query = createSidebarWorkspaceQuery({
      nowMs: Date.parse("2026-12-06T12:00:00.000Z"),
      wakeOnAgentAttention: false,
    });

    expect(query.groupBy(ws)).toEqual(["snoozed", "timed_snooze", "title_error"]);
    expect(query.groupBy(plain)).toBe("active");

    expect(readSidebarState(ws.metadata)).toBe(readSidebarState(ws.metadata));
    expect(readWorkspaceSnooze(ws.metadata)).toBe(readWorkspaceSnooze(ws.metadata));

    // Malformed metadata safely falls back to defaults / null without throwing
    const badMeta = {
      [STATE_META_KEY]: { settled: "yes" },
      [SNOOZE_META_KEY]: { mode: "bogus", snoozedAt: 123 },
      [PR_META_KEY]: { number: -5, url: 42 },
    };
    expect(readSidebarState(badMeta)).toEqual(DEFAULT_SIDEBAR_STATE);
    expect(readWorkspaceSnooze(badMeta)).toBeNull();
  });
});

describe("Auto-unsettle when resuming a settled thread", () => {
  it("moves a settled workspace back to active when running or prompted after settledAt, without affecting hidden", () => {
    const nowMs = Date.parse("2026-12-06T12:00:00.000Z");
    const settledState: WorkspaceSidebarState = {
      ...DEFAULT_SIDEBAR_STATE,
      settled: true,
      settledAt: "2026-12-06T10:00:00.000Z",
    };

    // Idle settled workspace with older prompt stays settled
    expect(
      isSettledWorkspaceResumed({
        state: settledState,
        indicator: "done",
        lastPromptAt: "2026-12-06T09:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "done", lastPromptAt: "2026-12-06T09:00:00.000Z" },
        state: settledState,
        snooze: null,
        nowMs,
      }),
    ).toBe("settled");

    // Running or waiting settled workspace immediately returns to active
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "running", lastPromptAt: "2026-12-06T09:00:00.000Z" },
        state: settledState,
        snooze: null,
        nowMs,
      }),
    ).toBe("active");
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "waiting", lastPromptAt: "2026-12-06T09:00:00.000Z" },
        state: settledState,
        snooze: null,
        nowMs,
      }),
    ).toBe("active");

    // New prompt after settledAt returns to active even once idle/attention
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "attention", lastPromptAt: "2026-12-06T11:00:00.000Z" },
        state: settledState,
        snooze: null,
        nowMs,
      }),
    ).toBe("active");

    // Hidden running threads stay in Hidden
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "running", lastPromptAt: "2026-12-06T11:00:00.000Z" },
        state: { ...settledState, hidden: true, hiddenAt: "2026-12-06T10:30:00.000Z" },
        snooze: null,
        nowMs,
      }),
    ).toBe("hidden");
  });

  it("wakes a snoozed workspace into active/pinned when prompted after snoozedAt, while keeping snoozed running threads snoozed", () => {
    const nowMs = Date.parse("2026-12-06T12:00:00.000Z");
    const snooze: WorkspaceSnooze = {
      mode: "time",
      snoozedAt: "2026-12-06T10:00:00.000Z",
      snoozedUntil: "2026-12-06T18:00:00.000Z",
      github: null,
    };

    // Already-running workspace snoozed after its last prompt stays snoozed
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "running", lastPromptAt: "2026-12-06T09:55:00.000Z" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze,
        nowMs,
      }),
    ).toBe("snoozed");

    // Sending a new prompt after snoozedAt immediately returns it to active (or pinned)
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "running", lastPromptAt: "2026-12-06T10:05:00.000Z" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze,
        nowMs,
      }),
    ).toBe("active");
    expect(
      resolveWorkspaceSection({
        snapshot: {
          pinnedAt: "2026-12-01T00:00:00.000Z",
          indicator: "running",
          lastPromptAt: "2026-12-06T10:05:00.000Z",
        },
        state: DEFAULT_SIDEBAR_STATE,
        snooze,
        nowMs,
      }),
    ).toBe("pinned");
  });
});

describe("GitHub PAT host scoping & origin checks", () => {
  it("normalizes valid GitHub hostnames and rejects malformed or flag-like hosts", () => {
    expect(normalizeGitHubHost("github.com")).toBe("github.com");
    expect(normalizeGitHubHost("GitHub.com.")).toBe("github.com");
    expect(normalizeGitHubHost("https://ghe.example.com/")).toBe("ghe.example.com");
    expect(normalizeGitHubHost("http://ghe.example.com")).toBeNull();
    expect(normalizeGitHubHost("ghe.example.com/path")).toBeNull();
    expect(normalizeGitHubHost("ghe.example.com:8443")).toBeNull();
    expect(normalizeGitHubHost("user@github.com")).toBeNull();
    expect(normalizeGitHubHost("--hostname")).toBeNull();
    expect(normalizeGitHubHost("localhost")).toBeNull();
    expect(normalizeGitHubHost("")).toBeNull();
  });

  it("binds a saved PAT strictly to its configured githubHost and never sends it to other hosts", async () => {
    const authStore = new GitHubAuthStore();
    const defaultHostSettings = {
      ...DEFAULT_HOST_SETTINGS,
      githubToken: "ghp_secret_token",
      githubHost: "github.com",
    };

    const allowed = await authStore.resolveAuthDetailed("GitHub.com", defaultHostSettings);
    expect(allowed.error).toBeNull();
    expect(allowed.auth).toEqual({
      host: "github.com",
      token: "ghp_secret_token",
      source: "pat",
    });
    expect(assertAuthMatchesEndpoint(allowed.auth!, "github.com", defaultHostSettings)).toBe(
      "https://api.github.com/graphql",
    );

    // Non-matching host supplied via workspace link must be rejected
    const rejected = await authStore.resolveAuthDetailed("evil.example", defaultHostSettings);
    expect(rejected.auth).toBeNull();
    expect(rejected.error).toContain("scoped to github.com");
    expect(rejected.error).toContain("evil.example");

    // Defense-in-depth assertion rejects mismatched host even if called directly
    expect(() =>
      assertAuthMatchesEndpoint(
        { host: "evil.example", token: "ghp_secret_token", source: "pat" },
        "evil.example",
        defaultHostSettings,
      ),
    ).toThrow(/scoped to github\.com/);

    // Custom GitHub Enterprise host works when configured, and rejects github.com
    const gheSettings = {
      ...DEFAULT_HOST_SETTINGS,
      githubToken: "ghp_ghe_token",
      githubHost: "ghe.corp.example",
    };
    const gheAllowed = await authStore.resolveAuthDetailed("ghe.corp.example", gheSettings);
    expect(gheAllowed.auth).toEqual({
      host: "ghe.corp.example",
      token: "ghp_ghe_token",
      source: "pat",
    });
    expect(assertAuthMatchesEndpoint(gheAllowed.auth!, "ghe.corp.example", gheSettings)).toBe(
      "https://ghe.corp.example/api/graphql",
    );
    expect((await authStore.resolveAuthDetailed("github.com", gheSettings)).auth).toBeNull();

    // End-to-end GraphQL calls must never invoke fetch for a mismatched host
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("fetch should not be called for mismatched PAT host");
    }) as typeof globalThis.fetch;
    try {
      const evilTarget = {
        kind: "pr" as const,
        host: "evil.example",
        owner: "attacker",
        repo: "repo",
        number: 1,
        url: "https://evil.example/attacker/repo/pull/1",
      };
      const detail = await fetchTargetDetail(
        evilTarget,
        { includeChecks: false },
        authStore,
        defaultHostSettings,
      );
      expect(detail.data).toBeNull();
      expect(detail.error).toContain("scoped to github.com");

      const probe = await probeTargetsBatch(
        "evil.example",
        [{ key: "ws-1", target: evilTarget, includeChecks: false }],
        authStore,
        defaultHostSettings,
      );
      expect(probe.snapshots.size).toBe(0);
      expect(probe.error).toContain("scoped to github.com");
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("strips ambient enterprise token env vars when invoking gh auth token", () => {
    const sampleEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HOME: "/home/test",
      GH_ENTERPRISE_TOKEN: "ghp_ambient_ghe_1",
      GITHUB_ENTERPRISE_TOKEN: "ghp_ambient_ghe_2",
      gh_enterprise_token: "ghp_ambient_ghe_lower",
      GH_HOST: "ghe.corp.example",
      GH_TOKEN: "ghp_ambient_dotcom_1",
      GITHUB_TOKEN: "ghp_ambient_dotcom_2",
    };

    const gheEnv = buildScopedGhAuthEnv("evil.example", sampleEnv);
    expect(gheEnv.PATH).toBe("/usr/bin");
    expect(gheEnv.HOME).toBe("/home/test");
    expect(gheEnv.GH_PROMPT_DISABLED).toBe("1");
    expect(gheEnv.GH_ENTERPRISE_TOKEN).toBeUndefined();
    expect(gheEnv.GITHUB_ENTERPRISE_TOKEN).toBeUndefined();
    expect(gheEnv.gh_enterprise_token).toBeUndefined();
    expect(gheEnv.GH_HOST).toBeUndefined();
    expect(gheEnv.GH_TOKEN).toBeUndefined();
    expect(gheEnv.GITHUB_TOKEN).toBeUndefined();

    const dotcomEnv = buildScopedGhAuthEnv("github.com", sampleEnv);
    expect(dotcomEnv.GH_ENTERPRISE_TOKEN).toBeUndefined();
    expect(dotcomEnv.GITHUB_ENTERPRISE_TOKEN).toBeUndefined();
    expect(dotcomEnv.gh_enterprise_token).toBeUndefined();
    expect(dotcomEnv.GH_HOST).toBeUndefined();
    expect(dotcomEnv.GH_TOKEN).toBe("ghp_ambient_dotcom_1");
    expect(dotcomEnv.GITHUB_TOKEN).toBe("ghp_ambient_dotcom_2");
    expect(dotcomEnv.GH_PROMPT_DISABLED).toBe("1");
  });
});

describe("URL content hardening", () => {
  it("rejects non-HTTPS URLs in metadata parsers", () => {
    expect(isSafeHttpsUrl("https://github.com/getpaseo/paseo/pull/1")).toBe(true);
    expect(isSafeHttpsUrl("http://github.com/getpaseo/paseo/pull/1")).toBe(false);
    expect(isSafeHttpsUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpsUrl("file:///etc/passwd")).toBe(false);
    expect(isSafeHttpsUrl("https://user:pass@github.com/org/repo/pull/1")).toBe(false);

    expect(
      parseWorkspacePrValue({
        number: 1,
        url: "javascript:alert(1)",
        state: "OPEN",
      }),
    ).toBeNull();

    const parsedState = parseSidebarStateValue({
      settled: false,
      githubTarget: {
        kind: "pr",
        host: "github.com",
        owner: "org",
        repo: "repo",
        number: 1,
        url: "file:///etc/passwd",
      },
    });
    expect(parsedState).toEqual(DEFAULT_SIDEBAR_STATE);
  });
});

describe("Performance & scheduling optimizations", () => {
  it("adapts relative age and snooze badge tick intervals to elapsed/remaining duration", () => {
    expect(relativeAgeTickIntervalMs(5 * 60_000)).toBe(60_000);
    expect(relativeAgeTickIntervalMs(3 * 60 * 60_000)).toBe(5 * 60_000);
    expect(relativeAgeTickIntervalMs(2 * 24 * 60 * 60_000)).toBe(30 * 60_000);

    expect(snoozeBadgeTickIntervalMs(0)).toBeNull();
    expect(snoozeBadgeTickIntervalMs(-5_000)).toBeNull();
    expect(snoozeBadgeTickIntervalMs(20 * 60_000)).toBe(30_000);
    expect(snoozeBadgeTickIntervalMs(4 * 60 * 60_000)).toBe(5 * 60_000);
    expect(snoozeBadgeTickIntervalMs(3 * 24 * 60 * 60_000)).toBe(30 * 60_000);
  });

  it("batches agents.list() to a single RPC per auto-settle sweep across multiple idle workspaces", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "paseo-sidebar-sweep-"));
    const oldIso = new Date(Date.now() - 10 * 24 * 60 * 60_000).toISOString();
    const settledIds: string[] = [];
    let agentsListCalls = 0;

    const makeIdleWorkspace = (id: string) => ({
      id,
      projectId: "prj_1",
      projectDisplayName: "demo",
      projectRootPath: tempRoot,
      projectKind: "git" as const,
      workspaceKind: "worktree" as const,
      workspaceDirectory: tempRoot,
      name: id,
      title: id,
      status: "done" as const,
      background: false,
      archivingAt: null,
      pinnedAt: null,
      createdAt: oldIso,
      lastUserMessageAt: oldIso,
      statusEnteredAt: oldIso,
      activityAt: oldIso,
      projectCustomIconRevision: null,
      metadata: {},
    });

    const fakePaseo = {
      workspaces: {
        subscribe: () => () => {},
        list: async () => ({
          entries: [makeIdleWorkspace("ws_a"), makeIdleWorkspace("ws_b"), makeIdleWorkspace("ws_c")],
          subscription: { release: async () => {} },
        }),
        ref: (id: string) => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            const state = patch[STATE_META_KEY] as { settled?: boolean } | undefined;
            if (state?.settled) settledIds.push(id);
          },
        }),
      },
      agents: {
        list: async () => {
          agentsListCalls += 1;
          return { entries: [] };
        },
      },
      projects: {
        list: async () => ({ projects: [] }),
        subscribe: () => () => {},
      },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
      { paseoHome: tempRoot },
    );

    try {
      await monitor.start();
      await new Promise((r) => setTimeout(r, 40));
      expect(settledIds.sort()).toEqual(["ws_a", "ws_b", "ws_c"]);
      expect(agentsListCalls).toBe(1);
    } finally {
      await monitor.stop();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("does not starve GitHub snooze polling when unrelated workspaces emit frequent updates", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          data: {
            rateLimit: { remaining: 4999, resetAt: "2026-12-08T00:00:00Z" },
            t0: {
              pullRequest: {
                state: "OPEN",
                isDraft: false,
                updatedAt: "2026-12-07T00:00:00Z",
                headRefOid: "sha-1",
                comments: { totalCount: 0 },
                reviews: { totalCount: 0 },
                reviewThreads: { totalCount: 0 },
              },
            },
          },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const nowIso = new Date().toISOString();
    let workspaceListener: ((update: unknown) => void) | null = null;
    const snoozedWs = {
      id: "ws_snoozed",
      projectId: "prj_1",
      projectDisplayName: "demo",
      projectRootPath: "/nonexistent",
      projectKind: "git" as const,
      workspaceKind: "worktree" as const,
      workspaceDirectory: "/nonexistent",
      name: "snoozed",
      title: "Snoozed",
      status: "done" as const,
      background: false,
      archivingAt: null,
      pinnedAt: null,
      createdAt: nowIso,
      lastUserMessageAt: null,
      statusEnteredAt: nowIso,
      activityAt: nowIso,
      projectCustomIconRevision: null,
      metadata: {
        [SNOOZE_META_KEY]: {
          mode: "github",
          snoozedAt: nowIso,
          snoozedUntil: null,
          github: {
            target: {
              kind: "pr",
              host: "github.com",
              owner: "org",
              repo: "repo",
              number: 42,
              url: "https://github.com/org/repo/pull/42",
            },
            triggers: DEFAULT_GITHUB_TRIGGERS,
            baseline: {
              capturedAt: nowIso,
              prState: "OPEN",
              updatedAt: "2026-12-07T00:00:00Z",
              headSha: "sha-1",
              lastCommentAt: nowIso,
              lastReviewAt: nowIso,
              checksState: null,
            },
            status: "watching",
            checkRequestedAt: null,
            lastError: null,
          },
        },
      },
    };
    const activeWs = {
      ...snoozedWs,
      id: "ws_active",
      name: "active",
      title: "Active",
      status: "running" as const,
      metadata: {},
    };

    const fakePaseo = {
      workspaces: {
        subscribe: (cb: (update: unknown) => void) => {
          workspaceListener = cb;
          return () => {
            workspaceListener = null;
          };
        },
        list: async () => ({
          entries: [snoozedWs, activeWs],
          subscription: { release: async () => {} },
        }),
        ref: () => ({ setMetadata: async () => {} }),
      },
      agents: { list: async () => ({ entries: [] }) },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
      { paseoHome: "/nonexistent-paseo-home" },
    );
    monitor.updateSettings({
      ...DEFAULT_HOST_SETTINGS,
      githubToken: "ghp_test_token",
      pollIntervalSeconds: 60,
      inactivitySettleDays: 0,
    });

    try {
      await monitor.start();
      // Emit unrelated updates on ws_active every 20s across 70s.
      await vi.advanceTimersByTimeAsync(20_000);
      workspaceListener?.({ kind: "upsert", workspace: { ...activeWs, title: "Active 1" } });
      await vi.advanceTimersByTimeAsync(20_000);
      workspaceListener?.({ kind: "upsert", workspace: { ...activeWs, title: "Active 2" } });
      await vi.advanceTimersByTimeAsync(25_000);
      expect(fetchCalls).toBe(1);
    } finally {
      await monitor.stop();
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("coalesces concurrent GitHubAuthStore.resolveSelfLogin calls into a single GraphQL request", async () => {
    const originalFetch = globalThis.fetch;
    let viewerCalls = 0;
    globalThis.fetch = (async () => {
      viewerCalls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          data: {
            viewer: { login: "BenTheCarman" },
            rateLimit: { remaining: 5000, resetAt: "2026-12-08T00:00:00Z" },
          },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    try {
      const store = new GitHubAuthStore();
      const settings = { ...DEFAULT_HOST_SETTINGS, githubToken: "ghp_test_token" };
      const results = await Promise.all([
        store.resolveSelfLogin("github.com", settings),
        store.resolveSelfLogin("github.com", settings),
        store.resolveSelfLogin("github.com", settings),
      ]);
      expect(results).toEqual(["benthecarman", "benthecarman", "benthecarman"]);
      expect(viewerCalls).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  return stdout.trim();
}

async function createGitWorktreeFixture(root: string): Promise<{
  bareRepo: string;
  mainRepo: string;
  addWorktree: (name: string, branch: string) => Promise<string>;
}> {
  const bareRepo = join(root, "remote.git");
  const mainRepo = join(root, "main-repo");
  const worktreesDir = join(root, "worktrees");
  await mkdir(worktreesDir, { recursive: true });
  await runGit(root, ["init", "--bare", "--initial-branch=main", bareRepo]);
  await runGit(root, ["clone", bareRepo, mainRepo]);
  await writeFile(join(mainRepo, ".gitignore"), "node_modules/\n.env\n", "utf8");
  await writeFile(join(mainRepo, "README.md"), "# demo\n", "utf8");
  await runGit(mainRepo, ["add", "."]);
  await runGit(mainRepo, ["commit", "-m", "Initial commit"]);
  await runGit(mainRepo, ["push", "-u", "origin", "main"]);
  await runGit(mainRepo, ["remote", "set-head", "origin", "main"]);

  return {
    bareRepo,
    mainRepo,
    addWorktree: async (name: string, branch: string) => {
      const wtPath = join(worktreesDir, name);
      await runGit(mainRepo, ["worktree", "add", "-b", branch, wtPath, "origin/main"]);
      return wtPath;
    },
  };
}

describe("Auto-archive settled worktrees (guards & rules)", () => {
  it("enforces precheck, inactivity clock, ignored-file allowlist, terminal checks, and merged PR verification", () => {
    const baseWs: AutoArchiveWorkspaceInput = {
      id: "ws_1",
      status: "done",
      projectKind: "git",
      workspaceKind: "worktree",
      workspaceDirectory: "/home/ben/.paseo/worktrees/wt-1",
      projectRootPath: "/home/ben/projects/demo",
      branch: "feat/demo",
      isPaseoOwnedWorktree: true,
      hasRunningScripts: false,
      pinnedAt: null,
      background: false,
      archivingAt: null,
      createdAt: "2026-12-01T10:00:00.000Z",
      lastPromptAt: "2026-12-02T10:00:00.000Z",
      statusEnteredAt: "2026-12-02T10:05:00.000Z",
    };
    const settledState: WorkspaceSidebarState = {
      ...DEFAULT_SIDEBAR_STATE,
      settled: true,
      settledAt: "2026-12-03T10:00:00.000Z",
      settledReason: "pr_merged",
    };
    const enabled = {
      archiveSettledOnPrMerged: true,
      archiveSettledAfterDays: 0,
      archiveSettledUnchanged: false,
    };

    // Off by default
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: baseWs,
        state: settledState,
        snooze: null,
        settings: DEFAULT_HOST_SETTINGS,
      }),
    ).toBe(false);

    // Eligible when enabled & settled Paseo-owned worktree
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: baseWs,
        state: settledState,
        snooze: null,
        settings: enabled,
      }),
    ).toBe(true);

    // Rejects unsettled, hidden, pinned, disabled, running/waiting/input/failed, running scripts, non-Paseo, non-worktree
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: { ...baseWs, status: "waiting" },
        state: settledState,
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: baseWs,
        state: { ...settledState, settled: false },
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: baseWs,
        state: { ...settledState, hidden: true },
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: baseWs,
        state: { ...settledState, autoSettleDisabled: true },
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: { ...baseWs, pinnedAt: "2026-12-03T10:00:00.000Z" },
        state: settledState,
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: { ...baseWs, status: "running" },
        state: settledState,
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: { ...baseWs, hasRunningScripts: true },
        state: settledState,
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: { ...baseWs, isPaseoOwnedWorktree: false },
        state: settledState,
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: { ...baseWs, workspaceKind: "local_checkout" },
        state: settledState,
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);
    // Rejects a settled thread that just got a new prompt after settledAt
    expect(
      isAutoArchiveEligiblePrecheck({
        workspace: { ...baseWs, lastPromptAt: "2026-12-03T11:00:00.000Z" },
        state: settledState,
        snooze: null,
        settings: enabled,
      }),
    ).toBe(false);

    // Inactivity clock includes settledAt so settling starts the N-day grace period
    const activityAtMs = computeAutoArchiveActivityAtMs({
      createdAt: "2026-12-01T10:00:00.000Z",
      lastPromptAt: "2026-12-02T10:00:00.000Z",
      statusEnteredAt: "2026-12-02T10:05:00.000Z",
      settledAt: "2026-12-05T10:00:00.000Z",
    });
    expect(activityAtMs).toBe(Date.parse("2026-12-05T10:00:00.000Z"));
    expect(
      isAutoArchiveInactivityEligible({
        activityAtMs,
        archiveSettledAfterDays: 7,
        nowMs: Date.parse("2026-12-11T10:00:00.000Z"),
      }),
    ).toBe(false);
    expect(
      isAutoArchiveInactivityEligible({
        activityAtMs,
        archiveSettledAfterDays: 7,
        nowMs: Date.parse("2026-12-12T10:00:00.000Z"),
      }),
    ).toBe(true);

    // Merged PR verification: integrated ancestry OR exact squash/rebase match
    expect(
      isPullRequestVerifiedMerged(
        { state: "MERGED", headRefName: "feat/demo", baseRefName: "main", headRefOid: "old-sha" },
        { branch: "feat/demo", defaultBranch: "main", headSha: "new-sha", integrated: true },
      ),
    ).toBe(true);
    expect(
      isPullRequestVerifiedMerged(
        { state: "MERGED", headRefName: "feat/demo", baseRefName: "main", headRefOid: "abc123" },
        { branch: "feat/demo", defaultBranch: "main", headSha: "abc123", integrated: false },
      ),
    ).toBe(true);
    // Rejects squash merge if worktree has an extra unpushed local commit (SHA mismatch)
    expect(
      isPullRequestVerifiedMerged(
        { state: "MERGED", headRefName: "feat/demo", baseRefName: "main", headRefOid: "abc123" },
        { branch: "feat/demo", defaultBranch: "main", headSha: "def456", integrated: false },
      ),
    ).toBe(false);
    // Rejects squash merge into a non-default base branch
    expect(
      isPullRequestVerifiedMerged(
        { state: "MERGED", headRefName: "feat/demo", baseRefName: "develop", headRefOid: "abc123" },
        { branch: "feat/demo", defaultBranch: "main", headSha: "abc123", integrated: false },
      ),
    ).toBe(false);

    // Ignored files: only node_modules/ is allowed
    expect(hasDisallowedIgnoredEntries("", false)).toBe(false);
    expect(hasDisallowedIgnoredEntries("node_modules/\0packages/web/node_modules/\0", false)).toBe(
      false,
    );
    expect(hasDisallowedIgnoredEntries("node_modules/\0.env\0", false)).toBe(true);
    expect(hasDisallowedIgnoredEntries("", true)).toBe(true);

    // Terminal checks: matching workspaceId, exact cwd, or nested cwd block archive
    expect(
      isTerminalBlockingWorktree(
        [{ workspaceId: "ws_other", cwd: "/tmp/other" }],
        "ws_1",
        "/tmp/wt-1",
      ),
    ).toBe(false);
    expect(
      isTerminalBlockingWorktree([{ workspaceId: "ws_1", cwd: "/tmp/elsewhere" }], "ws_1", "/tmp/wt-1"),
    ).toBe(true);
    expect(
      isTerminalBlockingWorktree(
        [{ workspaceId: "ws_other", cwd: "/tmp/wt-1/packages/app" }],
        "ws_1",
        "/tmp/wt-1",
      ),
    ).toBe(true);

    expect(parseDefaultBranchFromRemoteHeadRef("refs/remotes/origin/main\n", "origin")).toBe("main");
    expect(parseDefaultBranchFromRemoteHeadRef("refs/remotes/upstream/main\n", "origin")).toBeNull();

    // Single-call porcelain v2 status parsing (branch, HEAD SHA, cleanliness, ignored files)
    expect(
      parsePorcelainV2WorktreeStatus(
        "# branch.oid 0123456789abcdef\0# branch.head feat/demo\0! node_modules/\0! packages/web/node_modules/\0",
      ),
    ).toEqual({
      isRepo: true,
      branch: "feat/demo",
      headSha: "0123456789abcdef",
      hasWorkingTreeChanges: false,
      hasDisallowedIgnoredFiles: false,
    });
    expect(
      parsePorcelainV2WorktreeStatus(
        "# branch.oid 0123456789abcdef\0# branch.head (detached)\0! .env\0",
      ),
    ).toEqual({
      isRepo: true,
      branch: null,
      headSha: "0123456789abcdef",
      hasWorkingTreeChanges: false,
      hasDisallowedIgnoredFiles: true,
    });
    expect(
      parsePorcelainV2WorktreeStatus(
        "# branch.oid 0123456789abcdef\0# branch.head feat/demo\0? untracked.txt\0",
      ),
    ).toEqual({
      isRepo: true,
      branch: "feat/demo",
      headSha: "0123456789abcdef",
      hasWorkingTreeChanges: true,
      hasDisallowedIgnoredFiles: false,
    });
  });

  it("verifies worktree directory safety (rejects main checkout, symlinks, and project root containment)", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-wt-safety-"));
    try {
      const fixture = await createGitWorktreeFixture(root);
      const wtPath = await fixture.addWorktree("wt-clean", "feat/clean");
      const wtSymlink = join(root, "worktrees", "wt-link");
      await symlink(wtPath, wtSymlink);

      const safe = await verifyWorktreeDirectorySafety(wtPath, [fixture.mainRepo]);
      expect(safe.ok).toBe(true);

      // Main checkout has a .git directory, not a file
      expect((await verifyWorktreeDirectorySafety(fixture.mainRepo, [fixture.mainRepo])).ok).toBe(
        false,
      );
      // Symlinked worktree directory is rejected
      expect((await verifyWorktreeDirectorySafety(wtSymlink, [fixture.mainRepo])).ok).toBe(false);
      // Worktree containing a project root is rejected
      expect((await verifyWorktreeDirectorySafety(wtPath, [join(wtPath, "nested")])).ok).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("archives settled worktrees end-to-end on merged PR (ancestry & squash SHA), inactivity, and unchanged rules while enforcing all safety guards", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-auto-archive-"));
    const originalFetch = globalThis.fetch;
    try {
      const fixture = await createGitWorktreeFixture(root);

      // 1. Regular merged PR (HEAD is ancestor of origin/main)
      const wtMerged = await fixture.addWorktree("wt-merged", "feat/merged");
      await writeFile(join(wtMerged, "merged.txt"), "ok\n", "utf8");
      await runGit(wtMerged, ["add", "."]);
      await runGit(wtMerged, ["commit", "-m", "Merged feature"]);
      await runGit(fixture.mainRepo, ["merge", "--no-ff", "feat/merged", "-m", "Merge feat/merged"]);
      await runGit(fixture.mainRepo, ["push", "origin", "main"]);
      // Reproducible node_modules/ ignored dir is allowed
      await mkdir(join(wtMerged, "node_modules", "pkg"), { recursive: true });
      await writeFile(join(wtMerged, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");

      // 2. Squash-merged PR (HEAD NOT ancestor of origin/main, exact SHA matches GitHub GraphQL)
      const wtSquashed = await fixture.addWorktree("wt-squashed", "feat/squashed");
      await writeFile(join(wtSquashed, "squashed.txt"), "squash\n", "utf8");
      await runGit(wtSquashed, ["add", "."]);
      await runGit(wtSquashed, ["commit", "-m", "Squashed feature"]);
      const squashedHeadSha = await runGit(wtSquashed, ["rev-parse", "HEAD"]);

      // 3. Squash-merged PR with an extra unpushed commit (SHA mismatch -> must NOT archive)
      const wtUnpushed = await fixture.addWorktree("wt-unpushed", "feat/unpushed");
      await writeFile(join(wtUnpushed, "unpushed.txt"), "v1\n", "utf8");
      await runGit(wtUnpushed, ["add", "."]);
      await runGit(wtUnpushed, ["commit", "-m", "Pushed commit"]);
      const pushedSha = await runGit(wtUnpushed, ["rev-parse", "HEAD"]);
      await writeFile(join(wtUnpushed, "unpushed.txt"), "v2\n", "utf8");
      await runGit(wtUnpushed, ["add", "."]);
      await runGit(wtUnpushed, ["commit", "-m", "Local unpushed commit"]);

      // 4. Dirty worktree (uncommitted change -> must NOT archive even on inactivity)
      const wtDirty = await fixture.addWorktree("wt-dirty", "feat/dirty");
      await writeFile(join(wtDirty, "README.md"), "# dirty\n", "utf8");

      // 5. Worktree with gitignored .env (must NOT archive even on inactivity)
      const wtEnv = await fixture.addWorktree("wt-env", "feat/env");
      await writeFile(join(wtEnv, ".env"), "SECRET=123\n", "utf8");

      // 6. Clean inactive worktree (settled 10 days ago -> archives on inactivity)
      const wtInactive = await fixture.addWorktree("wt-inactive", "feat/inactive");
      await writeFile(join(wtInactive, "wip.txt"), "wip\n", "utf8");
      await runGit(wtInactive, ["add", "."]);
      await runGit(wtInactive, ["commit", "-m", "Old commit"]);

      // 7. Clean unchanged worktree (settled recently, no commits beyond origin/main -> archives on unchanged)
      const wtUnchanged = await fixture.addWorktree("wt-unchanged", "feat/unchanged");

      // 8. Clean worktree with an open terminal (must NOT archive)
      const wtTerminal = await fixture.addWorktree("wt-terminal", "feat/terminal");

      // 9. Shared worktree path (2 workspaces pointing at same directory -> must NOT archive)
      const wtShared = await fixture.addWorktree("wt-shared", "feat/shared");

      // Mock GitHub GraphQL for squash-merged PR checks
      const mergedPrNodes: Record<number, Record<string, unknown>> = {
        102: {
          state: "MERGED",
          headRefName: "feat/squashed",
          baseRefName: "main",
          headRefOid: squashedHeadSha,
        },
        103: {
          state: "MERGED",
          headRefName: "feat/unpushed",
          baseRefName: "main",
          headRefOid: pushedSha,
        },
      };
      globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
        const q = body.query ?? "";
        // Batched, repo-grouped merge-info query (`r0: repository { t0: pullRequest ... }`).
        if (/r\d+: repository/.test(q)) {
          const data: Record<string, unknown> = {};
          for (const block of q.split(/\n  (?=r\d+: repository)/).slice(1)) {
            const repoAlias = /^(r\d+):/.exec(block)![1]!;
            const repoNode: Record<string, unknown> = {};
            for (const m of block.matchAll(/(m\d+): pullRequest\(number: (\d+)\)/g)) {
              repoNode[m[1]!] = mergedPrNodes[Number(m[2])] ?? null;
            }
            data[repoAlias] = repoNode;
          }
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({ data }),
          } as unknown as Response;
        }
        if (q.includes("pullRequest(number: 102)")) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({
              data: {
                rateLimit: { remaining: 5000, resetAt: "2026-12-08T00:00:00Z" },
                repository: {
                  pullRequest: {
                    state: "MERGED",
                    headRefName: "feat/squashed",
                    baseRefName: "main",
                    headRefOid: squashedHeadSha,
                  },
                },
              },
            }),
          } as unknown as Response;
        }
        if (q.includes("pullRequest(number: 103)")) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({
              data: {
                rateLimit: { remaining: 5000, resetAt: "2026-12-08T00:00:00Z" },
                repository: {
                  pullRequest: {
                    state: "MERGED",
                    headRefName: "feat/unpushed",
                    baseRefName: "main",
                    headRefOid: pushedSha,
                  },
                },
              },
            }),
          } as unknown as Response;
        }
        throw new Error(`Unexpected GraphQL query: ${q}`);
      }) as unknown as typeof fetch;

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const recentIso = new Date(nowMs - 60 * 60_000).toISOString();
      const oldIso = new Date(nowMs - 10 * 24 * 60 * 60_000).toISOString();

      const makeSettledWs = (
        id: string,
        wtDir: string,
        branch: string,
        opts?: {
          settledAt?: string;
          prNumber?: number;
          prMerged?: boolean;
        },
      ) => ({
        id,
        projectId: "prj_1",
        projectDisplayName: "demo",
        projectRootPath: fixture.mainRepo,
        projectKind: "git" as const,
        workspaceKind: "worktree" as const,
        workspaceDirectory: wtDir,
        name: id,
        title: id,
        status: "done" as const,
        background: false,
        archivingAt: null,
        pinnedAt: null,
        createdAt: opts?.settledAt ?? recentIso,
        lastUserMessageAt: opts?.settledAt ?? recentIso,
        statusEnteredAt: opts?.settledAt ?? recentIso,
        activityAt: opts?.settledAt ?? recentIso,
        projectCustomIconRevision: null,
        scripts: [],
        gitRuntime: {
          currentBranch: branch,
          remoteUrl: "https://github.com/org/repo.git",
          isPaseoOwnedWorktree: true,
        },
        githubRuntime: opts?.prNumber
          ? {
              featuresEnabled: true,
              pullRequest: {
                number: opts.prNumber,
                url: `https://github.com/org/repo/pull/${opts.prNumber}`,
                title: `PR #${opts.prNumber}`,
                state: opts.prMerged ? "MERGED" : "OPEN",
                baseRefName: "main",
                headRefName: branch,
                isMerged: Boolean(opts.prMerged),
              },
              refreshedAt: recentIso,
            }
          : null,
        metadata: {
          [STATE_META_KEY]: {
            ...DEFAULT_SIDEBAR_STATE,
            settled: true,
            settledAt: opts?.settledAt ?? recentIso,
            settledReason: "manual",
          },
        },
      });

      const entries = [
        makeSettledWs("ws_merged", wtMerged, "feat/merged", { prNumber: 101, prMerged: true }),
        makeSettledWs("ws_squashed", wtSquashed, "feat/squashed", {
          prNumber: 102,
          prMerged: true,
        }),
        makeSettledWs("ws_unpushed", wtUnpushed, "feat/unpushed", {
          prNumber: 103,
          prMerged: true,
        }),
        makeSettledWs("ws_dirty", wtDirty, "feat/dirty", { settledAt: oldIso }),
        makeSettledWs("ws_env", wtEnv, "feat/env", { settledAt: oldIso }),
        makeSettledWs("ws_inactive", wtInactive, "feat/inactive", { settledAt: oldIso }),
        makeSettledWs("ws_unchanged", wtUnchanged, "feat/unchanged", { settledAt: recentIso }),
        makeSettledWs("ws_terminal", wtTerminal, "feat/terminal", { settledAt: oldIso }),
        makeSettledWs("ws_shared_a", wtShared, "feat/shared", { settledAt: oldIso }),
        makeSettledWs("ws_shared_b", wtShared, "feat/shared", { settledAt: oldIso }),
      ];

      const archivedIds: string[] = [];
      let monitorRef: WorkspaceMonitor | null = null;
      const fakePaseo = {
        workspaces: {
          subscribe: () => () => {},
          list: async () => ({
            entries,
            subscription: { release: async () => {} },
          }),
          ref: (id: string) => ({
            setMetadata: async () => {},
            setPinned: async () => ({ pinnedAt: null }),
            archive: async () => {
              archivedIds.push(id);
              monitorRef?.onWorkspaceArchived(id);
              return { requestId: "req", workspaceId: id, archivedAt: nowIso, error: null };
            },
          }),
        },
        agents: { list: async () => ({ entries: [] }) },
        terminals: {
          list: async () => ({
            requestId: "req",
            entries: [
              {
                id: "term_1",
                workspaceId: "ws_terminal",
                cwd: wtTerminal,
                name: "zsh",
              },
            ],
          }),
        },
        projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
      };

      const monitor = new WorkspaceMonitor(
        fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
        new GitHubAuthStore(),
      );
      monitorRef = monitor;

      // Start with defaults (all auto-archive rules off) -> nothing archived
      await monitor.start();
      await monitor.triggerAutoArchiveSweep(nowMs);
      expect(archivedIds).toEqual([]);

      // Enable all three opt-in rules and wait for sweep to finish
      monitor.updateSettings({
        ...DEFAULT_HOST_SETTINGS,
        githubToken: "ghp_test_token",
        inactivitySettleDays: 0,
        archiveSettledOnPrMerged: true,
        archiveSettledAfterDays: 7,
        archiveSettledUnchanged: true,
      });
      await monitor.triggerAutoArchiveSweep(nowMs);

      expect(archivedIds.sort()).toEqual([
        "ws_inactive",
        "ws_merged",
        "ws_squashed",
        "ws_unchanged",
      ]);

      await monitor.stop();
    } finally {
      globalThis.fetch = originalFetch;
      await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it("short-circuits non-expired settled worktrees with zero RPCs when only inactivity auto-archive is enabled", async () => {
    const nowMs = Date.now();
    const recentIso = new Date(nowMs - 60 * 60_000).toISOString();
    let agentListCalls = 0;
    let terminalListCalls = 0;

    const fakePaseo = {
      workspaces: {
        subscribe: () => () => {},
        list: async () => ({
          entries: [
            {
              id: "ws_recent",
              projectId: "prj_1",
              projectDisplayName: "demo",
              projectRootPath: "/nonexistent/repo",
              projectKind: "git" as const,
              workspaceKind: "worktree" as const,
              workspaceDirectory: "/nonexistent/wt",
              name: "ws_recent",
              title: "Recent",
              status: "done" as const,
              background: false,
              archivingAt: null,
              pinnedAt: null,
              createdAt: recentIso,
              lastUserMessageAt: recentIso,
              statusEnteredAt: recentIso,
              activityAt: recentIso,
              projectCustomIconRevision: null,
              scripts: [],
              gitRuntime: {
                currentBranch: "feat/recent",
                isPaseoOwnedWorktree: true,
              },
              metadata: {
                [STATE_META_KEY]: {
                  ...DEFAULT_SIDEBAR_STATE,
                  settled: true,
                  settledAt: recentIso,
                  settledReason: "manual",
                },
              },
            },
          ],
          subscription: { release: async () => {} },
        }),
        ref: () => ({
          setMetadata: async () => {},
          archive: async () => ({ requestId: "r", workspaceId: "ws_recent", archivedAt: recentIso, error: null }),
        }),
      },
      agents: {
        list: async () => {
          agentListCalls += 1;
          return { entries: [] };
        },
      },
      terminals: {
        list: async () => {
          terminalListCalls += 1;
          return { requestId: "r", entries: [] };
        },
      },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
      { paseoHome: "/nonexistent-paseo-home" },
    );
    monitor.updateSettings({
      ...DEFAULT_HOST_SETTINGS,
      inactivitySettleDays: 0,
      archiveSettledAfterDays: 7,
      archiveSettledOnPrMerged: false,
      archiveSettledUnchanged: false,
    });

    try {
      await monitor.start();
      await monitor.triggerAutoArchiveSweep(nowMs);
      expect(agentListCalls).toBe(0);
      expect(terminalListCalls).toBe(0);
    } finally {
      await monitor.stop();
    }
  });
});

describe("Manually linked PR syncing and auto-settle", () => {
  it("builds manual PR summaries and respects merge/close timestamps for auto-settle", () => {
    const target = parseGitHubUrl("https://github.com/getpaseo/plugins/pull/5156/")!;
    expect(target.url).toBe("https://github.com/getpaseo/plugins/pull/5156");

    const openSummary = buildManualPrSummary(target, {
      state: "OPEN",
      isDraft: true,
      updatedAt: "2026-12-09T18:00:00.000Z",
      mergedAt: null,
      closedAt: null,
      checksState: "running",
      reviewDecision: "pending",
    });
    expect(openSummary).toEqual({
      number: 5156,
      url: "https://github.com/getpaseo/plugins/pull/5156",
      state: "OPEN",
      isDraft: true,
      isMerged: false,
      checksState: "running",
      reviewDecision: "pending",
      repoOwner: "getpaseo",
      repoName: "plugins",
      isManualOverride: true,
      stateChangedAt: null,
    });

    const mergedSummary = buildManualPrSummary(target, {
      state: "MERGED",
      isDraft: false,
      updatedAt: "2026-12-09T19:05:00.000Z",
      mergedAt: "2026-12-09T19:00:00.000Z",
      closedAt: "2026-12-09T19:00:00.000Z",
      checksState: "passed",
      reviewDecision: "approved",
    });
    expect(mergedSummary.isMerged).toBe(true);
    expect(mergedSummary.state).toBe("MERGED");
    expect(mergedSummary.stateChangedAt).toBe("2026-12-09T19:00:00.000Z");

    const nowMs = Date.parse("2026-12-09T20:00:00.000Z");
    // Auto-settles even when githubRuntime.refreshedAt is null and activityAt equals lastPromptAt
    expect(
      evaluateAutoSettleCandidate({
        workspace: {
          id: "ws-manual",
          status: "done",
          lastPromptAt: "2026-12-09T17:00:00.000Z",
          activityAt: "2026-12-09T17:00:00.000Z",
          prRefreshedAt: null,
        },
        state: { ...DEFAULT_SIDEBAR_STATE, githubTarget: target },
        snooze: null,
        pr: mergedSummary,
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }),
    ).toEqual({ shouldSettle: true, reason: "pr_merged", verifyClosedPrNotMasked: false });

    // Does NOT re-settle after manual un-settle even if an unrelated runtime prRefreshedAt is newer
    expect(
      evaluateAutoSettleCandidate({
        workspace: {
          id: "ws-manual",
          status: "done",
          lastPromptAt: "2026-12-09T17:00:00.000Z",
          activityAt: "2026-12-09T17:00:00.000Z",
          prRefreshedAt: "2026-12-09T19:45:00.000Z",
        },
        state: {
          ...DEFAULT_SIDEBAR_STATE,
          githubTarget: target,
          unsettledAt: "2026-12-09T19:30:00.000Z",
        },
        snooze: null,
        pr: mergedSummary,
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }).shouldSettle,
    ).toBe(false);

    // Does NOT settle if the user prompted the thread after the PR was merged
    expect(
      evaluateAutoSettleCandidate({
        workspace: {
          id: "ws-manual",
          status: "done",
          lastPromptAt: "2026-12-09T19:15:00.000Z",
          activityAt: "2026-12-09T19:15:00.000Z",
          prRefreshedAt: null,
        },
        state: { ...DEFAULT_SIDEBAR_STATE, githubTarget: target },
        snooze: null,
        pr: mergedSummary,
        settings: DEFAULT_HOST_SETTINGS,
        nowMs,
      }).shouldSettle,
    ).toBe(false);
  });

  it("syncs stale manually linked PRs on startup and auto-settles when merged", async () => {
    const originalFetch = globalThis.fetch;
    const target = parseGitHubUrl("https://github.com/getpaseo/plugins/pull/5156/")!;
    let fetchCalls = 0;

    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          data: {
            rateLimit: { remaining: 4999, resetAt: "2026-12-10T00:00:00Z" },
            t0: {
              pullRequest: {
                state: "MERGED",
                isDraft: false,
                updatedAt: "2026-12-09T19:00:00.000Z",
                mergedAt: "2026-12-09T19:00:00.000Z",
                closedAt: "2026-12-09T19:00:00.000Z",
                reviewDecision: "APPROVED",
                headRefOid: "sha-merged",
                comments: { totalCount: 1 },
                reviews: { totalCount: 1 },
                reviewThreads: { totalCount: 0 },
                commits: {
                  nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }],
                },
              },
            },
          },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    let workspaceListener: ((update: unknown) => void) | null = null;
    const ws = {
      id: "ws_5156",
      projectId: "prj_1",
      projectDisplayName: "paseo-private-input",
      projectRootPath: "/nonexistent/repo",
      projectKind: "git" as const,
      workspaceKind: "worktree" as const,
      workspaceDirectory: "/nonexistent/wt",
      name: "paseo-private-input",
      title: "Add secret input tool to Paseo",
      status: "done" as const,
      background: false,
      archivingAt: null,
      pinnedAt: null,
      createdAt: "2026-12-09T16:00:00.000Z",
      lastUserMessageAt: "2026-12-09T17:00:00.000Z",
      statusEnteredAt: "2026-12-09T17:05:00.000Z",
      activityAt: "2026-12-09T17:05:00.000Z",
      projectCustomIconRevision: null,
      metadata: {
        [STATE_META_KEY]: {
          ...DEFAULT_SIDEBAR_STATE,
          githubTarget: target,
        },
        [PR_META_KEY]: {
          number: 5156,
          url: target.url,
          state: "OPEN",
          isDraft: false,
          isMerged: false,
          checksState: null,
          reviewDecision: null,
          repoOwner: "getpaseo",
          repoName: "plugins",
          isManualOverride: true,
        },
      } as Record<string, unknown>,
    };

    const fakePaseo = {
      workspaces: {
        subscribe: (cb: (update: unknown) => void) => {
          workspaceListener = cb;
          return () => {
            workspaceListener = null;
          };
        },
        list: async () => ({
          entries: [{ ...ws, metadata: { ...ws.metadata } }],
          subscription: { release: async () => {} },
        }),
        ref: () => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            ws.metadata = { ...ws.metadata, ...patch };
            workspaceListener?.({ kind: "upsert", workspace: { ...ws, metadata: { ...ws.metadata } } });
          },
          setPinned: async () => ({ pinnedAt: null }),
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
      { paseoHome: "/nonexistent-paseo-home" },
    );
    monitor.updateSettings({
      ...DEFAULT_HOST_SETTINGS,
      githubToken: "ghp_test_token",
      inactivitySettleDays: 0,
    });

    try {
      await monitor.start();
      await new Promise((r) => setTimeout(r, 40));

      expect(fetchCalls).toBe(1);
      const syncedPr = parseWorkspacePrValue(ws.metadata[PR_META_KEY]);
      expect(syncedPr).toEqual({
        number: 5156,
        url: "https://github.com/getpaseo/plugins/pull/5156",
        state: "MERGED",
        isDraft: false,
        isMerged: true,
        checksState: "passed",
        reviewDecision: "approved",
        repoOwner: "getpaseo",
        repoName: "plugins",
        isManualOverride: true,
        stateChangedAt: "2026-12-09T19:00:00.000Z",
      });
      const finalState = readSidebarState(ws.metadata);
      expect(finalState.settled).toBe(true);
      expect(finalState.settledReason).toBe("pr_merged");
    } finally {
      await monitor.stop();
      globalThis.fetch = originalFetch;
    }
  });

  it("polls manually linked open PRs until merged, settles them, and stops idle polling", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    const target = parseGitHubUrl("https://github.com/getpaseo/plugins/pull/5156")!;
    let prState: "OPEN" | "MERGED" = "OPEN";
    let fetchCalls = 0;

    globalThis.fetch = (async () => {
      fetchCalls += 1;
      const merged = prState === "MERGED";
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          data: {
            rateLimit: { remaining: 4999, resetAt: "2026-12-10T00:00:00Z" },
            t0: {
              pullRequest: {
                state: prState,
                isDraft: false,
                updatedAt: merged ? "2026-12-09T19:00:00.000Z" : "2026-12-09T18:00:00.000Z",
                mergedAt: merged ? "2026-12-09T19:00:00.000Z" : null,
                closedAt: merged ? "2026-12-09T19:00:00.000Z" : null,
                reviewDecision: merged ? "APPROVED" : "REVIEW_REQUIRED",
                headRefOid: "sha-1",
                comments: { totalCount: 0 },
                reviews: { totalCount: merged ? 1 : 0 },
                reviewThreads: { totalCount: 0 },
                commits: {
                  nodes: [
                    { commit: { statusCheckRollup: { state: merged ? "SUCCESS" : "PENDING" } } },
                  ],
                },
              },
            },
          },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    let workspaceListener: ((update: unknown) => void) | null = null;
    const ws = {
      id: "ws_live_manual",
      projectId: "prj_1",
      projectDisplayName: "demo",
      projectRootPath: "/nonexistent/repo",
      projectKind: "git" as const,
      workspaceKind: "worktree" as const,
      workspaceDirectory: "/nonexistent/wt",
      name: "demo",
      title: "Demo",
      status: "done" as const,
      background: false,
      archivingAt: null,
      pinnedAt: null,
      createdAt: "2026-12-09T16:00:00.000Z",
      lastUserMessageAt: "2026-12-09T17:00:00.000Z",
      statusEnteredAt: "2026-12-09T17:05:00.000Z",
      activityAt: "2026-12-09T17:05:00.000Z",
      projectCustomIconRevision: null,
      metadata: {} as Record<string, unknown>,
    };

    const fakePaseo = {
      workspaces: {
        subscribe: (cb: (update: unknown) => void) => {
          workspaceListener = cb;
          return () => {
            workspaceListener = null;
          };
        },
        list: async () => ({
          entries: [{ ...ws, metadata: { ...ws.metadata } }],
          subscription: { release: async () => {} },
        }),
        ref: () => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            ws.metadata = { ...ws.metadata, ...patch };
            workspaceListener?.({ kind: "upsert", workspace: { ...ws, metadata: { ...ws.metadata } } });
          },
          setPinned: async () => ({ pinnedAt: null }),
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
      { paseoHome: "/nonexistent-paseo-home" },
    );
    monitor.updateSettings({
      ...DEFAULT_HOST_SETTINGS,
      githubToken: "ghp_test_token",
      pollIntervalSeconds: 60,
      inactivitySettleDays: 0,
    });

    try {
      await monitor.start();
      await vi.advanceTimersByTimeAsync(100);
      expect(fetchCalls).toBe(0);

      // User manually links PR #5156 while it is still OPEN
      ws.metadata = {
        ...ws.metadata,
        [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, githubTarget: target },
        [PR_META_KEY]: {
          number: 5156,
          url: target.url,
          state: "OPEN",
          isDraft: false,
          isMerged: false,
          checksState: null,
          reviewDecision: null,
          repoOwner: "getpaseo",
          repoName: "plugins",
          isManualOverride: true,
        },
      };
      workspaceListener?.({ kind: "upsert", workspace: { ...ws, metadata: { ...ws.metadata } } });
      await vi.advanceTimersByTimeAsync(100);

      expect(fetchCalls).toBe(1);
      expect(parseWorkspacePrValue(ws.metadata[PR_META_KEY])).toMatchObject({
        state: "OPEN",
        isMerged: false,
        checksState: "running",
        reviewDecision: "pending",
      });
      expect(readSidebarState(ws.metadata).settled).toBe(false);

      // PR merges on GitHub; next 60s poll detects merge, updates PR pill, and settles workspace
      prState = "MERGED";
      await vi.advanceTimersByTimeAsync(60_500);

      expect(fetchCalls).toBe(2);
      expect(parseWorkspacePrValue(ws.metadata[PR_META_KEY])).toMatchObject({
        state: "MERGED",
        isMerged: true,
        checksState: "passed",
        reviewDecision: "approved",
        stateChangedAt: "2026-12-09T19:00:00.000Z",
      });
      expect(readSidebarState(ws.metadata)).toMatchObject({
        settled: true,
        settledReason: "pr_merged",
      });

      // Zero idle polling once settled and merged
      await vi.advanceTimersByTimeAsync(180_000);
      expect(fetchCalls).toBe(2);
    } finally {
      await monitor.stop();
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("updates manually linked PR metadata when a GitHub-snoozed PR merges and clears stale PR when switching to an issue", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    const prTarget = parseGitHubUrl("https://github.com/getpaseo/plugins/pull/5156")!;
    const issueTarget = parseGitHubUrl("https://github.com/getpaseo/plugins/issues/99")!;
    const queries: string[] = [];

    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : { query: "" };
      const query = String(body.query ?? "");
      queries.push(query);

      if (query.includes("viewer { login }")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({
            data: {
              viewer: { login: "benthecarman" },
              rateLimit: { remaining: 4999, resetAt: "2026-12-10T00:00:00Z" },
            },
          }),
        } as unknown as Response;
      }

      if (query.includes("t0:")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({
            data: {
              rateLimit: { remaining: 4999, resetAt: "2026-12-10T00:00:00Z" },
              t0: {
                pullRequest: {
                  state: "MERGED",
                  isDraft: false,
                  updatedAt: "2026-12-09T19:00:00.000Z",
                  mergedAt: "2026-12-09T19:00:00.000Z",
                  closedAt: "2026-12-09T19:00:00.000Z",
                  reviewDecision: "APPROVED",
                  headRefOid: "sha-1",
                  comments: { totalCount: 0 },
                  reviews: { totalCount: 1 },
                  reviewThreads: { totalCount: 0 },
                  commits: {
                    nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }],
                  },
                },
              },
            },
          }),
        } as unknown as Response;
      }

      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          data: {
            rateLimit: { remaining: 4999, resetAt: "2026-12-10T00:00:00Z" },
            repository: {
              pullRequest: {
                state: "MERGED",
                isDraft: false,
                updatedAt: "2026-12-09T19:00:00.000Z",
                mergedAt: "2026-12-09T19:00:00.000Z",
                closedAt: "2026-12-09T19:00:00.000Z",
                headRefOid: "sha-1",
                headRefName: "feat/x",
                baseRefName: "main",
                reviewDecision: "APPROVED",
                commits: {
                  nodes: [
                    {
                      url: "https://github.com/getpaseo/plugins/pull/5156/commits/sha-1",
                      commit: {
                        oid: "sha-1",
                        committedDate: "2026-12-09T17:00:00.000Z",
                        author: { email: "ben@example.com", user: { __typename: "User", login: "benthecarman" } },
                        statusCheckRollup: { state: "SUCCESS" },
                      },
                    },
                  ],
                },
                comments: { nodes: [] },
                reviews: { nodes: [] },
                reviewThreads: { nodes: [] },
              },
            },
          },
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    let workspaceListener: ((update: unknown) => void) | null = null;
    const ws = {
      id: "ws_snoozed_manual",
      projectId: "prj_1",
      projectDisplayName: "demo",
      projectRootPath: "/nonexistent/repo",
      projectKind: "git" as const,
      workspaceKind: "worktree" as const,
      workspaceDirectory: "/nonexistent/wt",
      name: "demo",
      title: "Demo",
      status: "done" as const,
      background: false,
      archivingAt: null,
      pinnedAt: null,
      createdAt: "2026-12-09T16:00:00.000Z",
      lastUserMessageAt: "2026-12-09T17:00:00.000Z",
      statusEnteredAt: "2026-12-09T17:05:00.000Z",
      activityAt: "2026-12-09T17:05:00.000Z",
      projectCustomIconRevision: null,
      metadata: {
        [STATE_META_KEY]: {
          ...DEFAULT_SIDEBAR_STATE,
          autoSettleDisabled: true,
          githubTarget: prTarget,
        },
        [PR_META_KEY]: {
          number: 5156,
          url: prTarget.url,
          state: "OPEN",
          isDraft: false,
          isMerged: false,
          checksState: null,
          reviewDecision: null,
          repoOwner: "getpaseo",
          repoName: "plugins",
          isManualOverride: true,
        },
        [SNOOZE_META_KEY]: {
          mode: "github",
          snoozedAt: "2026-12-09T18:00:00.000Z",
          snoozedUntil: null,
          github: {
            target: prTarget,
            triggers: DEFAULT_GITHUB_TRIGGERS,
            baseline: {
              capturedAt: "2026-12-09T18:00:00.000Z",
              prState: "OPEN",
              updatedAt: "2026-12-09T18:00:00.000Z",
              headSha: "sha-1",
              lastCommentAt: "2026-12-09T18:00:00.000Z",
              lastReviewAt: "2026-12-09T18:00:00.000Z",
              checksState: null,
            },
            status: "watching",
            checkRequestedAt: null,
            lastError: null,
          },
        },
      } as Record<string, unknown>,
    };

    const fakePaseo = {
      workspaces: {
        subscribe: (cb: (update: unknown) => void) => {
          workspaceListener = cb;
          return () => {
            workspaceListener = null;
          };
        },
        list: async () => ({
          entries: [{ ...ws, metadata: { ...ws.metadata } }],
          subscription: { release: async () => {} },
        }),
        ref: () => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            ws.metadata = { ...ws.metadata, ...patch };
            workspaceListener?.({ kind: "upsert", workspace: { ...ws, metadata: { ...ws.metadata } } });
          },
          setPinned: async () => ({ pinnedAt: null }),
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
      { paseoHome: "/nonexistent-paseo-home" },
    );
    monitor.updateSettings({
      ...DEFAULT_HOST_SETTINGS,
      githubToken: "ghp_test_token",
      pollIntervalSeconds: 60,
      inactivitySettleDays: 0,
    });

    try {
      await monitor.start();
      await vi.advanceTimersByTimeAsync(60_500);

      // Should have deduplicated PR #5156 into a single alias `t0` (never `t1`)
      const probeQuery = queries.find((q) => q.includes("t0:"));
      expect(probeQuery).toBeDefined();
      expect(probeQuery).not.toContain("t1:");

      // With autoSettleDisabled: true, wakes on merge AND updates manual PR summary to MERGED
      expect(readWorkspaceSnooze(ws.metadata)).toBeNull();
      expect(readSidebarState(ws.metadata).woke?.summary).toBe("PR #5156 merged");
      expect(parseWorkspacePrValue(ws.metadata[PR_META_KEY])).toMatchObject({
        state: "MERGED",
        isMerged: true,
        checksState: "passed",
        reviewDecision: "approved",
      });

      // Switching manual target from PR to an Issue clears the stale PR_META_KEY
      ws.metadata = {
        ...ws.metadata,
        [STATE_META_KEY]: {
          ...readSidebarState(ws.metadata),
          githubTarget: issueTarget,
        },
      };
      workspaceListener?.({ kind: "upsert", workspace: { ...ws, metadata: { ...ws.metadata } } });
      await vi.advanceTimersByTimeAsync(100);
      expect(ws.metadata[PR_META_KEY]).toBeNull();
    } finally {
      await monitor.stop();
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });
});

describe("Snooze wake notifications", () => {
  it("builds bounded workspace-targeted wake notifications", () => {
    const longTitle = "A".repeat(200);
    const longSummary = "B".repeat(600);
    const payload = buildSnoozeWakeNotification(
      { id: "ws_123", title: longTitle, name: "fallback-name" },
      {
        at: "2026-12-10T18:00:00.000Z",
        reason: "github_review",
        summary: longSummary,
        actor: "alice",
        url: "https://github.com/org/repo/pull/42",
      },
    );

    expect(payload.title.length).toBeLessThanOrEqual(160);
    expect(payload.title.endsWith("…")).toBe(true);
    expect(payload.body.length).toBeLessThanOrEqual(500);
    expect(payload.body.endsWith("…")).toBe(true);
    expect(payload.key).toBe("wake:ws_123:github_review:2026-12-10T18:00:00.000Z");
    expect(payload.open).toEqual({ type: "workspace", workspaceId: "ws_123" });

    const fallback = buildSnoozeWakeNotification(
      { id: "ws_456", title: "   ", name: "my-branch" },
      {
        at: "2026-12-10T18:05:00.000Z",
        reason: "timer",
        summary: "",
        actor: null,
        url: null,
      },
    );
    expect(fallback.title).toBe("my-branch");
    expect(fallback.body).toBe("Snooze ended");
  });

  it("sends a Paseo notification on wake only when notifyOnSnoozeWake is enabled and tolerates send failures", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));

    const createHarness = (notifyOnSnoozeWake: boolean, failSend = false) => {
      const sent: Array<unknown> = [];
      const ws = {
        id: "ws_wake",
        projectId: "prj_1",
        projectDisplayName: "demo",
        projectRootPath: "/tmp/demo",
        projectKind: "git" as const,
        workspaceKind: "worktree" as const,
        workspaceDirectory: "/tmp/demo",
        name: "ws_wake",
        title: "Fix retry loop",
        status: "done" as const,
        background: false,
        archivingAt: null,
        pinnedAt: null,
        createdAt: "2026-12-10T10:00:00.000Z",
        lastUserMessageAt: null,
        statusEnteredAt: "2026-12-10T10:00:00.000Z",
        activityAt: "2026-12-10T10:00:00.000Z",
        projectCustomIconRevision: null,
        metadata: {
          [SNOOZE_META_KEY]: {
            mode: "time",
            snoozedAt: "2026-12-10T11:00:00.000Z",
            snoozedUntil: "2026-12-10T12:00:05.000Z",
            github: null,
          } satisfies WorkspaceSnooze,
        } as Record<string, unknown>,
      };

      const fakePaseo = {
        workspaces: {
          subscribe: () => () => {},
          list: async () => ({
            entries: [ws],
            subscription: { release: async () => {} },
          }),
          ref: () => ({
            setMetadata: async (patch: Record<string, unknown>) => {
              ws.metadata = { ...ws.metadata, ...patch };
            },
          }),
        },
        agents: { list: async () => ({ entries: [] }) },
        projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
      };

      const notifications = {
        send: async (input: unknown) => {
          if (failSend) throw new Error("notification transport unavailable");
          sent.push(input);
          return { status: "sent" as const, notificationId: "notif-1" };
        },
      };

      const monitor = new WorkspaceMonitor(
        fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
        new GitHubAuthStore(),
        { notifications },
      );
      monitor.updateSettings({
        ...DEFAULT_HOST_SETTINGS,
        inactivitySettleDays: 0,
        notifyOnSnoozeWake,
      });

      return { monitor, ws, sent };
    };

    try {
      // Off by default: wakes workspace without sending notification
      const off = createHarness(false);
      await off.monitor.start();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(readWorkspaceSnooze(off.ws.metadata)).toBeNull();
      expect(readSidebarState(off.ws.metadata).woke?.summary).toBe("Snooze ended");
      expect(off.sent).toHaveLength(0);
      await off.monitor.stop();

      // Enabled: sends notification targeting the woken workspace
      vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
      const on = createHarness(true);
      await on.monitor.start();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(readWorkspaceSnooze(on.ws.metadata)).toBeNull();
      expect(on.sent).toEqual([
        {
          title: "Fix retry loop",
          body: "Snooze ended",
          key: "wake:ws_wake:timer:2026-12-10T12:00:05.000Z",
          open: { type: "workspace", workspaceId: "ws_wake" },
        },
      ]);
      await on.monitor.stop();

      // Send failure never breaks waking
      vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const failing = createHarness(true, true);
        await failing.monitor.start();
        await vi.advanceTimersByTimeAsync(6_000);
        expect(readWorkspaceSnooze(failing.ws.metadata)).toBeNull();
        expect(readSidebarState(failing.ws.metadata).woke?.summary).toBe("Snooze ended");
        await failing.monitor.stop();
      } finally {
        errSpy.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Daemon polling, caching, and scheduling optimizations", () => {
  it("resolves merged GitHub snoozes directly from Stage-1 probe without a Stage-2 detail query", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
    const originalFetch = globalThis.fetch;
    const queries: string[] = [];

    const prTarget = {
      kind: "pr" as const,
      host: "github.com",
      owner: "org",
      repo: "repo",
      number: 77,
      url: "https://github.com/org/repo/pull/77",
    };

    const ws = {
      id: "ws_fast_merge",
      projectId: "prj_1",
      projectDisplayName: "demo",
      projectRootPath: "/tmp/demo",
      projectKind: "git" as const,
      workspaceKind: "worktree" as const,
      workspaceDirectory: "/tmp/demo",
      name: "ws_fast_merge",
      title: "Ship optimization",
      status: "done" as const,
      background: false,
      archivingAt: null,
      pinnedAt: null,
      createdAt: "2026-12-10T10:00:00.000Z",
      lastUserMessageAt: null,
      statusEnteredAt: "2026-12-10T10:00:00.000Z",
      activityAt: "2026-12-10T10:00:00.000Z",
      projectCustomIconRevision: null,
      metadata: {
        [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, autoSettleDisabled: false },
        [SNOOZE_META_KEY]: {
          mode: "github",
          snoozedAt: "2026-12-10T11:00:00.000Z",
          snoozedUntil: null,
          github: {
            target: prTarget,
            triggers: DEFAULT_GITHUB_TRIGGERS,
            baseline: {
              capturedAt: "2026-12-10T11:00:00.000Z",
              prState: "OPEN",
              updatedAt: "2026-12-10T11:00:00.000Z",
              headSha: "abc123",
              lastCommentAt: "2026-12-10T11:00:00.000Z",
              lastReviewAt: "2026-12-10T11:00:00.000Z",
              checksState: null,
            },
            status: "watching",
            checkRequestedAt: null,
            lastError: null,
          },
        } satisfies WorkspaceSnooze,
      } as Record<string, unknown>,
    };

    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
      const q = parsed.query ?? "";
      queries.push(q);
      return new Response(
        JSON.stringify({
          data: {
            rateLimit: { remaining: 4999, resetAt: "2026-12-10T13:00:00.000Z" },
            t0: {
              pullRequest: {
                state: "MERGED",
                isDraft: false,
                updatedAt: "2026-12-10T12:00:30.000Z",
                mergedAt: "2026-12-10T12:00:30.000Z",
                closedAt: "2026-12-10T12:00:30.000Z",
                reviewDecision: "APPROVED",
                headRefOid: "abc123",
                comments: { totalCount: 0 },
                reviews: { totalCount: 0 },
                reviewThreads: { totalCount: 0 },
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof globalThis.fetch;

    const fakePaseo = {
      workspaces: {
        subscribe: () => () => {},
        list: async () => ({
          entries: [ws],
          subscription: { release: async () => {} },
        }),
        ref: () => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            ws.metadata = { ...ws.metadata, ...patch };
          },
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
    );
    monitor.updateSettings({
      ...DEFAULT_HOST_SETTINGS,
      githubToken: "ghp_test",
      pollIntervalSeconds: 60,
      inactivitySettleDays: 0,
      settleOnPrMerged: true,
    });

    try {
      await monitor.start();
      await vi.advanceTimersByTimeAsync(60_500);

      // Exactly 1 GraphQL call (Stage-1 probe only; zero Stage-2 detail or viewer calls)
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain("t0:");
      expect(queries[0]).not.toContain("reviewThreads(last:");
      expect(readWorkspaceSnooze(ws.metadata)).toBeNull();
      expect(readSidebarState(ws.metadata).settled).toBe(true);
      expect(readSidebarState(ws.metadata).settledReason).toBe("pr_merged");
    } finally {
      await monitor.stop();
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("deduplicates concurrent baseline captures across rapid workspace updates", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCount = 0;
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    globalThis.fetch = (async () => {
      fetchCount += 1;
      await fetchGate;
      return new Response(
        JSON.stringify({
          data: {
            rateLimit: { remaining: 4999, resetAt: "2026-12-10T13:00:00.000Z" },
            r0: {
              t0: {
                state: "OPEN",
                updatedAt: "2026-12-10T11:00:00.000Z",
                comments: { totalCount: 0 },
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof globalThis.fetch;

    let workspaceListener: ((update: unknown) => void) | null = null;
    const ws = {
      id: "ws_dedupe_base",
      projectId: "prj_1",
      projectDisplayName: "demo",
      projectRootPath: "/tmp/demo",
      projectKind: "git" as const,
      workspaceKind: "worktree" as const,
      workspaceDirectory: "/tmp/demo",
      name: "ws_dedupe_base",
      title: "Dedupe baseline",
      status: "done" as const,
      background: false,
      archivingAt: null,
      pinnedAt: null,
      createdAt: "2026-12-10T10:00:00.000Z",
      lastUserMessageAt: null,
      statusEnteredAt: "2026-12-10T10:00:00.000Z",
      activityAt: "2026-12-10T10:00:00.000Z",
      projectCustomIconRevision: null,
      metadata: {
        [SNOOZE_META_KEY]: {
          mode: "github",
          snoozedAt: "2026-12-10T11:00:00.000Z",
          snoozedUntil: null,
          github: {
            target: {
              kind: "issue",
              host: "github.com",
              owner: "org",
              repo: "repo",
              number: 9,
              url: "https://github.com/org/repo/issues/9",
            },
            triggers: DEFAULT_GITHUB_TRIGGERS,
            baseline: null,
            status: "pending_baseline",
            checkRequestedAt: null,
            lastError: null,
          },
        } satisfies WorkspaceSnooze,
      } as Record<string, unknown>,
    };

    const fakePaseo = {
      workspaces: {
        subscribe: (cb: (update: unknown) => void) => {
          workspaceListener = cb;
          return () => {
            workspaceListener = null;
          };
        },
        list: async () => ({
          entries: [ws],
          subscription: { release: async () => {} },
        }),
        ref: () => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            ws.metadata = { ...ws.metadata, ...patch };
          },
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
    );
    monitor.updateSettings({
      ...DEFAULT_HOST_SETTINGS,
      githubToken: "ghp_test",
      inactivitySettleDays: 0,
    });

    try {
      await monitor.start();
      // Emit multiple rapid workspace updates while baseline fetch is still in flight
      workspaceListener?.({ kind: "upsert", workspace: { ...ws } });
      workspaceListener?.({ kind: "upsert", workspace: { ...ws } });
      workspaceListener?.({ kind: "upsert", workspace: { ...ws } });
      releaseFetch();
      await new Promise((r) => setTimeout(r, 30));

      expect(fetchCount).toBe(1);
      expect(readWorkspaceSnooze(ws.metadata)?.github?.status).toBe("watching");
    } finally {
      await monitor.stop();
      globalThis.fetch = originalFetch;
    }
  });

  it("computes exact event-driven inactivity settle deadlines and supports pre-resolved project roots", async () => {
    const createdAt = "2026-12-01T10:00:00.000Z";
    const expected3Days = Date.parse(createdAt) + 3 * 24 * 60 * 60_000;

    expect(
      computeNextInactivitySettleMs({
        workspace: { id: "1", status: "done", createdAt },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        settings: { inactivitySettleDays: 3 },
      }),
    ).toBe(expected3Days);

    expect(
      computeNextInactivitySettleMs({
        workspace: { id: "1", status: "waiting", createdAt },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        settings: { inactivitySettleDays: 3 },
      }),
    ).toBeNull();

    expect(
      computeNextInactivitySettleMs({
        workspace: { id: "1", status: "done", createdAt },
        state: { ...DEFAULT_SIDEBAR_STATE, settled: true },
        snooze: null,
        settings: { inactivitySettleDays: 3 },
      }),
    ).toBeNull();

    const tempRoot = await mkdtemp(join(tmpdir(), "paseo-sidebar-roots-"));
    try {
      const projDir = join(tempRoot, "proj");
      const wtDir = join(tempRoot, "wt");
      await mkdir(projDir, { recursive: true });
      await mkdir(wtDir, { recursive: true });
      await writeFile(join(wtDir, ".git"), "gitdir: /tmp/fake\n", "utf8");

      const resolvedRoots = await resolveProjectRootEntries([projDir]);
      expect((await verifyWorktreeDirectorySafety(wtDir, resolvedRoots)).ok).toBe(true);
      expect((await verifyWorktreeDirectorySafety(projDir, resolvedRoots)).ok).toBe(false);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("groups same-repo Stage-1 probes, trims unused fields, and skips Stage-2 on CI checks or unchanged threads", async () => {
    const originalFetch = globalThis.fetch;
    const queries: string[] = [];

    globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
      queries.push(parsed.query ?? "");
      return new Response(
        JSON.stringify({
          data: {
            r0: {
              t0: {
                state: "OPEN",
                isDraft: false,
                updatedAt: "2026-12-10T10:00:00.000Z",
                mergedAt: null,
                closedAt: null,
                headRefOid: "sha1",
                comments: { totalCount: 3 },
                reviews: { totalCount: 2 },
                reviewThreads: { totalCount: 5 },
              },
              t1: {
                state: "OPEN",
                isDraft: false,
                updatedAt: "2026-12-10T10:00:00.000Z",
                mergedAt: null,
                closedAt: null,
                reviewDecision: "APPROVED",
                commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
              },
            },
          },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-remaining": "4200",
            "x-ratelimit-reset": "1796950000",
          },
        },
      );
    }) as typeof globalThis.fetch;

    try {
      const probeRes = await probeTargetsBatch(
        "github.com",
        [
          {
            key: "pr:org/repo#1",
            target: {
              kind: "pr",
              host: "github.com",
              owner: "org",
              repo: "repo",
              number: 1,
              url: "https://github.com/org/repo/pull/1",
            },
            includeChecks: false,
            includeComments: true,
            includeReviews: true,
            includeHeadSha: true,
            includeReviewDecision: false,
          },
          {
            key: "pr:org/repo#2",
            target: {
              kind: "pr",
              host: "github.com",
              owner: "org",
              repo: "repo",
              number: 2,
              url: "https://github.com/org/repo/pull/2",
            },
            includeChecks: true,
            includeComments: false,
            includeReviews: false,
            includeHeadSha: false,
            includeReviewDecision: true,
          },
        ],
        new GitHubAuthStore(),
        { ...DEFAULT_HOST_SETTINGS, githubToken: "ghp_test" },
      );

      expect(queries).toHaveLength(1);
      // Both PRs share one `r0: repository(owner: "org", name: "repo")` block
      expect(queries[0]).toContain("r0: repository");
      expect(queries[0]).not.toContain("r1: repository");
      expect(queries[0]).toContain("t0: pullRequest(number: 1)");
      expect(queries[0]).toContain("t1: pullRequest(number: 2)");
      // Rate limit parsed from HTTP headers even without GraphQL rateLimit in payload
      expect(probeRes.rateLimit?.remaining).toBe(4200);
      expect(probeRes.snapshots.get("pr:org/repo#1")?.reviewThreadsCount).toBe(5);
      expect(probeRes.snapshots.get("pr:org/repo#2")?.checksState).toBe("passed");
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Trigger-aware delta planning narrows Stage-2 queries and short-circuits checks-only
    const target = {
      kind: "pr" as const,
      host: "github.com",
      owner: "org",
      repo: "repo",
      number: 1,
      url: "https://github.com/org/repo/pull/1",
    };
    const baseline = {
      capturedAt: "2026-12-10T10:00:00.000Z",
      prState: "OPEN",
      updatedAt: "2026-12-10T10:00:00.000Z",
      headSha: "sha1",
      lastCommentAt: "2026-12-10T10:00:00.000Z",
      lastReviewAt: "2026-12-10T10:00:00.000Z",
      checksState: "running" as const,
    };
    const prev = {
      updatedAt: "2026-12-10T10:00:00.000Z",
      headSha: "sha1",
      state: "OPEN",
      commentsCount: 3,
      reviewsCount: 2,
      reviewThreadsCount: 5,
      checksState: "running",
    };
    const baseProbe = {
      target,
      state: "OPEN",
      isDraft: false,
      updatedAt: "2026-12-10T10:00:00.000Z",
      headSha: "sha1",
      commentsCount: 3,
      reviewsCount: 2,
      reviewThreadsCount: 5,
      checksState: "running" as const,
    };

    // CI checks-only change -> checks_only (zero Stage-2 detail query)
    expect(
      analyzeProbeDelta(
        { ...baseProbe, checksState: "passed" },
        prev,
        baseline,
        { comments: true, reviews: true, commits: true, checks: true, prState: false },
      ),
    ).toEqual({ kind: "checks_only", checksState: "passed" });

    // Commit-only change -> Stage-2 fetches ONLY commits (skips comments, reviews, reviewThreads)
    expect(
      analyzeProbeDelta(
        { ...baseProbe, headSha: "sha2", updatedAt: "2026-12-10T10:05:00.000Z" },
        prev,
        baseline,
        { comments: true, reviews: true, commits: true, checks: false, prState: false },
      ),
    ).toEqual({
      kind: "detail",
      includeComments: false,
      includeReviews: false,
      includeReviewThreads: false,
      includeCommits: true,
    });

    // updatedAt-only bump with comments enabled -> ONLY reviewThreads; with comments disabled -> none
    expect(
      analyzeProbeDelta(
        { ...baseProbe, updatedAt: "2026-12-10T10:05:00.000Z" },
        prev,
        baseline,
        { comments: true, reviews: true, commits: true, checks: false, prState: false },
      ),
    ).toEqual({
      kind: "detail",
      includeComments: false,
      includeReviews: false,
      includeReviewThreads: true,
      includeCommits: false,
    });
    expect(
      analyzeProbeDelta(
        { ...baseProbe, updatedAt: "2026-12-10T10:05:00.000Z" },
        prev,
        baseline,
        { comments: false, reviews: true, commits: true, checks: false, prState: false },
      ),
    ).toEqual({ kind: "none" });

    // A push with the commits trigger off bumps updatedAt too, but is not a thread reply.
    expect(
      analyzeProbeDelta(
        { ...baseProbe, headSha: "sha2", updatedAt: "2026-12-10T10:05:00.000Z" },
        prev,
        baseline,
        { comments: true, reviews: true, commits: false, checks: false, prState: false },
      ),
    ).toEqual({ kind: "none" });
  });

  it("captures baselines in a single batched probe with exact thread counts and settles immediately on runtime PR merge", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;

    const makeSnoozedWs = (id: string, num: number) => ({
      id,
      projectId: "prj_1",
      projectDisplayName: "demo",
      projectRootPath: "/tmp/demo",
      projectKind: "git" as const,
      workspaceKind: "worktree" as const,
      workspaceDirectory: "/tmp/demo",
      name: id,
      title: `PR #${num}`,
      status: "done" as const,
      background: false,
      archivingAt: null,
      pinnedAt: null,
      createdAt: "2026-12-10T10:00:00.000Z",
      lastUserMessageAt: null,
      statusEnteredAt: "2026-12-10T10:00:00.000Z",
      activityAt: "2026-12-10T10:00:00.000Z",
      projectCustomIconRevision: null,
      githubRuntime: undefined as
        | {
            refreshedAt?: string;
            pullRequest?: { number: number; url: string; state: string; isMerged: boolean };
          }
        | undefined,
      metadata: {
        [SNOOZE_META_KEY]: {
          mode: "github",
          snoozedAt: "2026-12-10T11:30:00.000Z",
          snoozedUntil: null,
          github: {
            target: {
              kind: "pr",
              host: "github.com",
              owner: "org",
              repo: "repo",
              number: num,
              url: `https://github.com/org/repo/pull/${num}`,
            },
            triggers: DEFAULT_GITHUB_TRIGGERS,
            baseline: null,
            status: "pending_baseline",
            checkRequestedAt: null,
            lastError: null,
          },
        } satisfies WorkspaceSnooze,
      } as Record<string, unknown>,
    });

    const ws1 = makeSnoozedWs("ws_b1", 10);
    const ws2 = makeSnoozedWs("ws_b2", 11);
    const wsById = new Map([
      [ws1.id, ws1],
      [ws2.id, ws2],
    ]);
    let workspaceListener: ((update: unknown) => void) | null = null;

    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          data: {
            rateLimit: { remaining: 4999, resetAt: "2026-12-10T13:00:00.000Z" },
            r0: {
              t0: {
                state: "OPEN",
                isDraft: false,
                updatedAt: "2026-12-10T11:00:00.000Z",
                mergedAt: null,
                closedAt: null,
                headRefOid: "sha10",
                comments: { totalCount: 4 },
                reviews: { totalCount: 2 },
                reviewThreads: { totalCount: 7 },
              },
              t1: {
                state: "OPEN",
                isDraft: false,
                updatedAt: "2026-12-10T11:00:00.000Z",
                mergedAt: null,
                closedAt: null,
                headRefOid: "sha11",
                comments: { totalCount: 1 },
                reviews: { totalCount: 1 },
                reviewThreads: { totalCount: 3 },
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof globalThis.fetch;

    const fakePaseo = {
      workspaces: {
        subscribe: (cb: (update: unknown) => void) => {
          workspaceListener = cb;
          return () => {
            workspaceListener = null;
          };
        },
        list: async () => ({
          entries: [ws1, ws2],
          subscription: { release: async () => {} },
        }),
        ref: (id: string) => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            const target = wsById.get(id)!;
            target.metadata = { ...target.metadata, ...patch };
          },
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
    );
    monitor.updateSettings({
      ...DEFAULT_HOST_SETTINGS,
      githubToken: "ghp_test",
      pollIntervalSeconds: 60,
      inactivitySettleDays: 0,
      settleOnPrMerged: true,
    });

    try {
      await monitor.start();
      await vi.advanceTimersByTimeAsync(50);
      // Both pending baselines captured in 1 batched Stage-1 GraphQL call!
      expect(fetchCalls).toBe(1);
      expect(readWorkspaceSnooze(ws1.metadata)?.github?.status).toBe("watching");
      expect(readWorkspaceSnooze(ws2.metadata)?.github?.status).toBe("watching");

      // Next poll 60s later: exact reviewThreadsCount (7 & 3) matched probeMemory -> only 1 Stage-1 probe, 0 Stage-2 calls!
      await vi.advanceTimersByTimeAsync(60_500);
      expect(fetchCalls).toBe(2);

      // Paseo runtime reports PR #10 merged -> settles instantly with 0 additional GitHub API calls!
      ws1.githubRuntime = {
        refreshedAt: "2026-12-10T12:01:10.000Z",
        pullRequest: {
          number: 10,
          url: "https://github.com/org/repo/pull/10",
          state: "MERGED",
          isMerged: true,
        },
      };
      workspaceListener?.({ kind: "upsert", workspace: { ...ws1 } });
      await vi.advanceTimersByTimeAsync(50);

      expect(fetchCalls).toBe(2);
      expect(readWorkspaceSnooze(ws1.metadata)).toBeNull();
      expect(readSidebarState(ws1.metadata).settled).toBe(true);
      expect(readSidebarState(ws1.metadata).settledReason).toBe("pr_merged");
    } finally {
      await monitor.stop();
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("batches Stage-2 detail fetches with piggybacked viewer login, coalesces startup probes, and isolates per-host rate limits", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-10T12:00:00.000Z"));
    const originalFetch = globalThis.fetch;

    // 1. Verify fetchPrMergeInfoBatch groups same-repo PRs in a single GraphQL request.
    const mergeBatchQueries: string[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
      mergeBatchQueries.push(parsed.query ?? "");
      return new Response(
        JSON.stringify({
          data: {
            rateLimit: { remaining: 4990, resetAt: "2026-12-10T13:00:00.000Z" },
            r0: {
              m0: { state: "MERGED", headRefName: "feat/a", baseRefName: "main", headRefOid: "shaA" },
              m1: { state: "OPEN", headRefName: "feat/b", baseRefName: "main", headRefOid: "shaB" },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof globalThis.fetch;

    const authForBatch = new GitHubAuthStore();
    const batchSettings = { ...DEFAULT_HOST_SETTINGS, githubToken: "ghp_test" };
    const mergeBatch = await fetchPrMergeInfoBatch(
      "github.com",
      [
        { key: "pr1", target: { host: "github.com", owner: "org", repo: "repo", number: 1 } },
        { key: "pr2", target: { host: "github.com", owner: "org", repo: "repo", number: 2 } },
      ],
      authForBatch,
      batchSettings,
    );
    expect(mergeBatchQueries).toHaveLength(1);
    expect(mergeBatchQueries[0]!.match(/repository\(/g)).toHaveLength(1);
    expect(mergeBatch.snapshots.get("pr1")?.state).toBe("MERGED");
    expect(mergeBatch.snapshots.get("pr2")?.state).toBe("OPEN");

    // 2. End-to-end WorkspaceMonitor:
    //    - Startup coalesces pending baseline (ws1) + separate manual PR (wsManual) into 1 Stage-1 call.
    //    - Runtime-matched manual PR (wsRuntimeManual) makes 0 GitHub API calls.
    //    - Two snoozed PRs getting comments on the same poll run 1 Stage-1 + 1 repo-grouped Stage-2
    //      with piggybacked `viewer { login }` (no separate viewer call!).
    //    - Runtime CI failure wakes snoozed PR immediately with 0 API calls.
    //    - Per-host rate-limit throttle on github.com does not stall ghe.example.com.
    const queriesByHost: Array<{ host: string; query: string }> = [];
    let dotComStage1Count = 0;

    const makeWs = (
      id: string,
      metadata: Record<string, unknown>,
      githubRuntime?: {
        refreshedAt: string;
        pullRequest: {
          number: number;
          url: string;
          state: string;
          isMerged: boolean;
          checksStatus?: "none" | "pending" | "success" | "failure";
        };
      },
    ) => ({
      id,
      projectId: "proj_1",
      projectKind: "git" as const,
      workspaceKind: "worktree" as const,
      projectRootPath: "/tmp/repo",
      workspaceDirectory: `/tmp/${id}`,
      name: id,
      title: id,
      status: "done" as const,
      background: false,
      archivingAt: null,
      pinnedAt: null,
      createdAt: "2026-12-10T10:00:00.000Z",
      lastUserMessageAt: "2026-12-10T11:00:00.000Z",
      statusEnteredAt: "2026-12-10T11:00:00.000Z",
      activityAt: "2026-12-10T11:00:00.000Z",
      githubRuntime,
      metadata,
    });

    const pr101 = parseGitHubUrl("https://github.com/org/repo/pull/101")!;
    const pr102 = parseGitHubUrl("https://github.com/org/repo/pull/102")!;
    const pr103 = parseGitHubUrl("https://github.com/org/repo/pull/103")!;
    const pr104 = parseGitHubUrl("https://github.com/org/repo/pull/104")!;
    const prGhe = parseGitHubUrl("https://ghe.example.com/corp/app/pull/5")!;

    const ws1 = makeWs("ws_101", {
      [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE },
      [SNOOZE_META_KEY]: {
        mode: "github",
        snoozedAt: "2026-12-10T11:59:00.000Z",
        snoozedUntil: null,
        github: {
          target: pr101,
          triggers: { ...DEFAULT_GITHUB_TRIGGERS, reviews: false, commits: false, checks: true },
          baseline: null,
          status: "pending_baseline",
          checkRequestedAt: null,
          lastError: null,
        },
      } satisfies WorkspaceSnooze,
    });
    const ws2 = makeWs("ws_102", {
      [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE },
      [SNOOZE_META_KEY]: {
        mode: "github",
        snoozedAt: "2026-12-10T11:59:00.000Z",
        snoozedUntil: null,
        github: {
          target: pr102,
          triggers: { ...DEFAULT_GITHUB_TRIGGERS, reviews: false, commits: false, checks: true },
          baseline: {
            capturedAt: "2026-12-10T11:59:05.000Z",
            prState: "OPEN",
            updatedAt: "2026-12-10T11:00:00.000Z",
            headSha: "sha102",
            lastCommentAt: "2026-12-10T11:59:00.000Z",
            lastReviewAt: "2026-12-10T11:59:00.000Z",
            checksState: "running",
          },
          status: "watching",
          checkRequestedAt: null,
          lastError: null,
        },
      } satisfies WorkspaceSnooze,
    });
    const wsManual = makeWs("ws_103", {
      [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, githubTarget: pr103 },
    });
    const wsRuntimeManual = makeWs(
      "ws_104",
      {
        [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, githubTarget: pr104 },
      },
      {
        refreshedAt: "2026-12-10T11:59:30.000Z",
        pullRequest: {
          number: 104,
          url: "https://github.com/org/repo/pull/104",
          state: "OPEN",
          isMerged: false,
          checksStatus: "success",
        },
      },
    );
    const wsGhe = makeWs("ws_ghe", {
      [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE },
      [SNOOZE_META_KEY]: {
        mode: "github",
        snoozedAt: "2026-12-10T11:59:00.000Z",
        snoozedUntil: null,
        github: {
          target: prGhe,
          triggers: { ...DEFAULT_GITHUB_TRIGGERS, reviews: false, commits: false, checks: false },
          baseline: {
            capturedAt: "2026-12-10T11:59:05.000Z",
            prState: "OPEN",
            updatedAt: "2026-12-10T11:00:00.000Z",
            headSha: "shaghe",
            lastCommentAt: "2026-12-10T11:59:00.000Z",
            lastReviewAt: "2026-12-10T11:59:00.000Z",
            checksState: null,
          },
          status: "watching",
          checkRequestedAt: null,
          lastError: null,
        },
      } satisfies WorkspaceSnooze,
    });

    const allWs = [ws1, ws2, wsManual, wsRuntimeManual, wsGhe];
    const wsById = new Map(allWs.map((w) => [w.id, w]));
    let workspaceListener: ((update: unknown) => void) | null = null;

    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const urlStr = String(url);
      const host = urlStr.includes("ghe.example.com") ? "ghe.example.com" : "github.com";
      const query = (JSON.parse(String(init?.body ?? "{}")) as { query?: string }).query ?? "";
      queriesByHost.push({ host, query });

      if (host === "ghe.example.com") {
        return new Response(
          JSON.stringify({
            data: {
              rateLimit: { remaining: 4999, resetAt: "2026-12-10T13:00:00.000Z" },
              r0: {
                t0: {
                  state: "OPEN",
                  isDraft: false,
                  updatedAt: "2026-12-10T11:00:00.000Z",
                  mergedAt: null,
                  closedAt: null,
                  comments: { totalCount: 0 },
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // Batched Stage-2 detail query for github.com (contains d0:/d1: aliases & piggybacked viewer)
      if (query.includes("d0:")) {
        return new Response(
          JSON.stringify({
            data: {
              // Throttle github.com to 4x (240s) via Stage-2 rateLimit feedback!
              rateLimit: { remaining: 100, resetAt: "2026-12-10T13:00:00.000Z" },
              viewer: { login: "alice" },
              r0: {
                d0: {
                  state: "OPEN",
                  isDraft: false,
                  updatedAt: "2026-12-10T12:00:30.000Z",
                  mergedAt: null,
                  closedAt: null,
                  headRefOid: "sha101",
                  headRefName: "feat/101",
                  baseRefName: "main",
                  reviewDecision: null,
                  comments: {
                    nodes: [
                      {
                        id: "c_bob",
                        createdAt: "2026-12-10T12:00:30.000Z",
                        url: "https://github.com/org/repo/pull/101#issuecomment-1",
                        author: { __typename: "User", login: "bob" },
                      },
                    ],
                  },
                },
                d1: {
                  state: "OPEN",
                  isDraft: false,
                  updatedAt: "2026-12-10T12:00:30.000Z",
                  mergedAt: null,
                  closedAt: null,
                  headRefOid: "sha102",
                  headRefName: "feat/102",
                  baseRefName: "main",
                  reviewDecision: null,
                  comments: {
                    nodes: [
                      {
                        id: "c_self",
                        createdAt: "2026-12-10T12:00:30.000Z",
                        url: "https://github.com/org/repo/pull/102#issuecomment-2",
                        author: { __typename: "User", login: "alice" },
                      },
                    ],
                  },
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      dotComStage1Count += 1;
      // Call 1 (startup): coalesces ws1 (pull/101) + wsManual (pull/103) — never queries pull/104!
      if (dotComStage1Count === 1) {
        return new Response(
          JSON.stringify({
            data: {
              rateLimit: { remaining: 4999, resetAt: "2026-12-10T13:00:00.000Z" },
              r0: {
                t0: {
                  state: "OPEN",
                  isDraft: false,
                  updatedAt: "2026-12-10T11:00:00.000Z",
                  mergedAt: null,
                  closedAt: null,
                  comments: { totalCount: 0 },
                  reviewThreads: { totalCount: 0 },
                  commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] },
                },
                t1: {
                  state: "OPEN",
                  isDraft: false,
                  updatedAt: "2026-12-10T11:00:00.000Z",
                  mergedAt: null,
                  closedAt: null,
                  reviewDecision: "REVIEW_REQUIRED",
                  commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
                },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      // Call 2 (60s poll): both ws1 (t0) and ws2 (t1) have new comments; wsManual (t2) unchanged
      return new Response(
        JSON.stringify({
          data: {
            rateLimit: { remaining: 4998, resetAt: "2026-12-10T13:00:00.000Z" },
            r0: {
              t0: {
                state: "OPEN",
                isDraft: false,
                updatedAt: "2026-12-10T12:00:30.000Z",
                mergedAt: null,
                closedAt: null,
                comments: { totalCount: 1 },
                reviewThreads: { totalCount: 0 },
                commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] },
              },
              t1: {
                state: "OPEN",
                isDraft: false,
                updatedAt: "2026-12-10T12:00:30.000Z",
                mergedAt: null,
                closedAt: null,
                comments: { totalCount: 1 },
                reviewThreads: { totalCount: 0 },
                commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] },
              },
              t2: {
                state: "OPEN",
                isDraft: false,
                updatedAt: "2026-12-10T11:00:00.000Z",
                mergedAt: null,
                closedAt: null,
                reviewDecision: "REVIEW_REQUIRED",
                commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
              },
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof globalThis.fetch;

    const authStore = new GitHubAuthStore();
    vi.spyOn(authStore, "resolveAuthDetailed").mockImplementation(async (host) => ({
      auth: { host: host.toLowerCase(), token: `tok_${host.toLowerCase()}`, source: "gh" },
      error: null,
    }));

    const fakePaseo = {
      workspaces: {
        subscribe: (cb: (update: unknown) => void) => {
          workspaceListener = cb;
          return () => {
            workspaceListener = null;
          };
        },
        list: async () => ({
          entries: allWs,
          subscription: { release: async () => {} },
        }),
        ref: (id: string) => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            const target = wsById.get(id)!;
            target.metadata = { ...target.metadata, ...patch };
          },
        }),
      },
      agents: { list: async () => ({ entries: [] }) },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      authStore,
    );
    monitor.updateSettings({
      ...DEFAULT_HOST_SETTINGS,
      pollIntervalSeconds: 60,
      inactivitySettleDays: 0,
    });

    try {
      await monitor.start();
      await vi.advanceTimersByTimeAsync(50);

      // Startup coalesced ws1 pending baseline + wsManual into 1 Stage-1 call, skipping wsRuntimeManual (#104)!
      expect(queriesByHost).toHaveLength(1);
      expect(queriesByHost[0]!.host).toBe("github.com");
      expect(queriesByHost[0]!.query).toContain("pullRequest(number: 101)");
      expect(queriesByHost[0]!.query).toContain("pullRequest(number: 103)");
      expect(queriesByHost[0]!.query).not.toContain("pullRequest(number: 104)");
      expect(readWorkspaceSnooze(ws1.metadata)?.github?.status).toBe("watching");
      expect(parseWorkspacePrValue(wsRuntimeManual.metadata[PR_META_KEY])?.checksState).toBe("passed");

      // Poll #1 at 60s: 1 Stage-1 on github.com + 1 batched Stage-2 on github.com (with viewer { login }) + 1 Stage-1 on ghe.example.com.
      await vi.advanceTimersByTimeAsync(60_500);
      const dotComStage2 = queriesByHost.filter((q) => q.host === "github.com" && q.query.includes("d0:"));
      expect(dotComStage2).toHaveLength(1);
      expect(dotComStage2[0]!.query).toContain("viewer { login }");
      expect(dotComStage2[0]!.query.match(/repository\(/g)).toHaveLength(1);
      expect(authStore.getCachedSelfLogin("github.com")).toBe("alice");

      // ws1 woke on @bob's comment; ws2 ignored @alice's self comment and stayed snoozed.
      expect(readWorkspaceSnooze(ws1.metadata)).toBeNull();
      expect(readSidebarState(ws1.metadata).woke?.summary).toContain("@bob");
      expect(readWorkspaceSnooze(ws2.metadata)?.github?.status).toBe("watching");

      // Poll #2 at +60s: github.com was throttled to 240s by Stage-2 remaining=100 -> SKIPPED!
      // ghe.example.com is unaffected and polls on schedule!
      const dotComCountBefore = queriesByHost.filter((q) => q.host === "github.com").length;
      const gheCountBefore = queriesByHost.filter((q) => q.host === "ghe.example.com").length;
      await vi.advanceTimersByTimeAsync(60_500);
      expect(queriesByHost.filter((q) => q.host === "github.com").length).toBe(dotComCountBefore);
      expect(queriesByHost.filter((q) => q.host === "ghe.example.com").length).toBe(gheCountBefore + 1);

      // Runtime CI failure on ws2 wakes immediately with 0 additional API calls!
      const totalCallsBeforeRuntimeChecks = queriesByHost.length;
      ws2.githubRuntime = {
        refreshedAt: "2026-12-10T12:02:10.000Z",
        pullRequest: {
          number: 102,
          url: "https://github.com/org/repo/pull/102",
          state: "OPEN",
          isMerged: false,
          checksStatus: "failure",
        },
      };
      workspaceListener?.({ kind: "upsert", workspace: { ...ws2 } });
      await vi.advanceTimersByTimeAsync(50);
      expect(queriesByHost.length).toBe(totalCallsBeforeRuntimeChecks);
      expect(readWorkspaceSnooze(ws2.metadata)).toBeNull();
      expect(readSidebarState(ws2.metadata).woke?.reason).toBe("github_checks");
    } finally {
      await monitor.stop();
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });
});

describe("Opt-in triage shelves & sticky Review mode", () => {
  it("defaults to off and parses legacy saved layout settings cleanly", () => {
    const parsed = sidebarLayoutSettings.schema.parse({
      collapsedShelves: { snoozed: false, settled: true, hidden: true },
    });
    expect(parsed.triageShelves).toBe(false);
    expect(parsed.stickyReview).toBe(false);
    expect(parsed.collapsedShelves).toEqual({
      action: false,
      review: false,
      running: false,
      snoozed: false,
      settled: true,
      hidden: true,
    });
  });

  it("routes workspaces into Pinned > Action > Review > Running > Snoozed > Settled > Hidden when triageShelves is enabled", () => {
    const nowMs = Date.parse("2026-12-10T16:00:00.000Z");
    const actionState: WorkspaceSidebarState = {
      ...DEFAULT_SIDEBAR_STATE,
      action: true,
      actionAt: "2026-12-10T14:00:00.000Z",
    };

    // Running & waiting go to Running unless pinned/snoozed/hidden
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "running" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        nowMs,
        triageShelves: true,
      }),
    ).toBe("running");
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "waiting" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        nowMs,
        triageShelves: true,
      }),
    ).toBe("running");
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: "2026-12-01T00:00:00.000Z", indicator: "running" },
        state: DEFAULT_SIDEBAR_STATE,
        snooze: null,
        nowMs,
        triageShelves: true,
      }),
    ).toBe("pinned");

    // Flagged Action item stays in Action while idle, and resumes to Running / Review on reply or input
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "done", lastPromptAt: "2026-12-10T13:00:00.000Z" },
        state: actionState,
        snooze: null,
        nowMs,
        triageShelves: true,
      }),
    ).toBe("action");
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "running", lastPromptAt: "2026-12-10T14:05:00.000Z" },
        state: actionState,
        snooze: null,
        nowMs,
        triageShelves: true,
      }),
    ).toBe("running");
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "done", lastPromptAt: "2026-12-10T14:05:00.000Z" },
        state: actionState,
        snooze: null,
        nowMs,
        triageShelves: true,
      }),
    ).toBe("review");
    expect(
      resolveWorkspaceSection({
        snapshot: { pinnedAt: null, indicator: "needs_input" },
        state: actionState,
        snooze: null,
        nowMs,
        triageShelves: true,
      }),
    ).toBe("review");

    // Attention, clicked/read done, needs_input, and failed all route to Review
    for (const indicator of ["attention", "done", "needs_input", "failed"] as const) {
      expect(
        resolveWorkspaceSection({
          snapshot: { pinnedAt: null, indicator },
          state: DEFAULT_SIDEBAR_STATE,
          snooze: null,
          nowMs,
          triageShelves: true,
        }),
      ).toBe("review");
    }

    // Single-pass query matches classifyWorkspaces in triage mode
    const fixtures: PluginWorkspaceSnapshot[] = [
      makeWorkspace("pin", { pinnedAt: "2026-12-10T10:00:00.000Z" }),
      makeWorkspace("act-2", {
        metadata: {
          [STATE_META_KEY]: {
            ...actionState,
            actionOrderKey: "00002000",
          },
        },
      }),
      makeWorkspace("act-1", {
        metadata: {
          [STATE_META_KEY]: {
            ...actionState,
            actionOrderKey: "00001000",
          },
        },
      }),
      makeWorkspace("rev-1", { createdAt: "2026-12-10T11:00:00.000Z" }),
      makeWorkspace("run-1", { indicator: "running", statusEnteredAt: "2026-12-10T15:00:00.000Z" }),
    ];
    const expected = classifyWorkspaces(fixtures, { nowMs, triageShelves: true });
    const query = createSidebarWorkspaceQuery({ nowMs, triageShelves: true });
    const sorted = fixtures.filter(query.where).sort(query.orderBy);
    expect(sorted.map((w) => w.id)).toEqual([
      ...expected.pinned.map((x) => x.snapshot.id),
      ...expected.action.map((x) => x.snapshot.id),
      ...expected.review.map((x) => x.snapshot.id),
      ...expected.running.map((x) => x.snapshot.id),
    ]);
    expect(expected.action.map((x) => x.snapshot.id)).toEqual(["act-1", "act-2"]);
  });

  it("keeps read-done rows prominent and preserves Woke/Action until replied or running when stickyReview is enabled", () => {
    expect(
      shouldRecedeWorkspace({
        indicator: "done",
        isWoke: false,
        isSelected: false,
        stickyReview: false,
      }),
    ).toBe(true);
    expect(
      shouldRecedeWorkspace({
        indicator: "done",
        isWoke: false,
        isSelected: false,
        stickyReview: true,
      }),
    ).toBe(false);
    expect(
      shouldRecedeWorkspace({
        indicator: "running",
        isWoke: false,
        isSelected: false,
        stickyReview: true,
      }),
    ).toBe(true);

    const wokeState: WorkspaceSidebarState = {
      ...DEFAULT_SIDEBAR_STATE,
      woke: {
        at: "2026-12-10T12:00:00.000Z",
        reason: "github_comment",
        summary: "Comment from @bob",
        actor: "bob",
        url: "https://github.com/org/repo/pull/1#comment-1",
      },
    };
    const actionState: WorkspaceSidebarState = {
      ...DEFAULT_SIDEBAR_STATE,
      action: true,
      actionAt: "2026-12-10T12:00:00.000Z",
    };

    expect(
      isWokeClearedByActivity({
        state: wokeState,
        indicator: "done",
        lastPromptAt: "2026-12-10T11:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      isWokeClearedByActivity({
        state: wokeState,
        indicator: "done",
        lastPromptAt: "2026-12-10T12:05:00.000Z",
      }),
    ).toBe(true);
    expect(
      isActionWorkspaceResumed({
        state: actionState,
        indicator: "done",
        lastPromptAt: "2026-12-10T11:00:00.000Z",
      }),
    ).toBe(false);
    expect(
      isActionWorkspaceResumed({
        state: actionState,
        indicator: "done",
        lastPromptAt: "2026-12-10T12:05:00.000Z",
      }),
    ).toBe(true);
  });

  it("protects Action items from inactivity auto-settle", () => {
    const nowMs = Date.parse("2026-12-20T12:00:00.000Z");
    const actionState: WorkspaceSidebarState = {
      ...DEFAULT_SIDEBAR_STATE,
      action: true,
      actionAt: "2026-12-01T12:00:00.000Z",
    };

    const decision = evaluateAutoSettleCandidate({
      workspace: {
        id: "ws-action",
        status: "done",
        createdAt: "2026-12-01T10:00:00.000Z",
        lastPromptAt: "2026-12-01T10:00:00.000Z",
      },
      state: actionState,
      snooze: null,
      pr: null,
      settings: { ...DEFAULT_HOST_SETTINGS, inactivitySettleDays: 3 },
      nowMs,
    });
    expect(decision.shouldSettle).toBe(false);
  });
});

describe("Multi-PR / multi-issue GitHub snooze", () => {
  it("parses and deduplicates multiple GitHub URLs and formats compact multi-target badges", () => {
    const parsed = parseGitHubUrls(
      "https://github.com/org/repo/pull/101, https://github.com/org/repo/pull/102\nhttps://github.com/org/repo/pull/101 https://github.com/org/other/issues/55",
    );
    expect(parsed.invalid).toEqual([]);
    expect(parsed.targets.map((t) => `${t.kind}:${t.owner}/${t.repo}#${t.number}`)).toEqual([
      "pr:org/repo#101",
      "pr:org/repo#102",
      "issue:org/other#55",
    ]);

    const withInvalid = parseGitHubUrls(
      "https://github.com/org/repo/pull/101 not-a-url",
    );
    expect(withInvalid.targets).toHaveLength(1);
    expect(withInvalid.invalid).toEqual(["not-a-url"]);

    const multiSnooze: WorkspaceSnooze = {
      mode: "github",
      snoozedAt: "2026-12-10T10:00:00.000Z",
      snoozedUntil: null,
      github: {
        target: parsed.targets[0]!,
        targets: parsed.targets.map((target) => ({ target, baseline: null })),
        triggers: DEFAULT_GITHUB_TRIGGERS,
        baseline: null,
        status: "pending_baseline",
        checkRequestedAt: null,
        lastError: null,
      },
    };
    const roundTripped = readWorkspaceSnooze({ [SNOOZE_META_KEY]: multiSnooze });
    expect(roundTripped?.github?.targets).toHaveLength(3);
    expect(getGitHubSnoozeWatches(roundTripped!.github!)).toHaveLength(3);
    expect(formatSnoozeBadge(roundTripped!, Date.parse("2026-12-10T12:00:00.000Z"))).toBe(
      "#101 +2",
    );

    const savedState = readSidebarState({
      [STATE_META_KEY]: {
        ...DEFAULT_SIDEBAR_STATE,
        githubTargets: parsed.targets,
      },
    });
    expect(resolveEffectiveGitHubTargets(savedState, null).map((t) => t.number)).toEqual([
      101, 102, 55,
    ]);
  });

  it("tags multi-target wake summaries with #number and avoids auto-settling when one of multiple PRs merges", () => {
    const pr1 = parseGitHubUrl("https://github.com/org/repo/pull/101")!;
    const pr2 = parseGitHubUrl("https://github.com/org/repo/pull/102")!;
    const baseline = {
      capturedAt: "2026-12-10T10:00:00.000Z",
      prState: "OPEN",
      updatedAt: "2026-12-10T09:50:00.000Z",
      headSha: "aaa111",
      lastCommentAt: "2026-12-10T09:50:00.000Z",
      lastReviewAt: "2026-12-10T09:50:00.000Z",
      checksState: null,
    };
    const github: GitHubSnooze = {
      target: pr2,
      triggers: DEFAULT_GITHUB_TRIGGERS,
      baseline,
      status: "watching",
      checkRequestedAt: null,
      lastError: null,
    };
    const snooze: WorkspaceSnooze = {
      mode: "github",
      snoozedAt: "2026-12-10T10:00:00.000Z",
      snoozedUntil: null,
      github,
    };

    // Merging PR #102 while another PR is still open wakes (instead of auto-settling or ignoring)
    const mergedWhileOtherOpen = evaluateGitHubActivity({
      snooze,
      github,
      state: DEFAULT_SIDEBAR_STATE,
      detail: {
        target: pr2,
        state: "MERGED",
        isDraft: false,
        updatedAt: "2026-12-10T10:15:00.000Z",
        headSha: "aaa111",
        checksState: "passed",
        reviewDecision: "approved",
        comments: [],
        reviews: [],
        commits: [],
      },
      selfLogin: "alice",
      settings: { ...DEFAULT_HOST_SETTINGS, settleOnPrMerged: true },
      nowIso: "2026-12-10T10:16:00.000Z",
      isMultiTarget: true,
      allowAutoSettle: false,
    });
    expect(mergedWhileOtherOpen.kind).toBe("wake");
    if (mergedWhileOtherOpen.kind === "wake") {
      expect(mergedWhileOtherOpen.woke.summary).toBe("PR #102 merged");
    }

    // Merging the final open PR in a multi-PR snooze honors settleOnPrMerged (auto-settle when on, wake when off)
    const mergedFinalAutoSettle = evaluateGitHubActivity({
      snooze,
      github,
      state: DEFAULT_SIDEBAR_STATE,
      detail: {
        target: pr2,
        state: "MERGED",
        isDraft: false,
        updatedAt: "2026-12-10T10:15:00.000Z",
        headSha: "aaa111",
        checksState: "passed",
        reviewDecision: "approved",
        comments: [],
        reviews: [],
        commits: [],
      },
      selfLogin: "alice",
      settings: { ...DEFAULT_HOST_SETTINGS, settleOnPrMerged: true },
      nowIso: "2026-12-10T10:16:00.000Z",
      isMultiTarget: true,
      allowAutoSettle: true,
    });
    expect(mergedFinalAutoSettle).toEqual({ kind: "auto_settle", reason: "pr_merged" });

    const mergedFinalWake = evaluateGitHubActivity({
      snooze,
      github,
      state: DEFAULT_SIDEBAR_STATE,
      detail: {
        target: pr2,
        state: "MERGED",
        isDraft: false,
        updatedAt: "2026-12-10T10:15:00.000Z",
        headSha: "aaa111",
        checksState: "passed",
        reviewDecision: "approved",
        comments: [],
        reviews: [],
        commits: [],
      },
      selfLogin: "alice",
      settings: { ...DEFAULT_HOST_SETTINGS, settleOnPrMerged: false },
      nowIso: "2026-12-10T10:16:00.000Z",
      isMultiTarget: true,
      allowAutoSettle: true,
    });
    expect(mergedFinalWake.kind).toBe("wake");
    if (mergedFinalWake.kind === "wake") {
      expect(mergedFinalWake.woke.summary).toBe("PR #102 merged");
    }

    // Comment on PR #102 wakes with `#102:` prefix and links directly to PR #102
    const commentOutcome = evaluateGitHubActivity({
      snooze,
      github: { ...github, target: pr1 },
      state: DEFAULT_SIDEBAR_STATE,
      detail: {
        target: pr1,
        state: "OPEN",
        isDraft: false,
        updatedAt: "2026-12-10T10:15:00.000Z",
        headSha: "aaa111",
        checksState: null,
        reviewDecision: null,
        comments: [
          {
            createdAt: "2026-12-10T10:15:00.000Z",
            actor: { login: "bob", email: null, isBot: false },
            url: "https://github.com/org/repo/pull/101#issuecomment-9",
          },
        ],
        reviews: [],
        commits: [],
      },
      selfLogin: "alice",
      settings: DEFAULT_HOST_SETTINGS,
      nowIso: "2026-12-10T10:16:00.000Z",
      isMultiTarget: true,
    });
    expect(commentOutcome.kind).toBe("wake");
    if (commentOutcome.kind === "wake") {
      expect(commentOutcome.woke.summary).toBe("#101: Comment from @bob");
      expect(commentOutcome.woke.url).toBe("https://github.com/org/repo/pull/101#issuecomment-9");
    }
  });

  it("polls multiple PRs in a single snoozed workspace and wakes when any of them has activity", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    try {
      vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
      const pr1 = parseGitHubUrl("https://github.com/org/repo/pull/201")!;
      const pr2 = parseGitHubUrl("https://github.com/org/repo/pull/202")!;
      const ws = {
        id: "ws-multi",
        name: "multi-pr",
        title: "Review multiple PRs",
        projectId: "proj-1",
        projectKind: "git" as const,
        projectRootPath: "/tmp/repo",
        workspaceDirectory: "/tmp/repo",
        background: false,
        archivingAt: null,
        pinnedAt: null,
        createdAt: "2026-12-10T10:00:00.000Z",
        status: "done" as const,
        statusEnteredAt: "2026-12-10T11:00:00.000Z",
        lastUserMessageAt: "2026-12-10T11:00:00.000Z",
        activityAt: "2026-12-10T11:00:00.000Z",
        metadata: {
          [STATE_META_KEY]: {
            ...DEFAULT_SIDEBAR_STATE,
            githubTargets: [pr1, pr2],
          },
          [SNOOZE_META_KEY]: {
            mode: "github",
            snoozedAt: "2026-12-10T11:55:00.000Z",
            snoozedUntil: null,
            github: {
              target: pr1,
              targets: [
                { target: pr1, baseline: null },
                { target: pr2, baseline: null },
              ],
              triggers: DEFAULT_GITHUB_TRIGGERS,
              baseline: null,
              status: "pending_baseline",
              checkRequestedAt: null,
              lastError: null,
            },
          } satisfies WorkspaceSnooze,
        } as Record<string, unknown>,
      };

      let pollStep = 0;
      globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
        const q = body.query ?? "";
        if (q.includes("d0:")) {
          return new Response(
            JSON.stringify({
              data: {
                viewer: { login: "alice" },
                r0: {
                  d0: {
                    state: "OPEN",
                    isDraft: false,
                    updatedAt: "2026-12-10T12:01:00.000Z",
                    mergedAt: null,
                    closedAt: null,
                    headRefOid: "sha-202",
                    headRefName: "feat/202",
                    baseRefName: "main",
                    reviewDecision: null,
                    comments: {
                      nodes: [
                        {
                          id: "c_carol",
                          createdAt: "2026-12-10T12:01:00.000Z",
                          url: "https://github.com/org/repo/pull/202#issuecomment-5",
                          author: { login: "carol", __typename: "User" },
                        },
                      ],
                    },
                    reviews: { nodes: [] },
                    reviewThreads: { nodes: [] },
                    commits: { nodes: [] },
                  },
                },
                rateLimit: { remaining: 4900, resetAt: "2026-12-10T13:00:00.000Z" },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        pollStep += 1;
        // First probe captures baselines for both PR #201 and PR #202;
        // Second probe reports a new comment on PR #202 while PR #201 is quiet!
        const p202Updated =
          pollStep === 1 ? "2026-12-10T11:50:00.000Z" : "2026-12-10T12:01:00.000Z";
        const p202Comments = pollStep === 1 ? 0 : 1;
        return new Response(
          JSON.stringify({
            data: {
              r0: {
                t0: {
                  state: "OPEN",
                  isDraft: false,
                  updatedAt: "2026-12-10T11:50:00.000Z",
                  headRefOid: "sha-201",
                  comments: { totalCount: 0 },
                  reviews: { totalCount: 0 },
                  reviewThreads: { totalCount: 0 },
                },
                t1: {
                  state: "OPEN",
                  isDraft: false,
                  updatedAt: p202Updated,
                  headRefOid: "sha-202",
                  comments: { totalCount: p202Comments },
                  reviews: { totalCount: 0 },
                  reviewThreads: { totalCount: 0 },
                },
              },
              rateLimit: { remaining: 4900, resetAt: "2026-12-10T13:00:00.000Z" },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const fakePaseo = {
        workspaces: {
          list: vi.fn(async () => ({
            entries: [ws],
            subscription: { release: async () => {} },
          })),
          subscribe: vi.fn(() => () => {}),
          ref: vi.fn(() => ({
            setMetadata: vi.fn(async (patch: Record<string, unknown>) => {
              ws.metadata = { ...ws.metadata, ...patch };
            }),
            setPinned: vi.fn(async () => {}),
          })),
        },
        projects: {
          list: vi.fn(async () => ({ projects: [] })),
          subscribe: vi.fn(() => () => {}),
        },
        agents: {
          list: vi.fn(async () => ({ entries: [] })),
        },
      };

      const authStore = new GitHubAuthStore();
      vi.spyOn(authStore, "resolveAuthDetailed").mockImplementation(async (host) => ({
        auth: { host: host.toLowerCase(), token: "ghp_test", source: "pat" },
        error: null,
      }));
      const monitor = new WorkspaceMonitor(
        fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
        authStore,
      );
      monitor.updateSettings({
        ...DEFAULT_HOST_SETTINGS,
        githubToken: "ghp_test",
        githubHost: "github.com",
        pollIntervalSeconds: 60,
      });

      await monitor.start();
      await vi.advanceTimersByTimeAsync(50);
      // Both baselines captured in 1 batched probe!
      const afterBaseline = readWorkspaceSnooze(ws.metadata);
      expect(afterBaseline?.github?.status).toBe("watching");
      expect(afterBaseline?.github?.targets?.every((t) => t.baseline !== null)).toBe(true);

      // Next poll detects activity on PR #202 and wakes the workspace with `#202:` summary!
      await vi.advanceTimersByTimeAsync(60_500);
      expect(readWorkspaceSnooze(ws.metadata)).toBeNull();
      const woke = readSidebarState(ws.metadata).woke;
      expect(woke?.summary).toBe("#202: Comment from @carol");
      expect(woke?.url).toBe("https://github.com/org/repo/pull/202#issuecomment-5");

      await monitor.stop();
    } finally {
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("wakes on partial multi-PR merge and honors settleOnPrMerged once all watched PRs are merged", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    try {
      vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
      const pr1 = parseGitHubUrl("https://github.com/org/repo/pull/301")!;
      const pr2 = parseGitHubUrl("https://github.com/org/repo/pull/302")!;
      const pr3 = parseGitHubUrl("https://github.com/org/repo/pull/303")!;
      const pr4 = parseGitHubUrl("https://github.com/org/repo/pull/304")!;
      const openBaseline = {
        capturedAt: "2026-12-10T11:55:00.000Z",
        prState: "OPEN",
        updatedAt: "2026-12-10T11:50:00.000Z",
        headSha: "sha-open",
        lastCommentAt: "2026-12-10T11:50:00.000Z",
        lastReviewAt: "2026-12-10T11:50:00.000Z",
        checksState: null,
      };
      const mergedBaseline = { ...openBaseline, prState: "MERGED" };

      const wsPartial = {
        id: "ws-partial",
        name: "partial",
        title: "Two open PRs",
        projectId: "proj-1",
        projectKind: "git" as const,
        projectRootPath: "/tmp/repo",
        workspaceDirectory: "/tmp/repo",
        background: false,
        archivingAt: null,
        pinnedAt: null,
        createdAt: "2026-12-10T10:00:00.000Z",
        status: "done" as const,
        statusEnteredAt: "2026-12-10T11:00:00.000Z",
        lastUserMessageAt: "2026-12-10T11:00:00.000Z",
        activityAt: "2026-12-10T11:00:00.000Z",
        metadata: {
          [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE },
          [SNOOZE_META_KEY]: {
            mode: "github",
            snoozedAt: "2026-12-10T11:55:00.000Z",
            snoozedUntil: null,
            github: {
              target: pr1,
              targets: [
                { target: pr1, baseline: openBaseline },
                { target: pr2, baseline: openBaseline },
              ],
              triggers: DEFAULT_GITHUB_TRIGGERS,
              baseline: openBaseline,
              status: "watching",
              checkRequestedAt: null,
              lastError: null,
            },
          } satisfies WorkspaceSnooze,
        } as Record<string, unknown>,
      };

      const wsAllMerged = {
        ...wsPartial,
        id: "ws-all-merged",
        name: "all-merged",
        title: "Last open PR merges",
        metadata: {
          [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE },
          [SNOOZE_META_KEY]: {
            mode: "github",
            snoozedAt: "2026-12-10T11:55:00.000Z",
            snoozedUntil: null,
            github: {
              target: pr1,
              targets: [
                { target: pr1, baseline: mergedBaseline },
                { target: pr3, baseline: openBaseline },
              ],
              triggers: DEFAULT_GITHUB_TRIGGERS,
              baseline: mergedBaseline,
              status: "watching",
              checkRequestedAt: null,
              lastError: null,
            },
          } satisfies WorkspaceSnooze,
        } as Record<string, unknown>,
      };

      const wsBothMergeTogether = {
        ...wsPartial,
        id: "ws-both-merged",
        name: "both-merged",
        title: "Both open PRs merge in one poll",
        metadata: {
          [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE },
          [SNOOZE_META_KEY]: {
            mode: "github",
            snoozedAt: "2026-12-10T11:55:00.000Z",
            snoozedUntil: null,
            github: {
              target: pr3,
              targets: [
                { target: pr3, baseline: openBaseline },
                { target: pr4, baseline: openBaseline },
              ],
              triggers: DEFAULT_GITHUB_TRIGGERS,
              baseline: openBaseline,
              status: "watching",
              checkRequestedAt: null,
              lastError: null,
            },
          } satisfies WorkspaceSnooze,
        } as Record<string, unknown>,
      };

      const wsById = new Map([
        [wsPartial.id, wsPartial],
        [wsAllMerged.id, wsAllMerged],
        [wsBothMergeTogether.id, wsBothMergeTogether],
      ]);

      globalThis.fetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            data: {
              r0: {
                t0: {
                  state: "MERGED",
                  isDraft: false,
                  updatedAt: "2026-12-10T12:01:00.000Z",
                  headRefOid: "sha-open",
                  comments: { totalCount: 0 },
                  reviews: { totalCount: 0 },
                  reviewThreads: { totalCount: 0 },
                },
                t1: {
                  state: "OPEN",
                  isDraft: false,
                  updatedAt: "2026-12-10T11:50:00.000Z",
                  headRefOid: "sha-open",
                  comments: { totalCount: 0 },
                  reviews: { totalCount: 0 },
                  reviewThreads: { totalCount: 0 },
                },
                t2: {
                  state: "MERGED",
                  isDraft: false,
                  updatedAt: "2026-12-10T12:01:00.000Z",
                  headRefOid: "sha-open",
                  comments: { totalCount: 0 },
                  reviews: { totalCount: 0 },
                  reviewThreads: { totalCount: 0 },
                },
                t3: {
                  state: "MERGED",
                  isDraft: false,
                  updatedAt: "2026-12-10T12:01:00.000Z",
                  headRefOid: "sha-open",
                  comments: { totalCount: 0 },
                  reviews: { totalCount: 0 },
                  reviewThreads: { totalCount: 0 },
                },
              },
              rateLimit: { remaining: 4900, resetAt: "2026-12-10T13:00:00.000Z" },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const fakePaseo = {
        workspaces: {
          list: vi.fn(async () => ({
            entries: [wsPartial, wsAllMerged, wsBothMergeTogether],
            subscription: { release: async () => {} },
          })),
          subscribe: vi.fn(() => () => {}),
          ref: vi.fn((id: string) => ({
            setMetadata: vi.fn(async (patch: Record<string, unknown>) => {
              const target = wsById.get(id)!;
              target.metadata = { ...target.metadata, ...patch };
            }),
            setPinned: vi.fn(async () => {}),
          })),
        },
        projects: {
          list: vi.fn(async () => ({ projects: [] })),
          subscribe: vi.fn(() => () => {}),
        },
        agents: {
          list: vi.fn(async () => ({ entries: [] })),
        },
      };

      const authStore = new GitHubAuthStore();
      vi.spyOn(authStore, "resolveAuthDetailed").mockImplementation(async (host) => ({
        auth: { host: host.toLowerCase(), token: "ghp_test", source: "pat" },
        error: null,
      }));

      const monitor = new WorkspaceMonitor(
        fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
        authStore,
      );
      monitor.updateSettings({
        ...DEFAULT_HOST_SETTINGS,
        githubToken: "ghp_test",
        githubHost: "github.com",
        pollIntervalSeconds: 60,
        settleOnPrMerged: true,
      });

      await monitor.start();
      await vi.advanceTimersByTimeAsync(60_500);

      // wsPartial: #301 merged while #302 is still OPEN -> woke (not settled!)
      expect(readWorkspaceSnooze(wsPartial.metadata)).toBeNull();
      expect(readSidebarState(wsPartial.metadata).settled).toBe(false);
      expect(readSidebarState(wsPartial.metadata).woke?.summary).toBe("PR #301 merged");

      // wsAllMerged: #301 was already MERGED and #303 just merged -> all watched PRs merged -> auto-settled!
      expect(readWorkspaceSnooze(wsAllMerged.metadata)).toBeNull();
      expect(readSidebarState(wsAllMerged.metadata).settled).toBe(true);
      expect(readSidebarState(wsAllMerged.metadata).settledReason).toBe("pr_merged");

      // wsBothMergeTogether: #303 and #304 both started OPEN and merged in the same poll -> auto-settled!
      expect(readWorkspaceSnooze(wsBothMergeTogether.metadata)).toBeNull();
      expect(readSidebarState(wsBothMergeTogether.metadata).settled).toBe(true);
      expect(readSidebarState(wsBothMergeTogether.metadata).settledReason).toBe("pr_merged");

      await monitor.stop();
    } finally {
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("keeps partial multi-PR merge woken when the merged PR is the workspace's own runtime or linked PR", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    try {
      vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
      const prRuntime = parseGitHubUrl("https://github.com/org/repo/pull/401")!;
      const prOther1 = parseGitHubUrl("https://github.com/org/repo/pull/402")!;
      const prManual = parseGitHubUrl("https://github.com/org/repo/pull/403")!;
      const prOther2 = parseGitHubUrl("https://github.com/org/repo/pull/404")!;
      const openBaseline = {
        capturedAt: "2026-12-10T11:55:00.000Z",
        prState: "OPEN",
        updatedAt: "2026-12-10T11:50:00.000Z",
        headSha: "sha-open",
        lastCommentAt: "2026-12-10T11:50:00.000Z",
        lastReviewAt: "2026-12-10T11:50:00.000Z",
        checksState: null,
      };

      const wsRuntime: Record<string, unknown> = {
        id: "ws-runtime-partial",
        name: "runtime-partial",
        title: "Runtime PR + sibling PR",
        projectId: "proj-1",
        projectKind: "git" as const,
        projectRootPath: "/tmp/repo",
        workspaceDirectory: "/tmp/repo",
        background: false,
        archivingAt: null,
        pinnedAt: null,
        createdAt: "2026-12-10T10:00:00.000Z",
        status: "done" as const,
        statusEnteredAt: "2026-12-10T11:00:00.000Z",
        lastUserMessageAt: "2026-12-10T11:00:00.000Z",
        activityAt: "2026-12-10T11:00:00.000Z",
        githubRuntime: {
          refreshedAt: "2026-12-10T11:55:00.000Z",
          pullRequest: {
            number: 401,
            url: prRuntime.url,
            state: "open",
            isDraft: false,
            isMerged: false,
            checks: [],
            checksStatus: null,
            reviewDecision: null,
            repoOwner: "org",
            repoName: "repo",
          },
        },
        metadata: {
          [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE },
          [SNOOZE_META_KEY]: {
            mode: "github",
            snoozedAt: "2026-12-10T11:55:00.000Z",
            snoozedUntil: null,
            github: {
              target: prRuntime,
              targets: [
                { target: prRuntime, baseline: openBaseline },
                { target: prOther1, baseline: openBaseline },
              ],
              triggers: DEFAULT_GITHUB_TRIGGERS,
              baseline: openBaseline,
              status: "watching",
              checkRequestedAt: null,
              lastError: null,
            },
          } satisfies WorkspaceSnooze,
        } as Record<string, unknown>,
      };

      const wsManual: Record<string, unknown> = {
        id: "ws-manual-partial",
        name: "manual-partial",
        title: "Manual linked PR + sibling PR",
        projectId: "proj-1",
        projectKind: "git" as const,
        projectRootPath: "/tmp/repo",
        workspaceDirectory: "/tmp/repo",
        background: false,
        archivingAt: null,
        pinnedAt: null,
        createdAt: "2026-12-10T10:00:00.000Z",
        status: "done" as const,
        statusEnteredAt: "2026-12-10T11:00:00.000Z",
        lastUserMessageAt: "2026-12-10T11:00:00.000Z",
        activityAt: "2026-12-10T11:00:00.000Z",
        metadata: {
          [STATE_META_KEY]: {
            ...DEFAULT_SIDEBAR_STATE,
            githubTarget: prManual,
            githubTargets: [prManual, prOther2],
          },
          [SNOOZE_META_KEY]: {
            mode: "github",
            snoozedAt: "2026-12-10T11:55:00.000Z",
            snoozedUntil: null,
            github: {
              target: prManual,
              targets: [
                { target: prManual, baseline: openBaseline },
                { target: prOther2, baseline: openBaseline },
              ],
              triggers: DEFAULT_GITHUB_TRIGGERS,
              baseline: openBaseline,
              status: "watching",
              checkRequestedAt: null,
              lastError: null,
            },
          } satisfies WorkspaceSnooze,
        } as Record<string, unknown>,
      };

      const wsById = new Map<string, Record<string, unknown>>([
        [wsRuntime.id as string, wsRuntime],
        [wsManual.id as string, wsManual],
      ]);
      let workspaceListener: ((update: unknown) => void) | null = null;

      globalThis.fetch = vi.fn(async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
        const query = body.query ?? "";
        const aliasMap: Record<string, unknown> = {};
        const aliasRegex = /(t\d+):\s*pullRequest\(number:\s*(\d+)\)/g;
        for (const match of query.matchAll(aliasRegex)) {
          const alias = match[1]!;
          const num = Number(match[2]);
          const merged = num === 401 || num === 403;
          aliasMap[alias] = {
            state: merged ? "MERGED" : "OPEN",
            isDraft: false,
            updatedAt: merged ? "2026-12-10T12:01:00.000Z" : "2026-12-10T11:50:00.000Z",
            headRefOid: "sha-open",
            comments: { totalCount: 0 },
            reviews: { totalCount: 0 },
            reviewThreads: { totalCount: 0 },
          };
        }
        return new Response(
          JSON.stringify({
            data: {
              r0: aliasMap,
              rateLimit: { remaining: 4900, resetAt: "2026-12-10T13:00:00.000Z" },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const fakePaseo = {
        workspaces: {
          list: vi.fn(async () => ({
            entries: [
              { ...wsRuntime, metadata: { ...(wsRuntime.metadata as Record<string, unknown>) } },
              { ...wsManual, metadata: { ...(wsManual.metadata as Record<string, unknown>) } },
            ],
            subscription: { release: async () => {} },
          })),
          subscribe: vi.fn((cb: (update: unknown) => void) => {
            workspaceListener = cb;
            return () => {
              workspaceListener = null;
            };
          }),
          ref: vi.fn((id: string) => ({
            setMetadata: vi.fn(async (patch: Record<string, unknown>) => {
              const target = wsById.get(id)!;
              target.metadata = { ...(target.metadata as Record<string, unknown>), ...patch };
              workspaceListener?.({
                kind: "upsert",
                workspace: { ...target, metadata: { ...(target.metadata as Record<string, unknown>) } },
              });
            }),
            setPinned: vi.fn(async () => {}),
          })),
        },
        projects: {
          list: vi.fn(async () => ({ projects: [] })),
          subscribe: vi.fn(() => () => {}),
        },
        agents: {
          list: vi.fn(async () => ({ entries: [] })),
        },
      };

      const authStore = new GitHubAuthStore();
      vi.spyOn(authStore, "resolveAuthDetailed").mockImplementation(async (host) => ({
        auth: { host: host.toLowerCase(), token: "ghp_test", source: "pat" },
        error: null,
      }));

      const monitor = new WorkspaceMonitor(
        fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
        authStore,
      );
      monitor.updateSettings({
        ...DEFAULT_HOST_SETTINGS,
        githubToken: "ghp_test",
        githubHost: "github.com",
        pollIntervalSeconds: 60,
        settleOnPrMerged: true,
      });

      await monitor.start();
      await vi.advanceTimersByTimeAsync(100);

      // Runtime PR #401 merges while sibling PR #402 stays OPEN
      vi.setSystemTime(new Date("2026-12-10T12:00:30.000Z"));
      wsRuntime.githubRuntime = {
        refreshedAt: "2026-12-10T12:00:30.000Z",
        pullRequest: {
          number: 401,
          url: prRuntime.url,
          state: "merged",
          isDraft: false,
          isMerged: true,
          checks: [],
          checksStatus: null,
          reviewDecision: null,
          repoOwner: "org",
          repoName: "repo",
        },
      };
      workspaceListener?.({
        kind: "upsert",
        workspace: { ...wsRuntime, metadata: { ...(wsRuntime.metadata as Record<string, unknown>) } },
      });
      await vi.advanceTimersByTimeAsync(100);

      expect(readWorkspaceSnooze(wsRuntime.metadata as Record<string, unknown>)).toBeNull();
      expect(readSidebarState(wsRuntime.metadata as Record<string, unknown>).settled).toBe(false);
      expect(readSidebarState(wsRuntime.metadata as Record<string, unknown>).woke?.summary).toBe(
        "PR #401 merged",
      );

      // Periodic poll detects manual linked PR #403 merged while PR #404 stays OPEN
      await vi.advanceTimersByTimeAsync(60_500);
      expect(readWorkspaceSnooze(wsManual.metadata as Record<string, unknown>)).toBeNull();
      expect(readSidebarState(wsManual.metadata as Record<string, unknown>).settled).toBe(false);
      expect(readSidebarState(wsManual.metadata as Record<string, unknown>).woke?.summary).toBe(
        "PR #403 merged",
      );

      await monitor.stop();
    } finally {
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("isolates cross-host target snapshots and avoids order-dependent auto-settle on mixed merge/close", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    try {
      vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));
      const ghPr501 = parseGitHubUrl("https://github.com/org/repo/pull/501")!;
      const ghePr501 = parseGitHubUrl("https://ghe.example.com/org/repo/pull/501")!;
      const pr502 = parseGitHubUrl("https://github.com/org/repo/pull/502")!;
      const pr503 = parseGitHubUrl("https://github.com/org/repo/pull/503")!;
      const openBaseline = {
        capturedAt: "2026-12-10T11:55:00.000Z",
        prState: "OPEN",
        updatedAt: "2026-12-10T11:50:00.000Z",
        headSha: "sha-open",
        lastCommentAt: "2026-12-10T11:50:00.000Z",
        lastReviewAt: "2026-12-10T11:50:00.000Z",
        checksState: null,
      };

      const makeWs = (id: string, targets: GitHubTarget[]) => ({
        id,
        name: id,
        title: id,
        projectId: "proj-1",
        projectKind: "git" as const,
        projectRootPath: "/tmp/repo",
        workspaceDirectory: "/tmp/repo",
        background: false,
        archivingAt: null,
        pinnedAt: null,
        createdAt: "2026-12-10T10:00:00.000Z",
        status: "done" as const,
        statusEnteredAt: "2026-12-10T11:00:00.000Z",
        lastUserMessageAt: "2026-12-10T11:00:00.000Z",
        activityAt: "2026-12-10T11:00:00.000Z",
        metadata: {
          [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE },
          [SNOOZE_META_KEY]: {
            mode: "github",
            snoozedAt: "2026-12-10T11:55:00.000Z",
            snoozedUntil: null,
            github: {
              target: targets[0]!,
              targets: targets.map((target) => ({ target, baseline: openBaseline })),
              triggers: DEFAULT_GITHUB_TRIGGERS,
              baseline: openBaseline,
              status: "watching",
              checkRequestedAt: null,
              lastError: null,
            },
          } satisfies WorkspaceSnooze,
        } as Record<string, unknown>,
      });

      const wsCrossHost = makeWs("ws-cross-host", [ghPr501, ghePr501]);
      // Mixed: #502 MERGED + #503 CLOSED with settleOnPrMerged=true, settleOnPrClosed=false
      const wsMixed = makeWs("ws-mixed-order", [pr502, pr503]);
      const wsById = new Map([
        [wsCrossHost.id, wsCrossHost],
        [wsMixed.id, wsMixed],
      ]);

      globalThis.fetch = vi.fn(async (url, init) => {
        const endpoint = String(url);
        const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
        const query = body.query ?? "";
        const aliasMap: Record<string, unknown> = {};
        const aliasRegex = /(t\d+):\s*pullRequest\(number:\s*(\d+)\)/g;
        for (const match of query.matchAll(aliasRegex)) {
          const alias = match[1]!;
          const num = Number(match[2]);
          let state = "OPEN";
          if (endpoint.includes("api.github.com")) {
            if (num === 501 || num === 502) state = "MERGED";
            if (num === 503) state = "CLOSED";
          }
          aliasMap[alias] = {
            state,
            isDraft: false,
            updatedAt: state === "OPEN" ? "2026-12-10T11:50:00.000Z" : "2026-12-10T12:01:00.000Z",
            headRefOid: "sha-open",
            comments: { totalCount: 0 },
            reviews: { totalCount: 0 },
            reviewThreads: { totalCount: 0 },
          };
        }
        return new Response(
          JSON.stringify({
            data: {
              r0: aliasMap,
              rateLimit: { remaining: 4900, resetAt: "2026-12-10T13:00:00.000Z" },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const fakePaseo = {
        workspaces: {
          list: vi.fn(async () => ({
            entries: [wsCrossHost, wsMixed],
            subscription: { release: async () => {} },
          })),
          subscribe: vi.fn(() => () => {}),
          ref: vi.fn((id: string) => ({
            setMetadata: vi.fn(async (patch: Record<string, unknown>) => {
              const target = wsById.get(id)!;
              target.metadata = { ...target.metadata, ...patch };
            }),
            setPinned: vi.fn(async () => {}),
          })),
        },
        projects: {
          list: vi.fn(async () => ({ projects: [] })),
          subscribe: vi.fn(() => () => {}),
        },
        agents: {
          list: vi.fn(async () => ({ entries: [] })),
        },
      };

      const authStore = new GitHubAuthStore();
      vi.spyOn(authStore, "resolveAuthDetailed").mockImplementation(async (host) => ({
        auth: { host: host.toLowerCase(), token: "ghp_test", source: "gh" },
        error: null,
      }));

      const monitor = new WorkspaceMonitor(
        fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
        authStore,
      );
      monitor.updateSettings({
        ...DEFAULT_HOST_SETTINGS,
        githubToken: "",
        githubHost: "github.com",
        pollIntervalSeconds: 60,
        settleOnPrMerged: true,
        settleOnPrClosed: false,
      });

      await monitor.start();
      await vi.advanceTimersByTimeAsync(60_500);

      // Cross-host: github.com/org/repo#501 merged while ghe.example.com/org/repo#501 is still OPEN -> must wake, not settle!
      expect(readSidebarState(wsCrossHost.metadata).settled).toBe(false);
      expect(readSidebarState(wsCrossHost.metadata).woke?.summary).toBe("PR #501 merged");

      // Mixed: #502 MERGED + #503 CLOSED while settleOnPrClosed=false -> must wake, not swallow #503's unmerged close!
      expect(readSidebarState(wsMixed.metadata).settled).toBe(false);
      expect(readSidebarState(wsMixed.metadata).woke?.summary).toBe("PR #502 merged");

      await monitor.stop();
    } finally {
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });
});

describe("optimistic metadata overlay", () => {
  function setup() {
    let nowMs = 1_000;
    const timers: Array<{ fn: () => void; at: number }> = [];
    const store = createOptimisticMetadataStore({
      ttlMs: 10_000,
      now: () => nowMs,
      setTimer: (fn, ms) => {
        const timer = { fn, at: nowMs + ms };
        timers.push(timer);
        return timer;
      },
      clearTimer: (handle) => {
        const index = timers.indexOf(handle as (typeof timers)[number]);
        if (index >= 0) timers.splice(index, 1);
      },
    });
    const advance = (ms: number) => {
      nowMs += ms;
      for (const timer of [...timers]) {
        if (timer.at <= nowMs) {
          timers.splice(timers.indexOf(timer), 1);
          timer.fn();
        }
      }
    };
    return { store, advance };
  }

  function deferred() {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("shows the write before the store catches up, then defers to the store", async () => {
    const { store } = setup();
    const before = { snooze: null, other: 1 };
    const rpc = deferred();
    const write = store.write("ws", { snooze: { mode: "time" } }, () => rpc.promise);

    expect(store.apply("ws", before)).toEqual({ snooze: { mode: "time" }, other: 1 });
    rpc.resolve();
    await write;
    // RPC answered but the broadcast has not arrived yet.
    expect(store.apply("ws", before)).toEqual({ snooze: { mode: "time" }, other: 1 });
    // Broadcast arrives with a later server-side change (e.g. baseline captured).
    const after = { snooze: { mode: "time", status: "watching" }, other: 1 };
    expect(store.apply("ws", after)).toBe(after);
  });

  it("does not let a key-ordered echo of the write count as divergence", () => {
    const { store } = setup();
    void store.write("ws", { s: { a: 1, b: 2 } }, () => new Promise(() => {}));
    const echoed = { s: { b: 2, a: 1 } };
    expect(store.apply("ws", echoed)).toBe(echoed);
  });

  it("rolls back when the write fails", async () => {
    const { store } = setup();
    const listener = vi.fn();
    store.subscribe(listener);
    const before = { snooze: null };
    const write = store.write("ws", { snooze: { mode: "time" } }, () =>
      Promise.reject(new Error("nope")),
    );
    expect(store.apply("ws", before)).not.toBe(before);
    await expect(write).rejects.toThrow("nope");
    expect(store.apply("ws", before)).toBe(before);
    expect(store.hasEntry("ws")).toBe(false);
    expect(listener).toHaveBeenCalled();
  });

  it("keeps the latest of stacked writes while earlier broadcasts arrive", async () => {
    const { store } = setup();
    const base = { snooze: null };
    const first = deferred();
    const second = deferred();
    const w1 = store.write("ws", { snooze: { mode: "time" } }, () => first.promise);
    store.apply("ws", base);
    const w2 = store.write("ws", { snooze: null, state: { woke: null } }, () => second.promise);
    first.resolve();
    await w1;
    // Broadcast for the first write arrives while the second is in flight.
    const firstBroadcast = { snooze: { mode: "time" } };
    expect(store.apply("ws", firstBroadcast)).toEqual({ state: { woke: null } });
    second.resolve();
    await w2;
    expect(store.apply("ws", firstBroadcast)).toEqual({ state: { woke: null } });
  });

  it("expires entries the store never confirms", async () => {
    const { store, advance } = setup();
    const before = { snooze: null };
    await store.write("ws", { snooze: { mode: "time" } }, async () => {});
    expect(store.apply("ws", before)).not.toBe(before);
    advance(10_000);
    expect(store.hasEntry("ws")).toBe(false);
    expect(store.apply("ws", before)).toBe(before);
  });

  it("treats null as removing the key", () => {
    const { store } = setup();
    void store.write("ws", { snooze: null }, () => new Promise(() => {}));
    expect(store.apply("ws", { snooze: { mode: "time" }, x: 1 })).toEqual({ x: 1 });
  });
});

describe("WorkspaceMonitor metadata write dedupe", () => {
  function createMonitor(failNext: { value: boolean }) {
    const patches: Array<Record<string, unknown>> = [];
    const fakePaseo = {
      workspaces: {
        ref: () => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            if (failNext.value) {
              failNext.value = false;
              throw new Error("boom");
            }
            patches.push(patch);
          },
        }),
      },
    };
    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      new GitHubAuthStore(),
    );
    const internals = monitor as unknown as {
      workspaces: Map<string, { id: string; metadata: Record<string, unknown> }>;
      safeSetMetadata(id: string, patch: Record<string, unknown>): Promise<boolean>;
      onWorkspaceUpsert(ws: unknown): void;
    };
    return { monitor, internals, patches };
  }

  it("skips keys whose value is already stored or already written", async () => {
    const { internals, patches } = createMonitor({ value: false });
    internals.workspaces.set("ws", { id: "ws", metadata: { a: { x: 1, y: 2 }, b: 1 } });

    // Same value in a different key order: nothing to write.
    expect(await internals.safeSetMetadata("ws", { a: { y: 2, x: 1 } })).toBe(true);
    expect(patches).toEqual([]);

    // Only the changed key is sent.
    await internals.safeSetMetadata("ws", { a: { x: 1, y: 2 }, b: 2 });
    expect(patches).toEqual([{ b: 2 }]);

    // Repeating before the store echoes the write is still a no-op.
    await internals.safeSetMetadata("ws", { b: 2 });
    expect(patches).toEqual([{ b: 2 }]);
  });

  it("forgets written values once an update arrives, and retries after a failure", async () => {
    const failNext = { value: true };
    const { internals, patches } = createMonitor(failNext);
    internals.workspaces.set("ws", { id: "ws", metadata: { b: 1 } });

    expect(await internals.safeSetMetadata("ws", { b: 2 })).toBe(false);
    await internals.safeSetMetadata("ws", { b: 2 });
    expect(patches).toEqual([{ b: 2 }]);

    // A later update shows someone else changed the key back; writing again must go through.
    const unconfirmed = (internals as unknown as { unconfirmedWrites: Map<string, unknown> })
      .unconfirmedWrites;
    (internals as unknown as { confirmWrites(ws: unknown): void }).confirmWrites({
      id: "ws",
      metadata: { b: 1 },
    });
    expect(unconfirmed.has("ws")).toBe(false);
    internals.workspaces.set("ws", { id: "ws", metadata: { b: 1 } });
    await internals.safeSetMetadata("ws", { b: 2 });
    expect(patches).toEqual([{ b: 2 }, { b: 2 }]);
  });
});

describe("GitHub poller multi-target error status", () => {
  it("keeps one missing target's error instead of flipping status every poll", async () => {
    const originalFetch = globalThis.fetch;
    const live = parseGitHubUrl("https://github.com/acme/live/pull/1")!;
    const gone = parseGitHubUrl("https://github.com/acme/gone/pull/2")!;
    const updatedAt = "2026-12-01T00:00:00.000Z";
    const baseline = {
      capturedAt: updatedAt,
      prState: "OPEN",
      updatedAt,
      headSha: "sha1",
      lastCommentAt: updatedAt,
      lastReviewAt: updatedAt,
      checksState: null,
    };

    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      const query = JSON.parse(String(init?.body)).query as string;
      const data: Record<string, unknown> = {};
      for (const block of query.split(/\n  (?=r\d+: repository)/).slice(1)) {
        const repoMatch = /^(r\d+): repository\(owner: "[^"]+", name: "([^"]+)"\)/.exec(block)!;
        if (repoMatch[2] === "gone") {
          data[repoMatch[1]!] = null;
          continue;
        }
        const repoNode: Record<string, unknown> = {};
        for (const m of block.matchAll(/(t\d+): pullRequest/g)) {
          repoNode[m[1]!] = {
            state: "OPEN",
            isDraft: false,
            updatedAt,
            mergedAt: null,
            closedAt: null,
            headRefOid: "sha1",
            comments: { totalCount: 0 },
            reviewThreads: { totalCount: 0 },
            reviews: { totalCount: 0 },
          };
        }
        data[repoMatch[1]!] = repoNode;
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ data }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const workspace = {
      id: "ws_multi",
      projectRootPath: "/nonexistent",
      workspaceDirectory: "/nonexistent",
      background: false,
      archivingAt: null,
      pinnedAt: null,
      metadata: {
        [STATE_META_KEY]: { ...DEFAULT_SIDEBAR_STATE, githubTargets: [live, gone] },
        [SNOOZE_META_KEY]: {
          mode: "github",
          snoozedAt: updatedAt,
          snoozedUntil: null,
          github: {
            target: live,
            triggers: DEFAULT_GITHUB_TRIGGERS,
            baseline,
            targets: [
              { target: live, baseline },
              { target: gone, baseline },
            ],
            status: "watching",
            checkRequestedAt: null,
            lastError: null,
          },
        } satisfies WorkspaceSnooze,
      } as Record<string, unknown>,
    };
    const workspaces = new Map<string, typeof workspace>([[workspace.id, workspace]]);
    const snoozeWrites: unknown[] = [];
    const ctx = {
      authStore: new GitHubAuthStore(),
      workspaces,
      projects: new Map(),
      isDisposed: () => false,
      getSettings: () => ({ ...DEFAULT_HOST_SETTINGS, githubToken: "ghp_test_token" }),
      isLocallySettled: () => false,
      safeSetMetadata: async (id: string, patch: Record<string, unknown>) => {
        if (SNOOZE_META_KEY in patch) snoozeWrites.push(patch[SNOOZE_META_KEY]);
        const ws = workspaces.get(id)!;
        ws.metadata = { ...ws.metadata, ...patch };
        return true;
      },
      wakeWorkspace: async () => {},
      settleWorkspace: async () => {},
      evaluateAutoSettleForWorkspace: async () => {},
      fetchActiveAgentsForAutoSettle: async () => null,
      applyRateLimit: () => {},
      scheduleGitHubPoll: () => {},
    } as unknown as MonitorRuntimeContext;
    const poller = new GitHubPoller(ctx) as unknown as {
      pollGitHubTargets(): Promise<void>;
      dispose?: () => void;
    };

    try {
      for (let i = 0; i < 3; i += 1) await poller.pollGitHubTargets();
      expect(snoozeWrites).toHaveLength(1);
      expect(readWorkspaceSnooze(workspace.metadata)?.github?.status).toBe("error");
      expect(readWorkspaceSnooze(workspace.metadata)?.github?.lastError).toBe("PR #2 not found");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});


describe("Auto-archive branch PR lookup cache", () => {
  function setup(results: Array<{ pr: unknown; failed: boolean }>) {
    const calls: Array<Record<string, unknown>> = [];
    const ctx = {
      authStore: new GitHubAuthStore(),
      getSettings: () => DEFAULT_HOST_SETTINGS,
      branchResolver: {
        lookupPreferredPr: async (input: Record<string, unknown>) => {
          calls.push(input);
          return results.shift() ?? { pr: null, failed: false };
        },
      },
    } as unknown as MonitorRuntimeContext;
    const runner = new AutoArchiveRunner(ctx) as unknown as {
      resolvePrMergeState(
        workspace: unknown,
        state: unknown,
        worktreePath: string,
        branch: string,
        integrated: boolean,
        headSha: string,
      ): Promise<{ state: string } | null>;
    };
    const workspace = {
      id: "ws",
      metadata: {},
      gitRuntime: { remoteUrl: "https://github.com/org/repo.git" },
      githubRuntime: null,
    };
    const resolve = (headSha: string) =>
      runner.resolvePrMergeState(workspace, DEFAULT_SIDEBAR_STATE, "/wt", "feat/x", false, headSha);
    return { calls, resolve };
  }

  it("reuses a no-PR answer until the branch moves, and never caches failures", async () => {
    const { calls, resolve } = setup([
      { pr: null, failed: true },
      { pr: null, failed: false },
    ]);
    expect(await resolve("sha1")).toBeNull();
    expect(await resolve("sha1")).toBeNull(); // failure was not cached: asks again
    expect(await resolve("sha1")).toBeNull(); // "no PR" is cached
    expect(calls).toHaveLength(2);
    expect(calls[0]!.includeChecks).toBe(false);

    await resolve("sha2"); // new commit: look again
    expect(calls).toHaveLength(3);
  });

  it("keeps a merged answer", async () => {
    const merged = {
      number: 7,
      state: "MERGED",
      headRefName: "feat/x",
      baseRefName: "main",
      headRefOid: "sha1",
    };
    const { calls, resolve } = setup([{ pr: merged, failed: false }]);
    expect((await resolve("sha1"))?.state).toBe("MERGED");
    expect((await resolve("sha1"))?.state).toBe("MERGED");
    expect(calls).toHaveLength(1);
  });
});

describe("Multi-target snooze storage compaction", () => {
  const a = parseGitHubUrl("https://github.com/acme/one/pull/1")!;
  const b = parseGitHubUrl("https://github.com/acme/two/pull/2")!;
  const baselineA = {
    capturedAt: "2026-12-01T00:00:00.000Z",
    prState: "OPEN",
    updatedAt: "2026-12-01T00:00:00.000Z",
    headSha: "sha-a",
    lastCommentAt: "2026-12-01T00:00:00.000Z",
    lastReviewAt: "2026-12-01T00:00:00.000Z",
    checksState: null,
  };
  const baselineB = { ...baselineA, headSha: "sha-b" };
  const multi = {
    mode: "github",
    snoozedAt: "2026-12-01T00:00:00.000Z",
    snoozedUntil: null,
    github: {
      target: a,
      triggers: DEFAULT_GITHUB_TRIGGERS,
      baseline: baselineA,
      targets: [
        { target: a, baseline: baselineA },
        { target: b, baseline: baselineB },
      ],
      status: "watching",
      checkRequestedAt: null,
      lastError: null,
      futureField: "kept",
    },
  };

  it("stores the primary baseline once and restores it on read", () => {
    const patch = compactMetadataPatch({ [SNOOZE_META_KEY]: multi, other: 1 });
    const stored = patch[SNOOZE_META_KEY] as typeof multi;
    expect(stored.github.baseline).toBeNull();
    expect(stored.github.futureField).toBe("kept");
    expect(patch.other).toBe(1);
    expect(JSON.stringify(stored).length).toBeLessThan(JSON.stringify(multi).length);

    const read = readWorkspaceSnooze({ [SNOOZE_META_KEY]: stored });
    expect(read?.github?.baseline).toEqual(baselineA);
    expect(getGitHubSnoozeWatches(read!.github!).map((w) => w.baseline)).toEqual([
      baselineA,
      baselineB,
    ]);
  });

  it("leaves single-target snoozes and pending baselines alone", () => {
    const single = { ...multi, github: { ...multi.github, targets: undefined } };
    const singlePatch = { [SNOOZE_META_KEY]: single };
    expect(compactMetadataPatch(singlePatch)).toBe(singlePatch);

    const pending = { ...multi, github: { ...multi.github, baseline: null, status: "pending_baseline" } };
    const pendingPatch = { [SNOOZE_META_KEY]: pending };
    expect(compactMetadataPatch(pendingPatch)).toBe(pendingPatch);
    expect(compactMetadataPatch({ [SNOOZE_META_KEY]: null })).toEqual({ [SNOOZE_META_KEY]: null });
  });
});

describe("PR babysit", () => {
  it("defaults off globally and resolves global + per-workspace overrides cleanly", () => {
    const parsedHost = sidebarHostSettings.schema.parse({});
    expect(parsedHost.babysitByDefault).toBe(false);
    expect(DEFAULT_HOST_SETTINGS.babysitByDefault).toBe(false);

    // Legacy state without babysit field parses cleanly as null (inherit)
    const legacyState = parseSidebarStateValue({ settled: false });
    expect(legacyState.babysit).toBeNull();

    // Effective resolution
    expect(resolveEffectiveBabysit({ babysit: null }, false)).toBe(false);
    expect(resolveEffectiveBabysit({ babysit: true }, false)).toBe(true);
    expect(resolveEffectiveBabysit({ babysit: false }, false)).toBe(false);
    expect(resolveEffectiveBabysit({ babysit: null }, true)).toBe(true);
    expect(resolveEffectiveBabysit({ babysit: false }, true)).toBe(false);
    expect(resolveEffectiveBabysit({ babysit: true }, true)).toBe(true);

    // Toggle transitions minimize stored overrides when returning to global default
    expect(nextBabysitOverride(null, false)).toBe(true);
    expect(nextBabysitOverride(true, false)).toBeNull();
    expect(nextBabysitOverride(false, false)).toBe(true);
    expect(nextBabysitOverride(null, true)).toBe(false);
    expect(nextBabysitOverride(false, true)).toBeNull();
    expect(nextBabysitOverride(true, true)).toBe(false);

    // Cursor metadata round-trip
    const cursor: WorkspaceBabysitState = {
      targetKey: "pr:github.com:org/repo#42",
      lastReviewAt: "2026-12-10T12:00:00.000Z",
      lastCommentAt: "2026-12-10T12:00:00.000Z",
      deliveredIds: ["rev-1", "cmt-1"],
      lastRebaseNotifiedHeadSha: "sha-1",
    };
    expect(readWorkspaceBabysit({ [BABYSIT_META_KEY]: cursor })).toEqual(cursor);
    expect(readWorkspaceBabysit({ [BABYSIT_META_KEY]: { bad: true } })).toBeNull();
  });

  it("evaluates PR review feedback, skips bare approvals/bots/resolved threads, and dedupes merge conflicts per headSha", () => {
    const pr = parseGitHubUrl("https://github.com/org/repo/pull/42")!;
    const initial = initBabysitStateFromProbe(
      pr,
      { updatedAt: "2026-12-10T11:55:00.000Z" },
      "2026-12-10T12:00:00.000Z",
    );
    expect(initial.lastReviewAt).toBe("2026-12-10T12:00:00.000Z");
    expect(initial.lastRebaseNotifiedHeadSha).toBeNull();

    const baseProbe = {
      target: pr,
      state: "OPEN",
      isDraft: false,
      updatedAt: "2026-12-10T12:05:00.000Z",
      headSha: "sha-1",
      commentsCount: 2,
      reviewsCount: 3,
      reviewThreadsCount: 2,
      checksState: null,
      mergeable: "MERGEABLE" as const,
      mergeStateStatus: "CLEAN",
      baseRefName: "main",
    };

    // 1. Bare approval + self comment + ignored bot + resolved thread -> ignored!
    const ignoredResult = evaluateBabysitUpdate({
      target: pr,
      babysitState: initial,
      probe: baseProbe,
      detail: {
        target: pr,
        state: "OPEN",
        isDraft: false,
        updatedAt: "2026-12-10T12:05:00.000Z",
        headSha: "sha-1",
        baseRefName: "main",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        checksState: null,
        reviewDecision: "approved",
        reviews: [
          {
            id: "r-bare-approve",
            state: "APPROVED",
            body: "   ",
            submittedAt: "2026-12-10T12:02:00.000Z",
            url: "https://github.com/org/repo/pull/42#pullrequestreview-1",
            actor: { login: "bob", isBot: false, email: null },
          },
          {
            id: "r-empty-commented",
            state: "COMMENTED",
            body: "",
            submittedAt: "2026-12-10T12:03:00.000Z",
            url: "https://github.com/org/repo/pull/42#pullrequestreview-2",
            actor: { login: "bob", isBot: false, email: null },
          },
        ],
        comments: [
          {
            id: "c-self",
            body: "My own reply",
            createdAt: "2026-12-10T12:02:30.000Z",
            url: "https://github.com/org/repo/pull/42#issuecomment-1",
            actor: { login: "alice", isBot: false, email: null },
            isReviewThreadComment: false,
          },
          {
            id: "c-bot",
            body: "Automated build summary",
            createdAt: "2026-12-10T12:03:00.000Z",
            url: "https://github.com/org/repo/pull/42#issuecomment-2",
            actor: { login: "github-actions[bot]", isBot: true, email: null },
            isReviewThreadComment: false,
          },
          {
            id: "c-resolved",
            body: "Already resolved",
            createdAt: "2026-12-10T12:03:30.000Z",
            url: "https://github.com/org/repo/pull/42#discussion_r1",
            actor: { login: "bob", isBot: false, email: null },
            path: "src/app.ts",
            line: 10,
            isReviewThreadComment: true,
            isResolved: true,
          },
        ],
        commits: [],
      },
      selfLogin: "alice",
      settings: DEFAULT_HOST_SETTINGS,
    });
    expect(ignoredResult.message).toBeNull();
    expect(ignoredResult.hasReviewFeedback).toBe(false);
    expect(ignoredResult.hasRebaseNeeded).toBe(false);
    expect(ignoredResult.stateChanged).toBe(false);
    expect(ignoredResult.nextState.deliveredIds).toEqual([]);

    // 2. Changes requested + inline review comment (drafted before cursor, submitted after!) + PR comment
    const feedbackResult = evaluateBabysitUpdate({
      target: pr,
      babysitState: ignoredResult.nextState,
      probe: { ...baseProbe, updatedAt: "2026-12-10T12:10:00.000Z" },
      detail: {
        target: pr,
        state: "OPEN",
        isDraft: false,
        updatedAt: "2026-12-10T12:10:00.000Z",
        headSha: "sha-1",
        baseRefName: "main",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        checksState: null,
        reviewDecision: "changes_requested",
        reviews: [
          {
            id: "r-changes",
            state: "CHANGES_REQUESTED",
            body: "Please handle empty inputs.",
            submittedAt: "2026-12-10T12:10:00.000Z",
            url: "https://github.com/org/repo/pull/42#pullrequestreview-3",
            actor: { login: "bob", isBot: false, email: null },
          },
        ],
        comments: [
          {
            id: "c-inline",
            body: "Guard against null here.",
            createdAt: "2026-12-10T11:58:00.000Z",
            reviewSubmittedAt: "2026-12-10T12:10:00.000Z",
            url: "https://github.com/org/repo/pull/42#discussion_r2",
            actor: { login: "bob", isBot: false, email: null },
            path: "src/parser.ts",
            line: 84,
            isReviewThreadComment: true,
            isResolved: false,
          },
          {
            id: "c-general",
            body: "Also check the docs.",
            createdAt: "2026-12-10T12:10:05.000Z",
            url: "https://github.com/org/repo/pull/42#issuecomment-3",
            actor: { login: "carol", isBot: false, email: null },
            isReviewThreadComment: false,
          },
        ],
        commits: [],
      },
      selfLogin: "alice",
      settings: DEFAULT_HOST_SETTINGS,
    });
    expect(feedbackResult.hasReviewFeedback).toBe(true);
    expect(feedbackResult.hasRebaseNeeded).toBe(false);
    expect(feedbackResult.message).toContain("PR #42 received new review feedback");
    expect(feedbackResult.message).toContain("**@bob** requested changes:");
    expect(feedbackResult.message).toContain("> Please handle empty inputs.");
    expect(feedbackResult.message).toContain("**@bob** commented on `src/parser.ts:84`:");
    expect(feedbackResult.message).toContain("> Guard against null here.");
    expect(feedbackResult.message).toContain("**@carol** commented:");
    expect(feedbackResult.message).toContain("> Also check the docs.");

    // 3. Merge conflict triggers rebase notice once per headSha
    const conflictResult = evaluateBabysitUpdate({
      target: pr,
      babysitState: feedbackResult.nextState,
      probe: {
        ...baseProbe,
        headSha: "sha-1",
        mergeable: "CONFLICTING",
        mergeStateStatus: "DIRTY",
      },
      detail: null,
      selfLogin: "alice",
      settings: DEFAULT_HOST_SETTINGS,
    });
    expect(conflictResult.hasRebaseNeeded).toBe(true);
    expect(conflictResult.message).toBe(
      "PR #42 has merge conflicts with `main` and needs a rebase (https://github.com/org/repo/pull/42).",
    );
    expect(conflictResult.nextState.lastRebaseNotifiedHeadSha).toBe("sha-1");

    // 4. Same headSha still conflicting -> does NOT spam again
    const repeatConflict = evaluateBabysitUpdate({
      target: pr,
      babysitState: conflictResult.nextState,
      probe: {
        ...baseProbe,
        headSha: "sha-1",
        mergeable: "CONFLICTING",
        mergeStateStatus: "DIRTY",
      },
      detail: null,
      selfLogin: "alice",
      settings: DEFAULT_HOST_SETTINGS,
    });
    expect(repeatConflict.message).toBeNull();
    expect(repeatConflict.hasRebaseNeeded).toBe(false);

    // 5. UNKNOWN mergeable preserves dedupe state and does not trigger
    const unknownMergeable = evaluateBabysitUpdate({
      target: pr,
      babysitState: conflictResult.nextState,
      probe: {
        ...baseProbe,
        headSha: "sha-1",
        mergeable: "UNKNOWN",
        mergeStateStatus: "UNKNOWN",
      },
      detail: null,
      selfLogin: "alice",
      settings: DEFAULT_HOST_SETTINGS,
    });
    expect(unknownMergeable.message).toBeNull();
    expect(unknownMergeable.nextState.lastRebaseNotifiedHeadSha).toBe("sha-1");

    // 6. Cleanly MERGEABLE clears lastRebaseNotifiedHeadSha so a later conflict on the same SHA notifies again
    const resolvedConflict = evaluateBabysitUpdate({
      target: pr,
      babysitState: conflictResult.nextState,
      probe: {
        ...baseProbe,
        headSha: "sha-1",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
      },
      detail: null,
      selfLogin: "alice",
      settings: DEFAULT_HOST_SETTINGS,
    });
    expect(resolvedConflict.message).toBeNull();
    expect(resolvedConflict.nextState.lastRebaseNotifiedHeadSha).toBeNull();

    const reconflicted = evaluateBabysitUpdate({
      target: pr,
      babysitState: resolvedConflict.nextState,
      probe: {
        ...baseProbe,
        headSha: "sha-1",
        mergeable: "CONFLICTING",
        mergeStateStatus: "DIRTY",
      },
      detail: null,
      selfLogin: "alice",
      settings: DEFAULT_HOST_SETTINGS,
    });
    expect(reconflicted.hasRebaseNeeded).toBe(true);

    // 7. BEHIND without conflicts does NOT trigger rebase
    const behindOnly = evaluateBabysitUpdate({
      target: pr,
      babysitState: resolvedConflict.nextState,
      probe: {
        ...baseProbe,
        headSha: "sha-1",
        mergeable: "MERGEABLE",
        mergeStateStatus: "BEHIND",
      },
      detail: null,
      selfLogin: "alice",
      settings: DEFAULT_HOST_SETTINGS,
    });
    expect(behindOnly.message).toBeNull();
    expect(behindOnly.hasRebaseNeeded).toBe(false);

    // 8. planBabysitDetailFetch fetches reviewThreads when reviewsCount increases
    const plan = planBabysitDetailFetch(
      { ...baseProbe, reviewsCount: 4, reviewThreadsCount: 2, commentsCount: 2 },
      {
        updatedAt: baseProbe.updatedAt,
        headSha: baseProbe.headSha,
        state: "OPEN",
        commentsCount: 2,
        reviewsCount: 3,
        reviewThreadsCount: 2,
        checksState: null,
      },
      initial,
    );
    expect(plan).toEqual({
      includeComments: false,
      includeReviews: true,
      includeReviewThreads: true,
    });
  });

  it("pairs with GitHub snooze without bouncing snoozed/unsnoozed, retries failed sends, and wakes on bare approval", async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    vi.setSystemTime(new Date("2026-12-10T12:00:00.000Z"));

    const sentMessages: Array<{ agentId: string; text: string; options: unknown }> = [];
    let failNextSend = false;
    let fetchCount = 0;

    const makeWs = (
      id: string,
      prNum: number,
      babysitOverride: boolean | null,
      snoozed: boolean,
    ) => {
      const target = parseGitHubUrl(`https://github.com/org/repo/pull/${prNum}`)!;
      return {
        id,
        name: `ws-${id}`,
        title: `PR #${prNum}`,
        projectId: "proj-1",
        projectKind: "git" as const,
        projectRootPath: "/tmp/repo",
        workspaceDirectory: `/tmp/repo-${id}`,
        background: false,
        archivingAt: null,
        pinnedAt: null,
        createdAt: "2026-12-10T10:00:00.000Z",
        status: "done" as const,
        statusEnteredAt: "2026-12-10T11:00:00.000Z",
        lastUserMessageAt: "2026-12-10T11:00:00.000Z",
        activityAt: "2026-12-10T11:00:00.000Z",
        githubRuntime: {
          refreshedAt: "2026-12-10T11:55:00.000Z",
          pullRequest: {
            number: prNum,
            url: target.url,
            title: `Feature ${prNum}`,
            state: "OPEN",
            baseRefName: "main",
            headRefName: `feat/${prNum}`,
            isMerged: false,
            isDraft: false,
            mergeable: "MERGEABLE" as const,
            repoOwner: "org",
            repoName: "repo",
          },
        },
        metadata: {
          [STATE_META_KEY]: {
            ...DEFAULT_SIDEBAR_STATE,
            babysit: babysitOverride,
          },
          ...(snoozed
            ? {
                [SNOOZE_META_KEY]: {
                  mode: "github",
                  snoozedAt: "2026-12-10T12:00:00.000Z",
                  snoozedUntil: null,
                  github: {
                    target,
                    triggers: DEFAULT_GITHUB_TRIGGERS,
                    baseline: null,
                    status: "pending_baseline",
                    checkRequestedAt: null,
                    lastError: null,
                  },
                } satisfies WorkspaceSnooze,
              }
            : {}),
        } as Record<string, unknown>,
      };
    };

    // ws1: GitHub-snoozed, inherits global default
    // ws2: GitHub-snoozed, explicitly opted out (babysit: false)
    // ws3: NOT snoozed, explicitly babysit: true -> must NOT poll or babysit until snoozed on GitHub!
    const ws1 = makeWs("ws-1", 501, null, true);
    const ws2 = makeWs("ws-2", 502, false, true);
    const ws3 = makeWs("ws-3", 503, true, false);
    const wsById = new Map([
      [ws1.id, ws1],
      [ws2.id, ws2],
      [ws3.id, ws3],
    ]);
    let workspaceListener: ((update: unknown) => void) | null = null;

    let stage1Phase: "init" | "review" | "conflict" | "approved" = "init";
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      fetchCount += 1;
      const query = (JSON.parse(String(init?.body ?? "{}")) as { query?: string }).query ?? "";
      if (query.includes("d0:")) {
        expect(query).not.toContain("diffHunk");
        expect(query).not.toContain("headRefName");
        const d0 =
          stage1Phase === "approved"
            ? {
                state: "OPEN",
                isDraft: false,
                updatedAt: "2026-12-10T12:06:00.000Z",
                mergedAt: null,
                closedAt: null,
                headRefOid: "sha-501",
                headRefName: "feat/501",
                baseRefName: "main",
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                reviewDecision: "approved",
                comments: { nodes: [] },
                reviews: {
                  nodes: [
                    {
                      id: "rev-501-approve",
                      state: "APPROVED",
                      body: "",
                      submittedAt: "2026-12-10T12:06:00.000Z",
                      url: "https://github.com/org/repo/pull/501#pullrequestreview-2",
                      author: { __typename: "User", login: "reviewer" },
                    },
                  ],
                },
                reviewThreads: { nodes: [] },
              }
            : {
                state: "OPEN",
                isDraft: false,
                updatedAt: "2026-12-10T12:03:00.000Z",
                mergedAt: null,
                closedAt: null,
                headRefOid: "sha-501",
                headRefName: "feat/501",
                baseRefName: "main",
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                reviewDecision: "changes_requested",
                comments: { nodes: [] },
                reviews: {
                  nodes: [
                    {
                      id: "rev-501",
                      state: "CHANGES_REQUESTED",
                      body: "Please add error handling.",
                      submittedAt: "2026-12-10T12:03:00.000Z",
                      url: "https://github.com/org/repo/pull/501#pullrequestreview-1",
                      author: { __typename: "User", login: "reviewer" },
                    },
                  ],
                },
                reviewThreads: {
                  nodes: [
                    {
                      isResolved: false,
                      path: "src/index.ts",
                      line: 18,
                      originalLine: 18,
                      comments: {
                        nodes: [
                          {
                            id: "tc-501",
                            body: "Throw a typed error here.",
                            createdAt: "2026-12-10T12:02:55.000Z",
                            url: "https://github.com/org/repo/pull/501#discussion_r10",
                            author: { __typename: "User", login: "reviewer" },
                            pullRequestReview: { submittedAt: "2026-12-10T12:03:00.000Z" },
                          },
                        ],
                      },
                    },
                  ],
                },
              };
        return new Response(
          JSON.stringify({
            data: {
              rateLimit: { remaining: 4990, resetAt: "2026-12-10T13:00:00.000Z" },
              viewer: { login: "alice" },
              r0: { d0 },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      const pr501 =
        stage1Phase === "init"
          ? {
              state: "OPEN",
              isDraft: false,
              updatedAt: "2026-12-10T11:55:00.000Z",
              mergedAt: null,
              closedAt: null,
              headRefOid: "sha-501",
              baseRefName: "main",
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              comments: { totalCount: 0 },
              reviews: { totalCount: 0 },
              reviewThreads: { totalCount: 0 },
            }
          : stage1Phase === "review"
            ? {
                state: "OPEN",
                isDraft: false,
                updatedAt: "2026-12-10T12:03:00.000Z",
                mergedAt: null,
                closedAt: null,
                headRefOid: "sha-501",
                baseRefName: "main",
                mergeable: "MERGEABLE",
                mergeStateStatus: "CLEAN",
                comments: { totalCount: 0 },
                reviews: { totalCount: 1 },
                reviewThreads: { totalCount: 1 },
              }
            : stage1Phase === "conflict"
              ? {
                  state: "OPEN",
                  isDraft: false,
                  updatedAt: "2026-12-10T12:03:00.000Z",
                  mergedAt: null,
                  closedAt: null,
                  headRefOid: "sha-501",
                  baseRefName: "main",
                  mergeable: "CONFLICTING",
                  mergeStateStatus: "DIRTY",
                  comments: { totalCount: 0 },
                  reviews: { totalCount: 1 },
                  reviewThreads: { totalCount: 1 },
                }
              : {
                  state: "OPEN",
                  isDraft: false,
                  updatedAt: "2026-12-10T12:06:00.000Z",
                  mergedAt: null,
                  closedAt: null,
                  headRefOid: "sha-501",
                  baseRefName: "main",
                  mergeable: "MERGEABLE",
                  mergeStateStatus: "CLEAN",
                  comments: { totalCount: 0 },
                  reviews: { totalCount: 2 },
                  reviewThreads: { totalCount: 1 },
                };

      const pr502 = {
        state: "OPEN",
        isDraft: false,
        updatedAt: "2026-12-10T11:55:00.000Z",
        mergedAt: null,
        closedAt: null,
        headRefOid: "sha-502",
        baseRefName: "main",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        comments: { totalCount: 0 },
        reviews: { totalCount: 0 },
        reviewThreads: { totalCount: 0 },
      };

      const r0: Record<string, unknown> = {};
      if (query.includes("pullRequest(number: 501)")) r0.t0 = pr501;
      if (query.includes("pullRequest(number: 502)")) {
        r0[query.includes("pullRequest(number: 501)") ? "t1" : "t0"] = pr502;
      }
      // Unsnoozed ws3 (#503) must NEVER be queried!
      expect(query).not.toContain("pullRequest(number: 503)");

      return new Response(
        JSON.stringify({
          data: {
            rateLimit: { remaining: 4995, resetAt: "2026-12-10T13:00:00.000Z" },
            r0,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof globalThis.fetch;

    const authStore = new GitHubAuthStore();
    vi.spyOn(authStore, "resolveAuthDetailed").mockResolvedValue({
      auth: { host: "github.com", token: "tok", source: "gh" },
      error: null,
    });

    const fakePaseo = {
      workspaces: {
        subscribe: (cb: (update: unknown) => void) => {
          workspaceListener = cb;
          return () => {
            workspaceListener = null;
          };
        },
        list: async () => ({
          entries: [ws1, ws2, ws3],
          subscription: { release: async () => {} },
        }),
        ref: (id: string) => ({
          setMetadata: async (patch: Record<string, unknown>) => {
            const target = wsById.get(id)!;
            target.metadata = { ...target.metadata, ...patch };
            workspaceListener?.({ kind: "upsert", workspace: { ...target } });
          },
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "agent-1",
                workspaceId: "ws-1",
                cwd: "/tmp/repo-ws-1",
                background: false,
                archivedAt: null,
                status: "idle",
                updatedAt: "2026-12-10T11:50:00.000Z",
                labels: {},
              },
            },
          ],
        }),
        ref: (agentId: string) => ({
          send: async (text: string, options?: unknown) => {
            if (failNextSend) {
              failNextSend = false;
              throw new Error("transient send failure");
            }
            sentMessages.push({ agentId, text, options });
            // Simulate Paseo advancing lastUserMessageAt & emitting workspace_update when send() runs!
            ws1.lastUserMessageAt = new Date(Date.now() + 25).toISOString();
            workspaceListener?.({ kind: "upsert", workspace: { ...ws1 } });
          },
        }),
      },
      projects: { list: async () => ({ projects: [] }), subscribe: () => () => {} },
    };

    const monitor = new WorkspaceMonitor(
      fakePaseo as unknown as ConstructorParameters<typeof WorkspaceMonitor>[0],
      authStore,
    );
    monitor.updateSettings({
      ...DEFAULT_HOST_SETTINGS,
      babysitByDefault: true,
      pollIntervalSeconds: 60,
      inactivitySettleDays: 0,
    });

    try {
      await monitor.start();
      await vi.advanceTimersByTimeAsync(50);

      // Baseline capture initialized ws1 (babysat), skipped ws2 (babysit: false) and ws3 (not snoozed)
      expect(readWorkspaceSnooze(ws1.metadata)?.github?.status).toBe("watching");
      expect(readWorkspaceBabysit(ws1.metadata)?.targetKey).toBe("pr:github.com:org/repo#501");
      expect(readWorkspaceBabysit(ws2.metadata)).toBeNull();
      expect(readWorkspaceBabysit(ws3.metadata)).toBeNull();
      expect(sentMessages).toHaveLength(0);

      // Poll 1: review + inline comment arrive, first send fails transiently -> stays snoozed & retries!
      stage1Phase = "review";
      failNextSend = true;
      await vi.advanceTimersByTimeAsync(60_500);
      expect(sentMessages).toHaveLength(0);
      expect(readWorkspaceSnooze(ws1.metadata)?.github?.status).toBe("watching");
      expect(readWorkspaceBabysit(ws1.metadata)?.deliveredIds).toEqual([]);

      // Poll 2: retry succeeds -> review fed to thread AND workspace STAYS SNOOZED (no unsnooze bounce!)
      await vi.advanceTimersByTimeAsync(60_500);
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]!.agentId).toBe("agent-1");
      expect(sentMessages[0]!.options).toEqual({ activeTurnBehavior: "queue" });
      expect(sentMessages[0]!.text).toContain("PR #501 received new review feedback");
      expect(sentMessages[0]!.text).toContain("Please add error handling.");
      expect(sentMessages[0]!.text).toContain("`src/index.ts:18`");
      expect(sentMessages[0]!.text).toContain("Throw a typed error here.");
      expect(readWorkspaceBabysit(ws1.metadata)?.deliveredIds).toEqual(["rev-501", "tc-501"]);
      const snoozeAfterReview = readWorkspaceSnooze(ws1.metadata);
      expect(snoozeAfterReview?.github?.status).toBe("watching");
      expect(isSnoozedWorkspaceResumed(snoozeAfterReview, ws1.lastUserMessageAt)).toBe(false);

      // Poll 3: PR becomes CONFLICTING -> rebase notice sent via Stage-1 only, STILL STAYS SNOOZED!
      stage1Phase = "conflict";
      const fetchesBeforeConflict = fetchCount;
      await vi.advanceTimersByTimeAsync(60_500);
      expect(fetchCount).toBe(fetchesBeforeConflict + 1);
      expect(sentMessages).toHaveLength(2);
      expect(sentMessages[1]!.text).toBe(
        "PR #501 has merge conflicts with `main` and needs a rebase (https://github.com/org/repo/pull/501).",
      );
      expect(readWorkspaceBabysit(ws1.metadata)?.lastRebaseNotifiedHeadSha).toBe("sha-501");
      const snoozeAfterConflict = readWorkspaceSnooze(ws1.metadata);
      expect(snoozeAfterConflict?.github?.status).toBe("watching");
      expect(isSnoozedWorkspaceResumed(snoozeAfterConflict, ws1.lastUserMessageAt)).toBe(false);

      // Verify a real human message after the grace window WOULD resume/unsnooze
      const laterHumanPromptIso = new Date(
        Date.parse(snoozeAfterConflict!.lastBabysitPromptAt!) + BABYSIT_PROMPT_GRACE_MS + 1_000,
      ).toISOString();
      expect(isSnoozedWorkspaceResumed(snoozeAfterConflict, laterHumanPromptIso)).toBe(true);

      // Poll 4: bare APPROVED review -> babysit does NOT prompt agent, snooze WAKES workspace for user!
      stage1Phase = "approved";
      await vi.advanceTimersByTimeAsync(60_500);
      expect(sentMessages).toHaveLength(2);
      expect(readWorkspaceSnooze(ws1.metadata)).toBeNull();
      expect(readSidebarState(ws1.metadata).woke?.summary).toBe("Approved by @reviewer");
    } finally {
      await monitor.stop();
      globalThis.fetch = originalFetch;
      vi.useRealTimers();
    }
  });

  it("only enables babysit on GitHub-snoozed open PRs (ignores unsnoozed, time-snoozed, settled, hidden, merged, and issue targets)", () => {
    const prTarget = parseGitHubUrl("https://github.com/org/repo/pull/10")!;
    const issueTarget = parseGitHubUrl("https://github.com/org/repo/issues/99")!;
    const openPr = {
      number: 10,
      url: prTarget.url,
      state: "OPEN",
      isDraft: false,
      isMerged: false,
      checksState: null,
      reviewDecision: null,
      repoOwner: "org",
      repoName: "repo",
      isManualOverride: false,
    };
    const ghSnooze: WorkspaceSnooze = {
      mode: "github",
      snoozedAt: "2026-12-10T12:00:00.000Z",
      snoozedUntil: null,
      github: {
        target: prTarget,
        triggers: DEFAULT_GITHUB_TRIGGERS,
        baseline: null,
        status: "watching",
        checkRequestedAt: null,
        lastError: null,
      },
    };
    const timeSnooze: WorkspaceSnooze = {
      mode: "time",
      snoozedAt: "2026-12-10T12:00:00.000Z",
      snoozedUntil: "2026-12-10T15:00:00.000Z",
      github: null,
    };
    const issueSnooze: WorkspaceSnooze = {
      ...ghSnooze,
      github: { ...ghSnooze.github!, target: issueTarget },
    };
    const ws = {
      id: "ws-1",
      background: false,
      archivingAt: null,
      githubRuntime: null,
    } as unknown as Parameters<typeof resolveBabysitPrTarget>[0];

    expect(
      resolveBabysitPrTarget(ws, { ...DEFAULT_SIDEBAR_STATE, babysit: true }, ghSnooze, openPr, {
        babysitByDefault: false,
      })?.number,
    ).toBe(10);
    // Not snoozed or time-only snoozed -> null
    expect(
      resolveBabysitPrTarget(ws, { ...DEFAULT_SIDEBAR_STATE, babysit: true }, null, openPr, {
        babysitByDefault: false,
      }),
    ).toBeNull();
    expect(
      resolveBabysitPrTarget(ws, { ...DEFAULT_SIDEBAR_STATE, babysit: true }, timeSnooze, openPr, {
        babysitByDefault: false,
      }),
    ).toBeNull();
    // Settled, hidden, merged, or issue snooze -> null
    expect(
      resolveBabysitPrTarget(
        ws,
        { ...DEFAULT_SIDEBAR_STATE, babysit: true, settled: true },
        ghSnooze,
        openPr,
        { babysitByDefault: false },
      ),
    ).toBeNull();
    expect(
      resolveBabysitPrTarget(
        ws,
        { ...DEFAULT_SIDEBAR_STATE, babysit: true, hidden: true },
        ghSnooze,
        openPr,
        { babysitByDefault: false },
      ),
    ).toBeNull();
    expect(
      resolveBabysitPrTarget(
        ws,
        { ...DEFAULT_SIDEBAR_STATE, babysit: true },
        ghSnooze,
        { ...openPr, state: "MERGED", isMerged: true },
        { babysitByDefault: false },
      ),
    ).toBeNull();
    expect(
      resolveBabysitPrTarget(ws, { ...DEFAULT_SIDEBAR_STATE, babysit: true }, issueSnooze, openPr, {
        babysitByDefault: false,
      }),
    ).toBeNull();
  });
});
