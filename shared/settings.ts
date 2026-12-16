import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { GitHubTriggersSchema } from "./metadata";

export const DEFAULT_IGNORED_ACTORS = [
  "dependabot[bot]",
  "renovate[bot]",
  "github-actions[bot]",
] as const;

export const DEFAULT_CARD_DISPLAY = {
  showProjectIcon: true,
  showProjectName: true,
  showHostLabel: true,
  showStatusBadge: true,
  showWorkingDuration: true,
  showRelativeAge: true,
  showBranch: true,
  showPullRequest: true,
  showPrChecks: true,
  showDiffStat: true,
  recedeWorkingRows: true,
} as const;

export const CardDisplaySchema = z.object({
  showProjectIcon: z.boolean().default(true),
  showProjectName: z.boolean().default(true),
  showHostLabel: z.boolean().default(true),
  showStatusBadge: z.boolean().default(true),
  showWorkingDuration: z.boolean().default(true),
  showRelativeAge: z.boolean().default(true),
  showBranch: z.boolean().default(true),
  showPullRequest: z.boolean().default(true),
  showPrChecks: z.boolean().default(true),
  showDiffStat: z.boolean().default(true),
  recedeWorkingRows: z.boolean().default(true),
});
export type CardDisplaySettings = z.infer<typeof CardDisplaySchema>;

export const sidebarLayoutSettings = defineSettings({
  id: "sidebar-layout",
  scope: "device",
  version: 1,
  schema: z.object({
    triageShelves: z.boolean().default(false),
    stickyReview: z.boolean().default(false),
    collapsedShelves: z
      .object({
        action: z.boolean().default(false),
        review: z.boolean().default(false),
        running: z.boolean().default(false),
        snoozed: z.boolean().default(true),
        settled: z.boolean().default(true),
        hidden: z.boolean().default(true),
      })
      .default({
        action: false,
        review: false,
        running: false,
        snoozed: true,
        settled: true,
        hidden: true,
      }),
    cardDisplay: CardDisplaySchema.default(DEFAULT_CARD_DISPLAY),
  }),
});
export type SidebarLayoutValues = z.infer<typeof sidebarLayoutSettings.schema>;

export const sidebarHostSettings = defineSettings({
  id: "sidebar-host",
  scope: "host",
  version: 1,
  schema: z.object({
    githubToken: z.string().default(""),
    githubHost: z.string().trim().default("github.com"),
    pollIntervalSeconds: z.number().int().min(30).max(600).default(60),
    defaultTriggers: GitHubTriggersSchema.default({
      comments: true,
      reviews: true,
      commits: true,
      checks: false,
      prState: false,
    }),
    ignoreBots: z.boolean().default(true),
    ignoreAllBots: z.boolean().default(false),
    ignoredActors: z.array(z.string().trim().min(1)).default([...DEFAULT_IGNORED_ACTORS]),
    settleOnPrMerged: z.boolean().default(true),
    settleOnPrClosed: z.boolean().default(true),
    inactivitySettleDays: z.number().int().min(0).max(365).default(3),
    wakeOnAgentAttention: z.boolean().default(false),
    notifyOnSnoozeWake: z.boolean().default(false),
    archiveSettledOnPrMerged: z.boolean().default(false),
    archiveSettledAfterDays: z.number().int().min(0).max(365).default(0),
    archiveSettledUnchanged: z.boolean().default(false),
    babysitByDefault: z.boolean().default(false),
  }),
});
export type SidebarHostValues = z.infer<typeof sidebarHostSettings.schema>;

export const DEFAULT_HOST_SETTINGS: SidebarHostValues = {
  githubToken: "",
  githubHost: "github.com",
  pollIntervalSeconds: 60,
  defaultTriggers: {
    comments: true,
    reviews: true,
    commits: true,
    checks: false,
    prState: false,
  },
  ignoreBots: true,
  ignoreAllBots: false,
  ignoredActors: [...DEFAULT_IGNORED_ACTORS],
  settleOnPrMerged: true,
  settleOnPrClosed: true,
  inactivitySettleDays: 3,
  wakeOnAgentAttention: false,
  notifyOnSnoozeWake: false,
  archiveSettledOnPrMerged: false,
  archiveSettledAfterDays: 0,
  archiveSettledUnchanged: false,
  babysitByDefault: false,
};

export const DEFAULT_LAYOUT_SETTINGS: SidebarLayoutValues = {
  triageShelves: false,
  stickyReview: false,
  collapsedShelves: {
    action: false,
    review: false,
    running: false,
    snoozed: true,
    settled: true,
    hidden: true,
  },
  cardDisplay: { ...DEFAULT_CARD_DISPLAY },
};
