import {
  useRpc,
  useSettings,
  type PluginSidebarViewController,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { normalizeGitHubHost } from "../shared/github-url";
import { checkGitHubAuthRpc } from "../shared/rpc";
import {
  sidebarHostSettings,
  sidebarLayoutSettings,
  type CardDisplaySettings,
} from "../shared/settings";
import { resolveSidebarTypography } from "../shared/typography";
import { CardDisplayPreview } from "./card-preview";

export const INBOX_SIDEBAR_VIEW_ID = "inbox";

type ReadyHostSettings = Extract<SettingsState<typeof sidebarHostSettings.schema>, { status: "ready" }>;
type ReadyLayoutSettings = Extract<
  SettingsState<typeof sidebarLayoutSettings.schema>,
  { status: "ready" }
>;

const POLL_INTERVAL_OPTIONS = [
  { label: "30 seconds", value: "30" },
  { label: "1 minute", value: "60" },
  { label: "2 minutes", value: "120" },
  { label: "5 minutes", value: "300" },
] as const;

const INACTIVITY_DAYS_OPTIONS = [
  { label: "Disabled", value: "0" },
  { label: "1 day", value: "1" },
  { label: "3 days", value: "3" },
  { label: "7 days", value: "7" },
  { label: "14 days", value: "14" },
] as const;

const ARCHIVE_AFTER_DAYS_OPTIONS = [
  { label: "Disabled", value: "0" },
  { label: "1 day", value: "1" },
  { label: "3 days", value: "3" },
  { label: "7 days", value: "7" },
  { label: "14 days", value: "14" },
  { label: "30 days", value: "30" },
] as const;

const noopSubscribe = () => () => {};
const alwaysFalse = () => false;

function useIsSidebarViewActive(
  sidebarView: PluginSidebarViewController | undefined,
  viewId: string,
): boolean {
  const subscribe = useCallback(
    (listener: () => void) => (sidebarView ? sidebarView.subscribe(listener) : noopSubscribe()),
    [sidebarView],
  );
  const getSnapshot = useCallback(
    () => (sidebarView ? sidebarView.isActive(viewId) : alwaysFalse()),
    [sidebarView, viewId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function SidebarViewActivationSection({
  sidebarView,
}: {
  readonly sidebarView: PluginSidebarViewController;
}) {
  const toast = useToast();
  const isActive = useIsSidebarViewActive(sidebarView, INBOX_SIDEBAR_VIEW_ID);
  const [switching, setSwitching] = useState(false);

  const handleToggle = useCallback(
    async (enable: boolean) => {
      setSwitching(true);
      try {
        if (enable) {
          await sidebarView.select(INBOX_SIDEBAR_VIEW_ID);
        } else {
          await sidebarView.selectDefault();
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setSwitching(false);
      }
    },
    [sidebarView, toast],
  );

  return (
    <SettingsSection title="Sidebar view">
      <SettingsCard>
        <SettingsSwitch
          label="Use Better Sidebar"
          hint="Switch this device between Better Sidebar and Paseo's default sidebar view."
          value={isActive}
          disabled={switching}
          onValueChange={(next) => {
            void handleToggle(next);
          }}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

export function createInboxSidebarSettingsScreen(
  sidebarView?: PluginSidebarViewController,
) {
  return function BoundInboxSidebarSettingsScreen(props: PluginSurfaceProps) {
    return <InboxSidebarSettingsScreen {...props} sidebarView={sidebarView} />;
  };
}

export function InboxSidebarSettingsScreen({
  theme,
  sidebarView,
}: PluginSurfaceProps & {
  readonly sidebarView?: PluginSidebarViewController;
}) {
  const settings = useSettings(sidebarHostSettings);
  const layoutSettings = useSettings(sidebarLayoutSettings);
  const textStyle = useMemo(() => ({ color: theme.colors.foreground }), [theme]);

  if (settings.status === "loading" && layoutSettings.status === "loading") {
    return (
      <View style={{ gap: 16 }}>
        {sidebarView ? <SidebarViewActivationSection sidebarView={sidebarView} /> : null}
        <Text style={textStyle}>Loading Better Sidebar settings…</Text>
      </View>
    );
  }
  if (settings.status !== "ready") {
    return (
      <View style={{ gap: 16 }}>
        {sidebarView ? <SidebarViewActivationSection sidebarView={sidebarView} /> : null}
        {layoutSettings.status === "ready" ? (
          <>
            <TriageSettingsSection layoutSettings={layoutSettings} />
            <CardDisplaySettingsSection layoutSettings={layoutSettings} theme={theme} />
          </>
        ) : null}
        {settings.status === "loading" ? (
          <Text style={textStyle}>Loading host settings…</Text>
        ) : (
          <SettingsSection title="Better Sidebar">
            <Text style={textStyle}>{settings.error}</Text>
            <SettingsAction label="Settings" actionLabel="Reload" onPress={settings.reload} />
            {settings.status === "invalid" ? (
              <SettingsAction label="Reset to defaults" actionLabel="Reset" onPress={settings.reset} />
            ) : null}
          </SettingsSection>
        )}
      </View>
    );
  }
  return (
    <ReadySettingsForm
      settings={settings}
      layoutSettings={layoutSettings.status === "ready" ? layoutSettings : null}
      sidebarView={sidebarView}
      theme={theme}
    />
  );
}

function TriageSettingsSection({
  layoutSettings,
}: {
  readonly layoutSettings: ReadyLayoutSettings;
}) {
  const { triageShelves, stickyReview } = layoutSettings.values;

  const saveLayoutPatch = useCallback(
    (patch: Partial<Pick<ReadyLayoutSettings["values"], "triageShelves" | "stickyReview">>) => {
      void layoutSettings.save(
        {
          ...layoutSettings.values,
          ...patch,
        },
        layoutSettings.revision,
      );
    },
    [layoutSettings],
  );

  return (
    <SettingsSection title="Shelves & triage">
      <SettingsCard>
        <SettingsSwitch
          label="Action, Review, and Running shelves"
          hint="Split Active into Action (explicitly flagged), Review (finished, woken, input, failed, and untriaged), and Running (working/waiting). Action items are protected from inactivity auto-settle."
          value={triageShelves}
          disabled={layoutSettings.saving}
          onValueChange={(next) => saveLayoutPatch({ triageShelves: next })}
        />
        <SettingsSwitch
          label="Keep Done & Woke until replied or triaged"
          hint="Prevent clicking into a workspace from clearing its Done status, dimming the row, or dismissing its Woke reason until you reply or move it."
          value={stickyReview}
          disabled={layoutSettings.saving}
          onValueChange={(next) => saveLayoutPatch({ stickyReview: next })}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

function CardDisplaySettingsSection({
  layoutSettings,
  theme,
}: {
  readonly layoutSettings: ReadyLayoutSettings;
  readonly theme: PluginSurfaceProps["theme"];
}) {
  const card = layoutSettings.values.cardDisplay;
  const stickyReview = layoutSettings.values.stickyReview;

  const saveCardPatch = useCallback(
    (patch: Partial<CardDisplaySettings>) => {
      void layoutSettings.save(
        {
          ...layoutSettings.values,
          cardDisplay: {
            ...layoutSettings.values.cardDisplay,
            ...patch,
          },
        },
        layoutSettings.revision,
      );
    },
    [layoutSettings],
  );

  return (
    <SettingsSection title="Card display">
      <CardDisplayPreview cardDisplay={card} stickyReview={stickyReview} theme={theme} />
      <SettingsCard>
        <SettingsSwitch
          label="Project icon"
          hint="Show the repository logo or initials on each row."
          value={card.showProjectIcon}
          disabled={layoutSettings.saving}
          onValueChange={(showProjectIcon) => saveCardPatch({ showProjectIcon })}
        />
        <SettingsSwitch
          label="Project name"
          hint="Show the project name in the subtitle line beneath the title."
          value={card.showProjectName}
          disabled={layoutSettings.saving}
          onValueChange={(showProjectName) => saveCardPatch({ showProjectName })}
        />
        <SettingsSwitch
          label="Host name"
          hint="Show which host owns the workspace when connected to multiple hosts."
          value={card.showHostLabel}
          disabled={layoutSettings.saving}
          onValueChange={(showHostLabel) => saveCardPatch({ showHostLabel })}
        />
        <SettingsSwitch
          label="Status label"
          hint="Show Working, Waiting, Done, Input, Failed, and Woke status in the subtitle line."
          value={card.showStatusBadge}
          disabled={layoutSettings.saving}
          onValueChange={(showStatusBadge) => saveCardPatch({ showStatusBadge })}
        />
        <SettingsSwitch
          label="Working elapsed duration"
          hint="Show live elapsed time next to Working and Waiting (e.g. Working 3m)."
          value={card.showWorkingDuration}
          disabled={layoutSettings.saving || !card.showStatusBadge}
          onValueChange={(showWorkingDuration) => saveCardPatch({ showWorkingDuration })}
        />
        <SettingsSwitch
          label="Relative timestamp"
          hint="Show quiet age (e.g. 1d, 40m) on resting rows."
          value={card.showRelativeAge}
          disabled={layoutSettings.saving}
          onValueChange={(showRelativeAge) => saveCardPatch({ showRelativeAge })}
        />
        <SettingsSwitch
          label="Branch name"
          hint="Show the current Git branch in the subtitle line."
          value={card.showBranch}
          disabled={layoutSettings.saving}
          onValueChange={(showBranch) => saveCardPatch({ showBranch })}
        />
        <SettingsSwitch
          label="Pull request / issue badge"
          hint="Show linked PR or issue number (clickable to open in your default browser)."
          value={card.showPullRequest}
          disabled={layoutSettings.saving}
          onValueChange={(showPullRequest) => saveCardPatch({ showPullRequest })}
        />
        <SettingsSwitch
          label="PR checks & review icons"
          hint="Show compact CI check outcome and review status icons beside the PR number."
          value={card.showPrChecks}
          disabled={layoutSettings.saving || !card.showPullRequest}
          onValueChange={(showPrChecks) => saveCardPatch({ showPrChecks })}
        />
        <SettingsSwitch
          label="Diff stats (+add -del)"
          hint="Show line additions and deletions on the right side of the title row."
          value={card.showDiffStat}
          disabled={layoutSettings.saving}
          onValueChange={(showDiffStat) => saveCardPatch({ showDiffStat })}
        />
        <SettingsSwitch
          label="Recede background rows"
          hint="Dim unselected Working, Waiting, and already-read rows so rows needing attention stand out."
          value={card.recedeWorkingRows}
          disabled={layoutSettings.saving}
          onValueChange={(recedeWorkingRows) => saveCardPatch({ recedeWorkingRows })}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

function ReadySettingsForm({
  settings,
  layoutSettings,
  sidebarView,
  theme,
}: {
  readonly settings: ReadyHostSettings;
  readonly layoutSettings: ReadyLayoutSettings | null;
  readonly sidebarView?: PluginSidebarViewController;
  readonly theme: PluginSurfaceProps["theme"];
}) {
  const checkAuth = useRpc(checkGitHubAuthRpc);
  const [tokenDraft, setTokenDraft] = useState(settings.values.githubToken);
  const [hostDraft, setHostDraft] = useState(settings.values.githubHost || "github.com");
  const [hostError, setHostError] = useState<string | null>(null);
  const [actorsDraft, setActorsDraft] = useState(() => settings.values.ignoredActors.join(", "));

  const configuredHost = settings.values.githubHost.trim() || "github.com";
  const authMutation = useMutation({
    mutationFn: () => checkAuth({ host: configuredHost }),
  });

  const savePatch = useCallback(
    (patch: Partial<ReadyHostSettings["values"]>) => {
      void settings.save({ ...settings.values, ...patch }, settings.revision);
    },
    [settings],
  );

  const saveToken = useCallback(() => {
    const rawHost = hostDraft.trim() || "github.com";
    const normalizedHost = normalizeGitHubHost(rawHost);
    if (!normalizedHost) {
      setHostError('Enter a valid hostname such as "github.com" or "ghe.example.com".');
      return;
    }
    setHostError(null);
    setHostDraft(normalizedHost);
    savePatch({
      githubToken: tokenDraft.trim(),
      githubHost: normalizedHost,
    });
  }, [savePatch, tokenDraft, hostDraft]);

  const saveIgnoredActors = useCallback(() => {
    const parsed = actorsDraft
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    savePatch({ ignoredActors: parsed });
  }, [savePatch, actorsDraft]);

  const { colors } = theme;
  const typography = resolveSidebarTypography(theme.fontSize);
  const values = settings.values;

  return (
    <View style={{ gap: 16 }}>
      {sidebarView ? <SidebarViewActivationSection sidebarView={sidebarView} /> : null}
      {layoutSettings ? (
        <>
          <TriageSettingsSection layoutSettings={layoutSettings} />
          <CardDisplaySettingsSection layoutSettings={layoutSettings} theme={theme} />
        </>
      ) : null}

      <SettingsSection title="GitHub connection">
        <SettingsCard>
          <SettingsAction
            label="GitHub auth status"
            hint={
              authMutation.data
                ? authMutation.data.ok
                  ? `Connected as @${authMutation.data.login} via ${authMutation.data.source.toUpperCase()}${
                      authMutation.data.rateLimitRemaining !== null
                        ? ` (${authMutation.data.rateLimitRemaining} GraphQL points left)`
                        : ""
                    }`
                  : (authMutation.data.error ?? "Not connected")
                : "Uses `gh auth token` by default unless a PAT override is saved below."
            }
            actionLabel={authMutation.isPending ? "Checking…" : "Test connection"}
            disabled={authMutation.isPending}
            onPress={() => authMutation.mutate()}
          />
          <SettingsInput
            label="GitHub PAT override (optional)"
            hint="Leave empty to use `gh` CLI authentication on this host."
            initialValue={tokenDraft}
            onChangeText={setTokenDraft}
            placeholder="ghp_..."
            secureTextEntry
            disabled={settings.saving}
          />
          <SettingsInput
            label="GitHub PAT host"
            hint={
              hostError ??
              "Hostname the PAT override is restricted to (e.g. github.com or your GitHub Enterprise host). Requests to other hosts will not receive this token."
            }
            initialValue={hostDraft}
            onChangeText={(next) => {
              setHostDraft(next);
              setHostError(null);
            }}
            placeholder="github.com"
            disabled={settings.saving}
          />
          <SettingsAction
            label="Save token & host"
            actionLabel="Save"
            disabled={settings.saving}
            onPress={saveToken}
          />
          <SettingsSelect
            label="GitHub snooze poll interval"
            hint="Only active while at least one workspace is snoozed until GitHub activity."
            value={String(values.pollIntervalSeconds)}
            options={POLL_INTERVAL_OPTIONS}
            disabled={settings.saving}
            onValueChange={(next) => savePatch({ pollIntervalSeconds: Number(next) })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Default GitHub snooze triggers">
        <SettingsCard>
          <SettingsSwitch
            label="PR comments & review comments"
            hint="Wake when someone else posts a comment or inline review comment."
            value={values.defaultTriggers.comments}
            disabled={settings.saving}
            onValueChange={(comments) =>
              savePatch({ defaultTriggers: { ...values.defaultTriggers, comments } })
            }
          />
          <SettingsSwitch
            label="PR reviews"
            hint="Wake on approvals, changes requested, or review submissions."
            value={values.defaultTriggers.reviews}
            disabled={settings.saving}
            onValueChange={(reviews) =>
              savePatch({ defaultTriggers: { ...values.defaultTriggers, reviews } })
            }
          />
          <SettingsSwitch
            label="New commits pushed to branch"
            hint="Wake when someone else pushes commits to the PR branch."
            value={values.defaultTriggers.commits}
            disabled={settings.saving}
            onValueChange={(commits) =>
              savePatch({ defaultTriggers: { ...values.defaultTriggers, commits } })
            }
          />
          <SettingsSwitch
            label="CI / check status changes"
            hint="Wake when checks fail or all checks pass."
            value={values.defaultTriggers.checks}
            disabled={settings.saving}
            onValueChange={(checks) =>
              savePatch({ defaultTriggers: { ...values.defaultTriggers, checks } })
            }
          />
          <SettingsSwitch
            label="PR merged or closed"
            hint="Wake on PR state change when auto-settle does not settle it."
            value={values.defaultTriggers.prState}
            disabled={settings.saving}
            onValueChange={(prState) =>
              savePatch({ defaultTriggers: { ...values.defaultTriggers, prState } })
            }
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="PR babysit">
        <SettingsCard>
          <SettingsSwitch
            label="Babysit snoozed PRs by default"
            hint="When a PR workspace is snoozed until GitHub activity, feed new reviews and comments into its thread and notify it on merge conflicts without unsnoozing. Off by default; can be toggled per workspace."
            value={values.babysitByDefault}
            disabled={settings.saving}
            onValueChange={(babysitByDefault) => savePatch({ babysitByDefault })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Bot filtering">
        <SettingsCard>
          <SettingsSwitch
            label="Ignore configured bot logins"
            hint="Skip comments, reviews, and commits from logins listed below."
            value={values.ignoreBots}
            disabled={settings.saving}
            onValueChange={(ignoreBots) => savePatch({ ignoreBots })}
          />
          <SettingsSwitch
            label="Ignore all GitHub [bot] accounts"
            hint="Mute every automated GitHub App / [bot] account (including review bots)."
            value={values.ignoreAllBots}
            disabled={settings.saving}
            onValueChange={(ignoreAllBots) => savePatch({ ignoreAllBots })}
          />
          <SettingsInput
            label="Ignored logins (comma-separated)"
            hint="Case-insensitive GitHub usernames, e.g. dependabot[bot], renovate[bot]"
            initialValue={actorsDraft}
            onChangeText={setActorsDraft}
            disabled={settings.saving}
          />
          <SettingsAction
            label="Save ignored logins"
            actionLabel="Save"
            disabled={settings.saving}
            onPress={saveIgnoredActors}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Auto-settle & snooze behavior">
        <SettingsCard>
          <SettingsSwitch
            label="Auto-settle when PR merges"
            value={values.settleOnPrMerged}
            disabled={settings.saving}
            onValueChange={(settleOnPrMerged) => savePatch({ settleOnPrMerged })}
          />
          <SettingsSwitch
            label="Auto-settle when PR closes"
            hint="Protected against closed fork PRs masking an open upstream PR."
            value={values.settleOnPrClosed}
            disabled={settings.saving}
            onValueChange={(settleOnPrClosed) => savePatch({ settleOnPrClosed })}
          />
          <SettingsSelect
            label="Auto-settle inactive workspaces"
            value={String(values.inactivitySettleDays)}
            options={INACTIVITY_DAYS_OPTIONS}
            disabled={settings.saving}
            onValueChange={(next) => savePatch({ inactivitySettleDays: Number(next) })}
          />
          <SettingsSwitch
            label="Wake snoozed workspace on agent input/failure"
            hint="Off by default so GitHub snoozes stay parked until GitHub activity."
            value={values.wakeOnAgentAttention}
            disabled={settings.saving}
            onValueChange={(wakeOnAgentAttention) => savePatch({ wakeOnAgentAttention })}
          />
          <SettingsSwitch
            label="Notify when snoozed workspace wakes"
            hint="Send a Paseo notification when a time- or GitHub-snoozed workspace wakes up."
            value={values.notifyOnSnoozeWake}
            disabled={settings.saving}
            onValueChange={(notifyOnSnoozeWake) => savePatch({ notifyOnSnoozeWake })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Auto-archive settled worktrees">
        <SettingsCard>
          <SettingsSwitch
            label="Archive settled worktrees when PR merges"
            hint="Archives clean, idle Paseo worktrees whose merged PR commits are included in the default branch (or match the exact squash/rebase PR commit)."
            value={values.archiveSettledOnPrMerged}
            disabled={settings.saving}
            onValueChange={(archiveSettledOnPrMerged) => savePatch({ archiveSettledOnPrMerged })}
          />
          <SettingsSelect
            label="Archive settled worktrees after inactivity"
            hint="Archives clean, idle Paseo worktrees that have been settled and inactive for this many days."
            value={String(values.archiveSettledAfterDays)}
            options={ARCHIVE_AFTER_DAYS_OPTIONS}
            disabled={settings.saving}
            onValueChange={(next) => savePatch({ archiveSettledAfterDays: Number(next) })}
          />
          <SettingsSwitch
            label="Archive unchanged settled worktrees"
            hint="Archives clean, idle Paseo worktrees with no commits beyond the remote default branch."
            value={values.archiveSettledUnchanged}
            disabled={settings.saving}
            onValueChange={(archiveSettledUnchanged) => savePatch({ archiveSettledUnchanged })}
          />
        </SettingsCard>
      </SettingsSection>

      {settings.saveError ? (
        <SettingsRow label="Save error">
          <Text style={{ color: colors.statusDanger, fontSize: typography.bodySize }}>
            {settings.saveError}
          </Text>
        </SettingsRow>
      ) : null}
    </View>
  );
}
