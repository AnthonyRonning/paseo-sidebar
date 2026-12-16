# Better Sidebar

Replaces Paseo's default status-bucket list with an inbox-style sidebar view featuring **Pinned**, **Active**, **Snoozed**, **Settled**, and **Hidden** shelves, **Snooze until GitHub activity**, customizable card rows, and one-click title regeneration.

## How it works

Select **Better Sidebar** under **Settings > Sidebar > Sidebar view**, toggle **Use Better Sidebar** in **Settings > Plugins > Better Sidebar**, or run **Toggle Better Sidebar view** from the Command Center.

- **Stable inbox shelves**: Workspaces stay in **Pinned**, **Active**, **Snoozed**, **Settled**, and **Hidden** instead of jumping between status buckets as agents start and finish.
- **Native Paseo row layout with visual recession**: Rows follow Paseo's 2-line layout (native project icon with corner status indicator, title, diffstat or quiet age, and a flat dot-separated subtitle), scale with **Settings > Appearance** font sizes, and collapse to 1 line when subtitle items are hidden. Unselected `Working`, `Waiting`, and already-read rows recede visually so unread completions (`Done`), `Input`, `Failed`, and `Woke` rows stand out.
- **Per-item Card display settings**: Toggle every row element individually per device under **Settings > Plugins > Better Sidebar**, with a live preview.
- **Snooze until GitHub activity**: Watches the workspace's detected branch PR (or a manually linked PR or issue URL) from the daemon subprocess using two-stage batched GraphQL polling. Wakes back to Active (or Pinned) with a **Woke** reason when someone else posts a comment, submits a review, or pushes a commit, and can optionally send a Paseo notification that opens the workspace on tap.
- **PR babysit (opt-in)**: Disabled by default, with a separate global host default (**Babysit snoozed PRs by default**) and per-workspace override in the workspace menu, Snooze GitHub options, and Command Center (**Toggle PR babysit**). Pairs with **Snooze until GitHub activity**: while snoozed on an open PR, feeds new PR reviews, inline review comments, and PR comments (skipping bare approvals, self, and ignored bots) directly into the workspace's primary agent thread and notifies it when the PR has merge conflicts (`CONFLICTING` / `DIRTY`) — keeping the workspace snoozed while the agent works instead of bouncing between Snoozed and Active.
- **Hidden shelf**: Park long-running threads you message occasionally out of Active without archiving them or triggering auto-settle.
- **Auto-settle**: Moves idle workspaces or merged/closed PRs to **Settled** without archiving or deleting the worktree, while guarding against running or waiting agents, pending input, live background work, hidden threads, and closed fork PRs masking an open upstream PR.
- **Auto-archive settled worktrees (opt-in)**: Optional per-host rules (all disabled by default) to archive clean, idle Paseo-owned git worktrees once settled — when their PR is verified merged (ancestry or exact squash/rebase head SHA match), after N days of settled inactivity, or when unchanged beyond the remote default branch — with strict checks against dirty working trees, non-`node_modules` ignored files, live terminals, running scripts, active agents, and non-Paseo or shared checkouts.
- **Regenerate title**: Re-generates a workspace title from its recent conversation, branch, and PR context using Paseo's configured `metadataGeneration` instructions via a tool-free `claude` or `opencode` run.

## Setup

- Requires Paseo daemon 0.19.2 or newer and Paseo app 0.21.0 or newer.
- Works on desktop, web, iOS, and Android across one or more connected Paseo hosts.
- Uses existing `gh` CLI authentication (`gh auth token`) on the daemon host by default, including GitHub Enterprise hosts. Optionally configure a GitHub personal access token in **Settings > Plugins > Better Sidebar**.
- Does not download or install any external software.

## Capabilities, data access, and external requests

- **Workspace metadata**: Reads workspace snapshots and Paseo's `githubRuntime.pullRequest` data on the daemon host, storing compact PR summaries and sidebar lifecycle state (`paseo-sidebar.*`) in workspace metadata so state syncs across connected hosts and devices.
- **GitHub API**: Sends GraphQL requests to `github.com` (or the configured GitHub Enterprise host) using `gh auth token` or the saved personal access token only while at least one workspace is snoozed on GitHub activity, has an active manually linked pull request, or is checking branch PR candidates. When a personal access token override is configured, it is strictly bound to its configured **GitHub PAT host** (`github.com` by default) and rejected for any non-matching target hostname.
- **Agent providers (Regenerate title)**: When you explicitly click **Regenerate title**, the daemon reads recent user and assistant messages from the workspace's primary agent along with its project name, branch name, PR title, and any `paseo.json` title style hints, and sends that prompt to a temporary hidden Paseo agent running in an isolated empty temporary directory with tools hard-disabled. Only providers that enforce tool-free text-only execution (`claude` and `opencode`) are used; if neither is enabled, **Regenerate title** returns an error instead of running an unrestricted agent. The temporary agent and directory are archived and deleted immediately afterward.
- **Local tools**: Optionally invokes `git` (for `git remote -v` and `git config user.email`) and `gh` (for `gh auth token`). Missing optional tools fall back cleanly without errors.
- **Settings, shortcuts, and Command Center**: Stores shelf collapse and Card display preferences in per-device settings, stores GitHub polling, bot filtering, and auto-settle rules in host settings, lets you switch between Better Sidebar and Paseo's default sidebar from settings or the Command Center (rebindable under **Settings > Shortcuts**), and adds workspace Command Center actions for snoozing until GitHub activity, waking, settling, pinning, hiding, and regenerating titles.
