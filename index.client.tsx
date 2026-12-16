import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  DEFAULT_GITHUB_TRIGGERS,
  readSidebarState,
  readWorkspacePr,
  resolveEffectiveGitHubTargets,
} from "./shared/metadata";
import { getBabysitSettingsRpc } from "./shared/rpc";
import {
  createInboxSidebarSettingsScreen,
  INBOX_SIDEBAR_VIEW_ID,
} from "./client/settings-screen";
import { InboxSidebarView } from "./client/sidebar-view";
import {
  hideWorkspace,
  moveToActionWorkspace,
  moveToReviewWorkspace,
  requestRegenerateTitle,
  settleWorkspace,
  snoozeWorkspaceGitHub,
  toggleBabysitWorkspace,
  togglePinWorkspace,
  unhideWorkspace,
  unsettleWorkspace,
  wakeWorkspace,
} from "./client/workspace-actions";

export default function contribute(client: PluginClientContext) {
  const removeView = client.addSidebarView({
    id: INBOX_SIDEBAR_VIEW_ID,
    title: "Better Sidebar",
    description:
      "Pinned, Active, Snoozed (with GitHub activity wake), Settled, and Hidden shelves.",
    Component: InboxSidebarView,
  });

  const removeSettings = client.addSettingsScreen({
    id: "settings",
    title: "Better Sidebar",
    icon: "Inbox",
    Component: createInboxSidebarSettingsScreen(client.sidebarView),
  });

  const removeToggleSidebarAction =
    client.sidebarView && client.addAction
      ? client.addAction({
          id: "toggle-sidebar-view",
          title: "Toggle Better Sidebar view",
          icon: "PanelLeft",
          context: "global",
          async run() {
            await client.sidebarView.toggle(INBOX_SIDEBAR_VIEW_ID);
          },
        })
      : null;

  const removeToggleSidebarCmd = client.sidebarView
    ? removeToggleSidebarAction
      ? client.addCommandCenterItem({
          id: "toggle-sidebar-view",
          action: "toggle-sidebar-view",
          keywords: ["sidebar", "better sidebar", "inbox", "default", "switch", "view"],
        })
      : client.addCommandCenterItem({
          id: "toggle-sidebar-view",
          title: "Toggle Better Sidebar view",
          icon: "PanelLeft",
          context: "global",
          keywords: ["sidebar", "better sidebar", "inbox", "default", "switch", "view"],
          async onSelect() {
            await client.sidebarView.toggle(INBOX_SIDEBAR_VIEW_ID);
          },
        })
    : null;

  const removeSnoozeGitHubCmd = client.addCommandCenterItem({
    id: "snooze-github",
    title: "Snooze workspace until GitHub activity",
    icon: "GitPullRequest",
    context: "workspace",
    async onSelect({ paseo, workspace }) {
      const state = readSidebarState(workspace.metadata);
      const pr = readWorkspacePr(workspace.metadata);
      const targets = resolveEffectiveGitHubTargets(state, pr);
      if (targets.length === 0) {
        throw new Error(
          "No PR or issue linked to this workspace yet. Link a GitHub URL from the sidebar menu first.",
        );
      }
      await snoozeWorkspaceGitHub(paseo, workspace.ref, state, {
        target: targets[0]!,
        targets,
        triggers: DEFAULT_GITHUB_TRIGGERS,
        fallbackUntil: null,
      });
    },
  });

  const removeWakeCmd = client.addCommandCenterItem({
    id: "wake-workspace",
    title: "Wake snoozed workspace",
    icon: "Bell",
    context: "workspace",
    async onSelect({ paseo, workspace }) {
      const state = readSidebarState(workspace.metadata);
      await wakeWorkspace(paseo, workspace.ref, state);
    },
  });

  const removeToggleActionCmd = client.addCommandCenterItem({
    id: "toggle-action",
    title: "Move workspace to Action / Review",
    icon: "Flag",
    context: "workspace",
    async onSelect({ paseo, workspace }) {
      const state = readSidebarState(workspace.metadata);
      if (state.action) {
        await moveToReviewWorkspace(paseo, workspace.ref, state);
      } else {
        await moveToActionWorkspace(paseo, workspace.ref, workspace.pinnedAt !== null, state);
      }
    },
  });

  const removeToggleSettleCmd = client.addCommandCenterItem({
    id: "toggle-settle",
    title: "Settle / Un-settle workspace",
    icon: "CheckCheck",
    context: "workspace",
    async onSelect({ paseo, workspace }) {
      const state = readSidebarState(workspace.metadata);
      if (state.settled) {
        await unsettleWorkspace(paseo, workspace.ref, state);
      } else {
        await settleWorkspace(paseo, workspace.ref, workspace.pinnedAt !== null, state);
      }
    },
  });

  const removeTogglePinCmd = client.addCommandCenterItem({
    id: "toggle-pin",
    title: "Pin / Unpin workspace",
    icon: "Pin",
    context: "workspace",
    async onSelect({ paseo, workspace }) {
      const state = readSidebarState(workspace.metadata);
      await togglePinWorkspace(paseo, workspace.ref, workspace.pinnedAt !== null, state);
    },
  });

  const removeToggleHideCmd = client.addCommandCenterItem({
    id: "toggle-hide",
    title: "Hide / Unhide workspace",
    icon: "EyeOff",
    context: "workspace",
    async onSelect({ paseo, workspace }) {
      const state = readSidebarState(workspace.metadata);
      if (state.hidden) {
        await unhideWorkspace(paseo, workspace.ref, state);
      } else {
        await hideWorkspace(paseo, workspace.ref, workspace.pinnedAt !== null, state);
      }
    },
  });

  const removeToggleBabysitCmd = client.addCommandCenterItem({
    id: "toggle-babysit",
    title: "Toggle PR babysit",
    icon: "Baby",
    context: "workspace",
    keywords: ["babysit", "pr", "review", "rebase", "watch"],
    async onSelect({ paseo, rpc, workspace }) {
      const state = readSidebarState(workspace.metadata);
      const { babysitByDefault } = await rpc(getBabysitSettingsRpc, {}).catch(() => ({
        babysitByDefault: false,
      }));
      await toggleBabysitWorkspace(paseo, workspace.ref, state, babysitByDefault);
    },
  });

  const removeRegenerateTitleCmd = client.addCommandCenterItem({
    id: "regenerate-title",
    title: "Regenerate workspace title",
    icon: "Sparkles",
    context: "workspace",
    async onSelect({ paseo, workspace }) {
      const state = readSidebarState(workspace.metadata);
      await requestRegenerateTitle(paseo, workspace.ref, state);
    },
  });

  return () => {
    removeRegenerateTitleCmd();
    removeToggleBabysitCmd();
    removeToggleHideCmd();
    removeTogglePinCmd();
    removeToggleSettleCmd();
    removeToggleActionCmd();
    removeWakeCmd();
    removeSnoozeGitHubCmd();
    removeToggleSidebarCmd?.();
    removeToggleSidebarAction?.();
    removeSettings();
    removeView();
  };
}
