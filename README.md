# Better Sidebar

An inbox-style sidebar plugin for [Paseo](https://paseo.sh) with **Pinned**, **Active**, **Snoozed** (including **Snooze until GitHub activity**), **Settled**, and **Hidden** shelves, customizable card rows, and title regeneration.

## Features

- **Stable inbox shelves**: **Pinned**, **Active**, collapsible **Snoozed**, collapsible paged **Settled**, and collapsible **Hidden** (for long-running standing threads). Optionally enable **Action, Review, and Running shelves** and **Keep Done & Woke until replied or triaged** under **Settings > Plugins > Better Sidebar > Shelves & triage** for an explicit triage workflow without auto-read clearing.
- **Native Paseo row density**: 2-line layout with Paseo's native project icon + corner status indicator, title, right-aligned diffstat or quiet age, and flat `·`-separated subtitle (project, live `Working` / `Waiting` duration, `Done`, `Input`, `Failed`, `Woke`, branch, clickable PR + CI/review icons, and multi-host label). Follows Paseo's **Settings > Appearance** font scale and collapses cleanly to 1 line when subtitle items are turned off.
- **Visual recession**: Unselected `Working`, `Waiting`, and already-read rows recede gently so rows needing attention stand out without jumping between shelves.
- **Quick sidebar switching**: Toggle between Better Sidebar and Paseo's default sidebar directly from **Settings > Plugins > Better Sidebar**, the Command Center (**Toggle Better Sidebar view**), or a custom shortcut under **Settings > Shortcuts**.
- **Customizable Card display + live preview**: Toggle every row element independently per device under **Settings > Plugins > Better Sidebar**.
- **Snooze until GitHub activity**: Right-click any workspace → **Snooze** → **Until GitHub activity**, or pick a time preset / custom time. Polls GitHub via batched two-stage GraphQL using `gh auth token` (or an optional PAT), with configurable bot filtering, wake triggers (comments, reviews, commits, checks, PR state), and optional Paseo wake notifications.
- **PR babysit (opt-in)**: Separate global default (**Settings > Plugins > Better Sidebar > PR babysit**, off by default) and per-workspace override (workspace menu, Snooze GitHub options, or Command Center **Toggle PR babysit**). Pairs with **Snooze until GitHub activity**: while snoozed on a PR, feeds new PR reviews, inline review comments, and PR comments (excluding self, ignored bots, and bare approvals) directly into the workspace's thread and notifies it when the PR has merge conflicts — keeping the workspace snoozed while the agent handles them, and waking on bare approvals, merges/closes, or manual replies.
- **Auto-settle**: Automatically settles merged/closed PRs and inactive workspaces without archiving worktrees, while protecting running/waiting/hidden/snoozed workspaces and closed fork PRs masking open upstream PRs.
- **Auto-archive settled worktrees (opt-in)**: Optional host rules (all off by default) to archive clean, idle Paseo-owned worktrees once settled — on verified PR merge (including exact SHA verification for squash/rebase merges), after N days of inactivity, or when unchanged beyond the remote default branch — while protecting uncommitted changes, non-`node_modules` ignored files (e.g. `.env`), active terminals, running scripts, and shared/non-Paseo checkouts.
- **Regenerate title**: Re-generate a workspace title from its recent conversation, branch, and PR context using Paseo's configured `metadataGeneration` providers and instructions.

## Install

```sh
paseo plugin add git:benthecarman/paseo-sidebar --ref master
```

Then enable **Use Better Sidebar** in **Settings > Plugins > Better Sidebar** (or select **Better Sidebar** under **Settings > Sidebar > Sidebar view**).

## Update

```sh
paseo plugin update paseo-sidebar --yes
```

## Development

```sh
npm install
npm run typecheck
npm test
paseo plugin reload paseo-sidebar
```
