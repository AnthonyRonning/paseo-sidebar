import type { PluginServerContext } from "@getpaseo/plugin/server";
import { checkGitHubAuthRpc, ensureMonitorRpc, getBabysitSettingsRpc } from "./shared/rpc";
import { DEFAULT_HOST_SETTINGS, sidebarHostSettings } from "./shared/settings";
import { GitHubAuthStore } from "./server/github-auth";
import { logError } from "./server/runtime-globals";
import { TITLE_GENERATOR_ROLE_META_KEY } from "./server/title-generator";
import { WorkspaceMonitor } from "./server/workspace-monitor";

export default function contribute(server: PluginServerContext) {
  const hostSettings = server.registerSettings(sidebarHostSettings);
  const authStore = new GitHubAuthStore();
  let currentSettings = DEFAULT_HOST_SETTINGS;
  let monitor: WorkspaceMonitor | null = null;
  let unsubscribeSettings: (() => void) | null = null;
  let started = false;
  let disposed = false;

  const settingsReady = hostSettings
    .read()
    .then((state) => {
      if (state.status === "ready") {
        currentSettings = state.values;
        authStore.updateSettings(currentSettings);
        monitor?.updateSettings(currentSettings);
      }
    })
    .catch((error) => logError("Failed to read host settings", error));

  const ensureMonitor = (paseo: Parameters<typeof createMonitor>[0]) => {
    if (!monitor) {
      monitor = createMonitor(paseo, authStore, server.notifications);
      monitor.updateSettings(currentSettings);
    }
    if (!started) {
      started = true;
      const target = monitor;
      // Wait for persisted host settings before starting startup sync so
      // auto-settle/auto-archive/GitHub polling never run against defaults first.
      void settingsReady.finally(() => {
        if (disposed || monitor !== target) return;
        target.updateSettings(currentSettings);
        void target.start();
      });
    }
    return monitor;
  };

  unsubscribeSettings = hostSettings.subscribe((state) => {
    if (state.status === "ready") {
      currentSettings = state.values;
      authStore.updateSettings(currentSettings);
      monitor?.updateSettings(currentSettings);
    }
  });

  server.handle(ensureMonitorRpc, async (_input, { paseo }) => {
    ensureMonitor(paseo);
    return { started: true };
  });

  server.handle(checkGitHubAuthRpc, async ({ host }, { paseo }) => {
    await settingsReady;
    ensureMonitor(paseo);
    return authStore.checkAuth(host, currentSettings);
  });

  server.handle(getBabysitSettingsRpc, async (_input, { paseo }) => {
    await settingsReady;
    ensureMonitor(paseo);
    return { babysitByDefault: currentSettings.babysitByDefault };
  });

  // Bootstrap the workspace monitor from lifecycle notifications too, so even
  // before Settings is opened, the daemon watches workspaces immediately on any event.
  server.addHook("workspace.create.after", async (_payload, { paseo }) => {
    ensureMonitor(paseo);
  });

  server.addHook("workspace.archive.after", async ({ workspace }, { paseo }) => {
    ensureMonitor(paseo).onWorkspaceArchived(workspace.id);
  });

  server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    const activeMonitor = ensureMonitor(paseo);
    if (!agent.background && agent.workspaceId) {
      activeMonitor.onAgentTurnStarted(agent.workspaceId);
    }
  });

  server.addHook("agent.turn.after", async (_payload, { paseo }) => {
    ensureMonitor(paseo);
  });

  // Defense-in-depth: immediately deny and interrupt any permission request from a
  // title-regeneration helper agent if a provider ever attempts a tool call.
  server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    if (agent.metadata?.[TITLE_GENERATOR_ROLE_META_KEY] !== true) return;
    try {
      await paseo.agents.ref(agent.id).respondToPermission({
        requestId: request.id,
        response: {
          behavior: "deny",
          message: "Tools are disabled during title regeneration.",
          interrupt: true,
        },
      });
    } catch (error) {
      logError(`Failed to deny permission for title helper agent ${agent.id}`, error);
    }
  });

  return async () => {
    disposed = true;
    unsubscribeSettings?.();
    unsubscribeSettings = null;
    if (monitor) {
      await monitor.stop();
      monitor = null;
    }
  };
}

function createMonitor(
  paseo: ConstructorParameters<typeof WorkspaceMonitor>[0],
  authStore: GitHubAuthStore,
  notifications?: PluginServerContext["notifications"],
): WorkspaceMonitor {
  return new WorkspaceMonitor(paseo, authStore, { notifications });
}
