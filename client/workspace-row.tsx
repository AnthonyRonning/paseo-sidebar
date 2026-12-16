import type { PluginTheme, PluginWorkspaceSnapshot, WorkspaceIndicator } from "@getpaseo/plugin";
import { type WorkspaceRef } from "@getpaseo/plugin/client";
import { Icon, ProjectIcon } from "@getpaseo/plugin/client/ui";
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View, type TextStyle, type ViewStyle } from "react-native";
import {
  getGitHubSnoozeWatches,
  PR_META_KEY,
  SNOOZE_META_KEY,
  STATE_META_KEY,
  parseSidebarStateValue,
  parseWorkspacePrValue,
  parseWorkspaceSnoozeValue,
  resolveEffectiveBabysit,
  type WorkspacePrSummary,
  type WorkspaceSidebarState,
} from "../shared/metadata";
import { rowHighlightColors, runningStatusColor } from "../shared/colors";
import { shouldRecedeWorkspace, type SidebarSection } from "../shared/sections";
import { DEFAULT_CARD_DISPLAY, type CardDisplaySettings } from "../shared/settings";
import { resolveSidebarTypography, type SidebarTypography } from "../shared/typography";
import { DEFAULT_WORKING_EXIT_HOLD_MS } from "../shared/working-hold";
import { useOverlaidWorkspace } from "./optimistic-workspace";
import { RelativeAgeText, SnoozeBadgeText, WorkingDurationText } from "./time-labels";
import {
  extractPressAnchor,
  openExternal,
  webHoverProps,
  webRowContainerProps,
  type MenuAnchorPoint,
} from "./web";

declare function setTimeout(handler: () => void, timeoutMs: number): unknown;
declare function clearTimeout(handle: unknown): void;

function useWorkingHold(indicator: WorkspaceIndicator | null): boolean {
  const prevWasRunningRef = useRef(indicator === "running");
  const holdUntilRef = useRef<number | null>(null);
  const [, setTick] = useState(0);

  const nowMs = Date.now();
  if (indicator === "running") {
    prevWasRunningRef.current = true;
    holdUntilRef.current = null;
  } else if (
    indicator === "waiting" ||
    indicator === "needs_input" ||
    indicator === "failed" ||
    indicator === null
  ) {
    prevWasRunningRef.current = false;
    holdUntilRef.current = null;
  } else if (prevWasRunningRef.current) {
    prevWasRunningRef.current = false;
    holdUntilRef.current = nowMs + DEFAULT_WORKING_EXIT_HOLD_MS;
  } else if (holdUntilRef.current !== null && holdUntilRef.current <= nowMs) {
    holdUntilRef.current = null;
  }

  const holdUntilMs = holdUntilRef.current;
  useEffect(() => {
    if (holdUntilMs === null) return;
    const delayMs = Math.max(50, holdUntilMs - Date.now() + 25);
    const handle = setTimeout(() => setTick((n) => n + 1), delayMs);
    return () => clearTimeout(handle);
  }, [holdUntilMs]);

  return holdUntilMs !== null && holdUntilMs > nowMs;
}

export function projectInitials(displayName: string): string {
  const words = displayName
    .trim()
    .split(/[\s._/-]+/)
    .filter((w) => w.length > 0);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
}

export function statusDotColor(
  indicator: WorkspaceIndicator,
  isWoke: boolean,
  colors: PluginTheme["colors"],
  options?: { readonly stickyReviewDone?: boolean },
): string | null {
  switch (indicator) {
    case "needs_input":
      return colors.statusWarning;
    case "failed":
      return colors.statusDanger;
    case "running":
    case "waiting":
      return runningStatusColor(colors);
    case "attention":
      return colors.statusSuccess;
    case "done":
    default:
      if (isWoke) return colors.statusWarning;
      if (options?.stickyReviewDone) return colors.statusSuccess;
      return null;
  }
}

export function prIconAndColor(
  pr: WorkspacePrSummary,
  colors: PluginTheme["colors"],
): { readonly icon: string; readonly color: string; readonly suffix: string } {
  if (pr.isMerged || pr.state === "MERGED") {
    return { icon: "GitMerge", color: colors.accent, suffix: " merged" };
  }
  if (pr.state === "CLOSED") {
    return { icon: "GitPullRequestClosed", color: colors.statusDanger, suffix: " closed" };
  }
  if (pr.isDraft) {
    return { icon: "GitPullRequestDraft", color: colors.foregroundMuted, suffix: " draft" };
  }
  return { icon: "GitPullRequest", color: colors.statusSuccess, suffix: "" };
}

export function checksMeta(
  checksState: WorkspacePrSummary["checksState"],
  colors: PluginTheme["colors"],
): { readonly icon: string; readonly color: string; readonly label: string } | null {
  if (checksState === "passed") {
    return { icon: "CircleCheck", color: colors.statusSuccess, label: "passed" };
  }
  if (checksState === "failed") {
    return { icon: "CircleX", color: colors.statusDanger, label: "failed" };
  }
  if (checksState === "running") {
    return { icon: "Clock", color: colors.foregroundMuted, label: "running" };
  }
  return null;
}

const selectRowData = (workspace: PluginWorkspaceSnapshot) => ({
  hostId: workspace.hostId,
  project: workspace.project,
  title: workspace.title ?? workspace.name,
  branch: workspace.branch,
  indicator: workspace.indicator,
  statusEnteredAt: workspace.statusEnteredAt,
  lastPromptAt: workspace.lastPromptAt,
  createdAt: workspace.createdAt,
  diffAdditions: workspace.diffStat?.additions ?? 0,
  diffDeletions: workspace.diffStat?.deletions ?? 0,
  pinnedAt: workspace.pinnedAt,
  projectDisplayName: workspace.projectDisplayName,
  stateRaw: workspace.metadata?.[STATE_META_KEY] ?? null,
  snoozeRaw: workspace.metadata?.[SNOOZE_META_KEY] ?? null,
  prRaw: workspace.metadata?.[PR_META_KEY] ?? null,
});

export interface WorkspaceRowCallbacks {
  readonly onOpen: (ref: WorkspaceRef, state: WorkspaceSidebarState) => void;
  readonly onMoveToAction: (ref: WorkspaceRef, isPinned: boolean, state: WorkspaceSidebarState) => void;
  readonly onMoveToReview: (ref: WorkspaceRef, state: WorkspaceSidebarState) => void;
  readonly onSnooze: (ref: WorkspaceRef, anchor: MenuAnchorPoint | null) => void;
  readonly onWake: (ref: WorkspaceRef, state: WorkspaceSidebarState) => void;
  readonly onSettle: (ref: WorkspaceRef, isPinned: boolean, state: WorkspaceSidebarState) => void;
  readonly onUnsettle: (ref: WorkspaceRef, state: WorkspaceSidebarState) => void;
  readonly onUnhide: (ref: WorkspaceRef, state: WorkspaceSidebarState) => void;
  readonly onOpenMenu: (ref: WorkspaceRef, section: SidebarSection, anchor: MenuAnchorPoint | null) => void;
}

const IS_WEB = Platform.OS === "web";

interface RowThemeStyles {
  readonly runningColor: string;
  readonly typography: SidebarTypography;
  readonly metaText: TextStyle;
  readonly metaShrinkText: TextStyle;
  readonly metaSepText: TextStyle;
  readonly slimMetaText: TextStyle;
  readonly slimWarningText: TextStyle;
  readonly slimRunningText: TextStyle;
  readonly diffAddText: TextStyle;
  readonly diffDelText: TextStyle;
  readonly titleAgeText: TextStyle;
  readonly wokeText: TextStyle;
  readonly statusRunningText: TextStyle;
  readonly statusWarningText: TextStyle;
  readonly statusDangerText: TextStyle;
  readonly statusSuccessText: TextStyle;
  readonly branchText: TextStyle;
  readonly iconFallbackRow: ViewStyle;
  readonly iconFallbackSlim: ViewStyle;
  readonly iconFallbackSlimDim: ViewStyle;
  readonly iconInitialsRow: TextStyle;
  readonly iconInitialsSlim: TextStyle;
}

const rowThemeStylesCache = new WeakMap<PluginTheme, RowThemeStyles>();

function getRowThemeStyles(theme: PluginTheme): RowThemeStyles {
  const cached = rowThemeStylesCache.get(theme);
  if (cached) return cached;

  const { colors } = theme;
  const typography = resolveSidebarTypography(theme.fontSize);
  const runningColor = runningStatusColor(colors);
  const rowIconSize = typography.rowIconSize;
  const slimIconSize = typography.slimIconSize;
  const styles: RowThemeStyles = {
    runningColor,
    typography,
    metaText: {
      color: colors.foregroundMuted,
      fontSize: typography.metaSize,
      lineHeight: typography.metaLineHeight,
    },
    metaShrinkText: {
      color: colors.foregroundMuted,
      fontSize: typography.metaSize,
      lineHeight: typography.metaLineHeight,
      flexShrink: 1,
      minWidth: 0,
    },
    metaSepText: {
      color: colors.foregroundMuted,
      fontSize: typography.metaSize,
      lineHeight: typography.metaLineHeight,
      opacity: 0.6,
    },
    slimMetaText: {
      color: colors.foregroundMuted,
      fontSize: typography.captionSize,
      lineHeight: typography.captionLineHeight,
    },
    slimWarningText: {
      color: colors.statusWarning,
      fontSize: typography.captionSize,
      lineHeight: typography.captionLineHeight,
    },
    slimRunningText: {
      color: runningColor,
      fontSize: typography.captionSize,
      lineHeight: typography.captionLineHeight,
    },
    diffAddText: {
      color: colors.statusSuccess,
      fontSize: typography.metaSize,
      lineHeight: typography.metaLineHeight,
    },
    diffDelText: {
      color: colors.statusDanger,
      fontSize: typography.metaSize,
      lineHeight: typography.metaLineHeight,
    },
    titleAgeText: {
      color: colors.foregroundMuted,
      fontSize: typography.captionSize,
      lineHeight: typography.metaLineHeight,
    },
    wokeText: {
      color: colors.statusWarning,
      fontSize: typography.captionSize,
      lineHeight: typography.captionLineHeight,
      flexShrink: 1,
    },
    statusRunningText: {
      color: runningColor,
      fontSize: typography.metaSize,
      lineHeight: typography.metaLineHeight,
      fontWeight: "500",
    },
    statusWarningText: {
      color: colors.statusWarning,
      fontSize: typography.metaSize,
      lineHeight: typography.metaLineHeight,
      fontWeight: "500",
    },
    statusDangerText: {
      color: colors.statusDanger,
      fontSize: typography.metaSize,
      lineHeight: typography.metaLineHeight,
      fontWeight: "500",
    },
    statusSuccessText: {
      color: colors.statusSuccess,
      fontSize: typography.metaSize,
      lineHeight: typography.metaLineHeight,
      fontWeight: "500",
    },
    branchText: {
      color: colors.foregroundMuted,
      fontSize: typography.metaSize,
      lineHeight: typography.metaLineHeight,
      flexShrink: 1,
      minWidth: 0,
    },
    iconFallbackRow: {
      width: rowIconSize,
      height: rowIconSize,
      borderRadius: Math.round(rowIconSize * 0.25),
      alignItems: "center",
      justifyContent: "center",
      overflow: "hidden",
      backgroundColor: colors.surface2,
      borderWidth: 1,
      borderColor: colors.border,
      flexShrink: 0,
    },
    iconFallbackSlim: {
      width: slimIconSize,
      height: slimIconSize,
      borderRadius: Math.round(slimIconSize * 0.25),
      alignItems: "center",
      justifyContent: "center",
      overflow: "hidden",
      backgroundColor: colors.surface2,
      borderWidth: 1,
      borderColor: colors.border,
      flexShrink: 0,
    },
    iconFallbackSlimDim: {
      width: slimIconSize,
      height: slimIconSize,
      borderRadius: Math.round(slimIconSize * 0.25),
      alignItems: "center",
      justifyContent: "center",
      overflow: "hidden",
      backgroundColor: colors.surface2,
      borderWidth: 1,
      borderColor: colors.border,
      flexShrink: 0,
      opacity: 0.45,
    },
    iconInitialsRow: {
      color: colors.foregroundMuted,
      fontSize: Math.max(9, Math.round(rowIconSize * 0.5)),
      fontWeight: "700",
      lineHeight: Math.max(11, Math.round(rowIconSize * 0.62)),
    },
    iconInitialsSlim: {
      color: colors.foregroundMuted,
      fontSize: Math.max(8, Math.round(slimIconSize * 0.5)),
      fontWeight: "700",
      lineHeight: Math.max(10, Math.round(slimIconSize * 0.62)),
    },
  };
  rowThemeStylesCache.set(theme, styles);
  return styles;
}

const HAS_NATIVE_PROJECT_ICON = typeof ProjectIcon === "function";
const MemoProjectIcon = HAS_NATIVE_PROJECT_ICON ? memo(ProjectIcon) : null;
const dimmedIconStyle: ViewStyle = { opacity: 0.45, flexShrink: 0 };
const solidIconStyle: ViewStyle = { flexShrink: 0 };

export const WorkspaceRow = memo(function WorkspaceRow({
  reference,
  section,
  isSelected,
  compact,
  theme,
  hostLabel,
  cardDisplay = DEFAULT_CARD_DISPLAY,
  triageShelves = false,
  stickyReview = false,
  babysitByDefault = false,
  callbacks,
}: {
  readonly reference: WorkspaceRef;
  readonly section: SidebarSection;
  readonly isSelected: boolean;
  readonly compact: boolean;
  readonly theme: PluginTheme;
  readonly hostLabel: string | null;
  readonly cardDisplay?: CardDisplaySettings;
  readonly triageShelves?: boolean;
  readonly stickyReview?: boolean;
  readonly babysitByDefault?: boolean;
  readonly callbacks: WorkspaceRowCallbacks;
}) {
  const row = useOverlaidWorkspace(reference, selectRowData);
  const [hovered, setHovered] = useState(false);

  const { colors } = theme;
  const styles = getRowThemeStyles(theme);
  const { typography } = styles;
  const heldWorking = useWorkingHold(row ? row.indicator : null);

  const state = row ? parseSidebarStateValue(row.stateRaw) : null;
  const snooze = row ? parseWorkspaceSnoozeValue(row.snoozeRaw) : null;
  const pr = row ? parseWorkspacePrValue(row.prRaw) : null;
  const isPinned = row ? row.pinnedAt !== null : false;

  const handleOpen = useCallback(() => {
    if (state) callbacks.onOpen(reference, state);
  }, [callbacks, reference, state]);
  const handleMoveToAction = useCallback(() => {
    if (state) callbacks.onMoveToAction(reference, isPinned, state);
  }, [callbacks, reference, isPinned, state]);
  const handleMoveToReview = useCallback(() => {
    if (state) callbacks.onMoveToReview(reference, state);
  }, [callbacks, reference, state]);
  const handleSnooze = useCallback(
    (event?: unknown) => callbacks.onSnooze(reference, extractPressAnchor(event)),
    [callbacks, reference],
  );
  const handleWake = useCallback(() => {
    if (state) callbacks.onWake(reference, state);
  }, [callbacks, reference, state]);
  const handleSettle = useCallback(() => {
    if (state) callbacks.onSettle(reference, isPinned, state);
  }, [callbacks, reference, isPinned, state]);
  const handleUnsettle = useCallback(() => {
    if (state) callbacks.onUnsettle(reference, state);
  }, [callbacks, reference, state]);
  const handleUnhide = useCallback(() => {
    if (state) callbacks.onUnhide(reference, state);
  }, [callbacks, reference, state]);
  const handleOpenMenu = useCallback(
    (anchor: MenuAnchorPoint | null = null) => callbacks.onOpenMenu(reference, section, anchor),
    [callbacks, reference, section],
  );
  const handleOpenMenuFromPress = useCallback(
    (event?: unknown) => callbacks.onOpenMenu(reference, section, extractPressAnchor(event)),
    [callbacks, reference, section],
  );
  const handleOpenPr = useCallback(() => {
    if (pr?.url) void openExternal(pr.url);
  }, [pr?.url]);

  const webProps = useMemo(
    () =>
      webRowContainerProps({
        onHoverChange: setHovered,
        onContextMenu: (anchor) => handleOpenMenu(anchor),
      }),
    [handleOpenMenu],
  );

  if (!row || !state) return null;

  const effectiveIndicator: WorkspaceIndicator =
    heldWorking && (row.indicator === "done" || row.indicator === "attention")
      ? "running"
      : row.indicator;

  const woke = section !== "snoozed" && section !== "settled" && section !== "hidden" ? state.woke : null;
  const isWoke = woke !== null;
  const isSlim = section === "snoozed" || section === "settled" || section === "hidden";
  const hasSnoozedPrWatch =
    section === "snoozed" &&
    Boolean(snooze?.github) &&
    getGitHubSnoozeWatches(snooze!.github!).some((watch) => watch.target.kind === "pr");
  const isActivelyBabysitting =
    hasSnoozedPrWatch && resolveEffectiveBabysit(state, babysitByDefault);
  const isBabysitArmedOnPr =
    section !== "settled" &&
    section !== "hidden" &&
    state.babysit === true &&
    ((pr !== null && !pr.isMerged && pr.state === "OPEN") || state.githubTarget?.kind === "pr");
  const snoozeHasError = snooze?.github?.status === "error";
  const showQuickActions = !compact && hovered;
  const hasDiffStat =
    cardDisplay.showDiffStat && (row.diffAdditions > 0 || row.diffDeletions > 0);

  const regenMs = state.regenerateTitleRequestedAt
    ? Date.parse(state.regenerateTitleRequestedAt)
    : Number.NaN;
  const isRegeneratingTitle = Number.isFinite(regenMs) && Date.now() - regenMs < 90_000;

  const shouldRecede =
    cardDisplay.recedeWorkingRows &&
    shouldRecedeWorkspace({
      indicator: effectiveIndicator,
      isWoke,
      isSelected,
      stickyReview,
    });

  // Row recession: working & waiting rows fade gently at rest (restoring on hover);
  // settled & hidden rows dim until hovered.
  const rowOpacity = hovered
    ? 1
    : section === "settled" || section === "hidden"
      ? 0.72
      : shouldRecede && (effectiveIndicator === "running" || effectiveIndicator === "waiting")
        ? 0.7
        : 1;

  const highlight = rowHighlightColors(colors);
  const rowFillColor = isSelected
    ? highlight.selectedBg
    : hovered
      ? highlight.hoverBg
      : "transparent";
  const rowBgColor = isSelected
    ? highlight.selectedDotRing
    : hovered
      ? highlight.hoverDotRing
      : highlight.idleDotRing;
  const stickyReviewDone = stickyReview && (section === "review" || section === "active");
  const dotColor = statusDotColor(effectiveIndicator, isWoke, colors, { stickyReviewDone });
  const isWaitingIndicator = effectiveIndicator === "waiting";

  const renderProjectIcon = (variant: "row" | "slim", dimWhenSlim: boolean) => {
    const dim = dimWhenSlim && !isSelected && !hovered;
    const size = variant === "row" ? typography.rowIconSize : typography.slimIconSize;
    const displayName = row.projectDisplayName || row.title;
    if (MemoProjectIcon) {
      return (
        <View style={dim ? dimmedIconStyle : solidIconStyle}>
          <MemoProjectIcon project={row.project} size={size} displayName={displayName} />
        </View>
      );
    }
    const boxStyle =
      variant === "row"
        ? styles.iconFallbackRow
        : dim
          ? styles.iconFallbackSlimDim
          : styles.iconFallbackSlim;
    return (
      <View style={boxStyle}>
        <Text
          numberOfLines={1}
          style={variant === "row" ? styles.iconInitialsRow : styles.iconInitialsSlim}
        >
          {projectInitials(displayName)}
        </Text>
      </View>
    );
  };

  // ── Slim row for Snoozed, Settled & Hidden shelves ──
  if (isSlim) {
    const prVisual = cardDisplay.showPullRequest && pr && !showQuickActions ? prIconAndColor(pr, colors) : null;
    const slimTrailingContent =
      section === "snoozed" && snooze ? (
        <>
          {isActivelyBabysitting && cardDisplay.showStatusBadge && effectiveIndicator === "running" ? (
            <Text style={styles.slimRunningText}>Working</Text>
          ) : isActivelyBabysitting && cardDisplay.showStatusBadge && effectiveIndicator === "needs_input" ? (
            <Text style={styles.slimWarningText}>Input</Text>
          ) : null}
          {isActivelyBabysitting ? (
            <Icon name="Baby" size={11} color={colors.accent} />
          ) : null}
          <Icon
            name={snoozeHasError ? "AlertTriangle" : snooze.mode === "time" ? "Clock" : "Moon"}
            size={11}
            color={snoozeHasError ? colors.statusWarning : colors.foregroundMuted}
          />
          <SnoozeBadgeText
            snooze={snooze}
            style={snoozeHasError ? styles.slimWarningText : styles.slimMetaText}
          />
        </>
      ) : section === "hidden" ? (
        cardDisplay.showStatusBadge && effectiveIndicator === "running" ? (
          <Text style={styles.slimRunningText}>Working</Text>
        ) : cardDisplay.showStatusBadge && effectiveIndicator === "waiting" ? (
          <Text style={styles.slimRunningText}>Waiting</Text>
        ) : cardDisplay.showStatusBadge && effectiveIndicator === "needs_input" ? (
          <Text style={styles.slimWarningText}>Input</Text>
        ) : cardDisplay.showRelativeAge && (row.lastPromptAt ?? state.hiddenAt) ? (
          <RelativeAgeText
            isoTimestamp={(row.lastPromptAt ?? state.hiddenAt)!}
            style={styles.slimMetaText}
          />
        ) : null
      ) : section === "settled" && cardDisplay.showRelativeAge && state.settledAt ? (
        <RelativeAgeText isoTimestamp={state.settledAt} style={styles.slimMetaText} />
      ) : null;

    return (
      <View
        {...webProps}
        style={{
          position: "relative",
          paddingHorizontal: 10,
          paddingVertical: 5,
          marginHorizontal: 4,
          borderRadius: 6,
          backgroundColor: rowFillColor,
          opacity: rowOpacity,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={row.title}
          onPress={handleOpen}
          onLongPress={() => handleOpenMenu(null)}
          style={fullRowHitTargetStyle}
        />

        <View pointerEvents="box-none" style={slimRowLineStyle}>
          <View pointerEvents="none" style={slimPressAreaStyle}>
            {cardDisplay.showProjectIcon ? renderProjectIcon("slim", true) : null}
            <Text
              numberOfLines={1}
              style={{
                color: isSelected || hovered ? colors.foreground : colors.foregroundMuted,
                fontSize: typography.slimTitleSize,
                lineHeight: typography.slimTitleLineHeight,
                fontWeight: isSelected ? "500" : "400",
                opacity: isRegeneratingTitle ? 0.55 : 1,
                flex: 1,
                minWidth: 0,
              }}
            >
              {row.title}
            </Text>
          </View>

          {prVisual && pr ? (
            <GitHubMetaLink
              accessibilityLabel={`Open pull request #${pr.number}`}
              icon={prVisual.icon}
              iconColor={prVisual.color}
              label={`#${pr.number}`}
              textStyle={styles.slimMetaText}
              hoverColor={colors.foreground}
              onPress={handleOpenPr}
            />
          ) : null}

          {showQuickActions ? (
            <View style={quickActionsStyle}>
              {section === "snoozed" ? (
                <ActionIconButton
                  icon="Bell"
                  label={`Wake ${row.title}`}
                  tooltip="Wake"
                  color={colors.foregroundMuted}
                  hoverBg={colors.surface2}
                  onPress={handleWake}
                />
              ) : section === "hidden" ? (
                <ActionIconButton
                  icon="Eye"
                  label={`Unhide ${row.title}`}
                  tooltip="Unhide"
                  color={colors.foregroundMuted}
                  hoverBg={colors.surface2}
                  onPress={handleUnhide}
                />
              ) : (
                <ActionIconButton
                  icon="RotateCcw"
                  label={`Un-settle ${row.title}`}
                  tooltip="Un-settle"
                  color={colors.foregroundMuted}
                  hoverBg={colors.surface2}
                  onPress={handleUnsettle}
                />
              )}
              <ActionIconButton
                icon="MoreHorizontal"
                label={`Actions for ${row.title}`}
                tooltip="More actions"
                color={colors.foregroundMuted}
                hoverBg={colors.surface2}
                onPress={handleOpenMenuFromPress}
              />
            </View>
          ) : slimTrailingContent || compact ? (
            <View pointerEvents={compact ? "box-none" : "none"} style={trailingMetaStyle}>
              {slimTrailingContent ? (
                compact ? (
                  <View pointerEvents="none" style={metaItemStyle}>
                    {slimTrailingContent}
                  </View>
                ) : (
                  slimTrailingContent
                )
              ) : null}
              {compact ? (
                <ActionIconButton
                  icon="MoreHorizontal"
                  label={`Actions for ${row.title}`}
                  tooltip="More actions"
                  color={colors.foregroundMuted}
                  hoverBg={colors.surface2}
                  onPress={handleOpenMenuFromPress}
                />
              ) : null}
            </View>
          ) : null}
        </View>

        {section === "snoozed" && snoozeHasError && snooze?.github?.lastError ? (
          <Pressable accessibilityRole="button" onPress={handleOpenMenuFromPress} style={subLineStyle}>
            <Text
              numberOfLines={1}
              style={styles.wokeText}
            >
              {snooze.github.lastError}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  // ── Native Paseo-style 2-line row (auto-collapses to 1 line when meta is empty) ──
  const statusBadge: {
    readonly label: string;
    readonly textStyle: TextStyle;
    readonly showDuration?: boolean;
  } | null = cardDisplay.showStatusBadge
    ? effectiveIndicator === "running"
      ? { label: "Working", textStyle: styles.statusRunningText, showDuration: true }
      : effectiveIndicator === "waiting"
        ? { label: "Waiting", textStyle: styles.statusRunningText, showDuration: true }
        : effectiveIndicator === "needs_input"
          ? { label: "Input", textStyle: styles.statusWarningText }
          : effectiveIndicator === "failed"
            ? { label: "Failed", textStyle: styles.statusDangerText }
            : isWoke
              ? { label: "Woke", textStyle: styles.statusWarningText }
              : effectiveIndicator === "attention" || stickyReviewDone
                ? { label: "Done", textStyle: styles.statusSuccessText }
                : null
    : null;

  const restingAgeIso = cardDisplay.showRelativeAge
    ? (row.statusEnteredAt ?? row.lastPromptAt ?? row.createdAt)
    : null;
  const workingStartedAt = row.statusEnteredAt ?? row.lastPromptAt ?? row.createdAt;
  const showAgeOnTitleLine = Boolean(restingAgeIso) && !hasDiffStat && !statusBadge;

  const hasInteractiveMeta =
    cardDisplay.showPullRequest && (pr !== null || state.githubTarget?.kind === "issue");
  const wrapNonInteractiveForWeb = IS_WEB && hasInteractiveMeta;

  // Flat `·`-separated subtitle items (mirrors Paseo's WorkspaceMetaRow).
  const metaNodes: Array<{ readonly key: string; readonly node: ReactNode }> = [];

  if (cardDisplay.showProjectName && row.projectDisplayName) {
    const projectText = (
      <Text numberOfLines={1} style={styles.metaShrinkText}>
        {row.projectDisplayName}
      </Text>
    );
    metaNodes.push({
      key: "project",
      node: wrapNonInteractiveForWeb ? (
        <View pointerEvents="none" style={metaShrinkStyle}>
          {projectText}
        </View>
      ) : (
        projectText
      ),
    });
  }

  if (statusBadge) {
    const showDuration = Boolean(statusBadge.showDuration && cardDisplay.showWorkingDuration);
    metaNodes.push({
      key: "status",
      node:
        showDuration || wrapNonInteractiveForWeb ? (
          <View pointerEvents="none" style={metaItemStyle}>
            <Text numberOfLines={1} style={statusBadge.textStyle}>
              {statusBadge.label}
            </Text>
            {showDuration ? (
              <WorkingDurationText startedAt={workingStartedAt} style={statusBadge.textStyle} />
            ) : null}
          </View>
        ) : (
          <Text numberOfLines={1} style={statusBadge.textStyle}>
            {statusBadge.label}
          </Text>
        ),
    });
  }

  if (cardDisplay.showBranch && row.branch) {
    metaNodes.push({
      key: "branch",
      node: (
        <View pointerEvents="none" style={branchInlineStyle}>
          <Icon name="GitBranch" size={11} color={colors.foregroundMuted} />
          <Text numberOfLines={1} ellipsizeMode="tail" style={styles.branchText}>
            {row.branch}
          </Text>
        </View>
      ),
    });
  }

  if (cardDisplay.showPullRequest && pr) {
    const prVisual = prIconAndColor(pr, colors);
    const checks = cardDisplay.showPrChecks ? checksMeta(pr.checksState, colors) : null;
    metaNodes.push({
      key: "pr",
      node: (
        <GitHubMetaLink
          accessibilityLabel={`Open pull request #${pr.number}${checks ? `, checks ${checks.label}` : ""}${isBabysitArmedOnPr ? ", babysit enabled" : ""}`}
          icon={prVisual.icon}
          iconColor={prVisual.color}
          label={`#${pr.number}`}
          suffix={prVisual.suffix}
          textStyle={styles.metaText}
          hoverColor={colors.foreground}
          onPress={handleOpenPr}
        >
          {checks ? <Icon name={checks.icon} size={11} color={checks.color} /> : null}
          {cardDisplay.showPrChecks && pr.reviewDecision === "changes_requested" ? (
            <Icon name="MessageSquareWarning" size={11} color={colors.statusWarning} />
          ) : cardDisplay.showPrChecks && pr.reviewDecision === "approved" && pr.state === "OPEN" ? (
            <Icon name="Check" size={11} color={colors.statusSuccess} />
          ) : null}
          {isBabysitArmedOnPr ? <Icon name="Baby" size={11} color={colors.foregroundMuted} /> : null}
        </GitHubMetaLink>
      ),
    });
  } else if (cardDisplay.showPullRequest && state.githubTarget?.kind === "issue") {
    const issue = state.githubTarget;
    metaNodes.push({
      key: "issue",
      node: (
        <GitHubMetaLink
          accessibilityLabel={`Open issue #${issue.number}`}
          icon="CircleDot"
          iconColor={colors.statusSuccess}
          label={`#${issue.number}`}
          textStyle={styles.metaText}
          hoverColor={colors.foreground}
          onPress={() => void openExternal(issue.url)}
        />
      ),
    });
  }

  if (cardDisplay.showHostLabel && hostLabel) {
    const hostText = (
      <Text numberOfLines={1} style={styles.metaShrinkText}>
        {hostLabel}
      </Text>
    );
    metaNodes.push({
      key: "host",
      node: wrapNonInteractiveForWeb ? (
        <View pointerEvents="none" style={metaShrinkStyle}>
          {hostText}
        </View>
      ) : (
        hostText
      ),
    });
  }

  if (restingAgeIso && !showAgeOnTitleLine && !statusBadge) {
    const ageEl = <RelativeAgeText isoTimestamp={restingAgeIso} style={styles.metaText} />;
    metaNodes.push({
      key: "age",
      node: wrapNonInteractiveForWeb ? <View pointerEvents="none">{ageEl}</View> : ageEl,
    });
  }

  const hasLeadingVisual = cardDisplay.showProjectIcon || dotColor !== null;
  const hasMetaRow = metaNodes.length > 0;
  const isSingleLine = !hasMetaRow && !woke;
  const leadingWidthOffset = cardDisplay.showProjectIcon
    ? typography.rowIconSize + 8
    : dotColor !== null
      ? 16
      : 0;
  const hasTrailingInfo =
    section === "pinned" || hasDiffStat || (showAgeOnTitleLine && Boolean(restingAgeIso));

  const trailingInfoNodes = hasTrailingInfo ? (
    <>
      {section === "pinned" ? <Icon name="Pin" size={11} color={colors.foregroundMuted} /> : null}
      {hasDiffStat ? (
        <>
          <Text style={styles.diffAddText}>+{row.diffAdditions}</Text>
          <Text style={styles.diffDelText}>-{row.diffDeletions}</Text>
        </>
      ) : showAgeOnTitleLine && restingAgeIso ? (
        <RelativeAgeText isoTimestamp={restingAgeIso} style={styles.titleAgeText} />
      ) : null}
    </>
  ) : null;

  return (
    <View
      {...webProps}
      style={{
        position: "relative",
        paddingHorizontal: 10,
        paddingVertical: isSingleLine ? 5 : 6,
        marginHorizontal: 4,
        borderRadius: 6,
        backgroundColor: rowFillColor,
        opacity: rowOpacity,
      }}
    >
      {/* Full-box hit target so clicking any pixel of the card switches to this workspace */}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${row.title}${statusBadge ? `, ${statusBadge.label}` : ""}${row.projectDisplayName ? `, ${row.projectDisplayName}` : ""}`}
        onPress={handleOpen}
        onLongPress={() => handleOpenMenu(null)}
        style={fullRowHitTargetStyle}
      />

      {/* Line 1: Leading visual (icon + corner status dot) + Title + SIBLING trailing diffstat / age / hover actions */}
      <View pointerEvents={showQuickActions || compact ? "box-none" : "none"} style={titleLineStyle}>
        <View pointerEvents="none" style={titlePressAreaStyle}>
          {hasLeadingVisual ? (
            cardDisplay.showProjectIcon ? (
              <View
                style={[
                  projectIconSlotStyle,
                  { width: typography.rowIconSize, height: typography.rowIconSize },
                ]}
              >
                {renderProjectIcon("row", false)}
                {dotColor ? (
                  isWaitingIndicator ? (
                    <View
                      style={{
                        position: "absolute",
                        right: -2,
                        bottom: -2,
                        width: 9,
                        height: 9,
                        borderRadius: 4.5,
                        backgroundColor: rowBgColor,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <View
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: 3,
                          borderWidth: 1.5,
                          borderColor: dotColor,
                        }}
                      />
                    </View>
                  ) : (
                    <View
                      style={{
                        position: "absolute",
                        right: -2,
                        bottom: -2,
                        width: 8,
                        height: 8,
                        borderRadius: 4,
                        backgroundColor: dotColor,
                        borderWidth: 1.5,
                        borderColor: rowBgColor,
                      }}
                    />
                  )
                ) : null}
              </View>
            ) : dotColor ? (
              <View style={standaloneDotSlotStyle}>
                <View
                  style={
                    isWaitingIndicator
                      ? {
                          width: 7,
                          height: 7,
                          borderRadius: 3.5,
                          borderWidth: 1.5,
                          borderColor: dotColor,
                        }
                      : {
                          width: 7,
                          height: 7,
                          borderRadius: 4,
                          backgroundColor: dotColor,
                        }
                  }
                />
              </View>
            ) : null
          ) : null}

          <Text
            numberOfLines={1}
            style={{
              color: colors.foreground,
              fontSize: typography.titleSize,
              lineHeight: typography.titleLineHeight,
              fontWeight:
                isSelected || isWoke || effectiveIndicator === "attention" || stickyReviewDone
                  ? "500"
                  : "400",
              opacity: isRegeneratingTitle ? 0.55 : shouldRecede && !hovered ? 0.76 : 1,
              flex: 1,
              minWidth: 0,
            }}
          >
            {row.title}
          </Text>
        </View>

        {showQuickActions ? (
          <View style={quickActionsStyle}>
            {triageShelves ? (
              section === "action" ? (
                <ActionIconButton
                  icon="Inbox"
                  label={`Move ${row.title} to Review`}
                  tooltip="Move to Review"
                  color={colors.foregroundMuted}
                  hoverBg={colors.surface2}
                  onPress={handleMoveToReview}
                />
              ) : (
                <ActionIconButton
                  icon="Flag"
                  label={`Move ${row.title} to Action`}
                  tooltip="Move to Action"
                  color={colors.foregroundMuted}
                  hoverBg={colors.surface2}
                  onPress={handleMoveToAction}
                />
              )
            ) : null}
            <ActionIconButton
              icon="Moon"
              label={`Snooze ${row.title}`}
              tooltip="Snooze"
              color={colors.foregroundMuted}
              hoverBg={colors.surface2}
              onPress={handleSnooze}
            />
            <ActionIconButton
              icon="CheckCheck"
              label={`Settle ${row.title}`}
              tooltip="Settle"
              color={colors.foregroundMuted}
              hoverBg={colors.surface2}
              onPress={handleSettle}
            />
            <ActionIconButton
              icon="MoreHorizontal"
              label={`Actions for ${row.title}`}
              tooltip="More actions"
              color={colors.foregroundMuted}
              hoverBg={colors.surface2}
              onPress={handleOpenMenuFromPress}
            />
          </View>
        ) : trailingInfoNodes || compact ? (
          <View pointerEvents={compact ? "box-none" : "none"} style={trailingMetaStyle}>
            {trailingInfoNodes ? (
              compact ? (
                <View pointerEvents="none" style={metaItemStyle}>
                  {trailingInfoNodes}
                </View>
              ) : (
                trailingInfoNodes
              )
            ) : null}
            {compact ? (
              <ActionIconButton
                icon="MoreHorizontal"
                label={`Actions for ${row.title}`}
                tooltip="More actions"
                color={colors.foregroundMuted}
                hoverBg={colors.surface2}
                onPress={handleOpenMenuFromPress}
              />
            ) : null}
          </View>
        ) : null}
      </View>

      {/* Line 2: Flat `·`-separated native Paseo subtitle aligned beneath the title */}
      {hasMetaRow ? (
        <View
          pointerEvents={hasInteractiveMeta ? "box-none" : "none"}
          style={[metaLineStyle, { paddingLeft: leadingWidthOffset }]}
        >
          {metaNodes.map((item, idx) => (
            <Fragment key={item.key}>
              {idx > 0 ? (
                wrapNonInteractiveForWeb ? (
                  <View pointerEvents="none">
                    <Text style={styles.metaSepText}>·</Text>
                  </View>
                ) : (
                  <Text style={styles.metaSepText}>·</Text>
                )
              ) : null}
              {item.node}
            </Fragment>
          ))}
        </View>
      ) : null}

      {/* Woke reason line (only while freshly woken & unvisited) */}
      {woke ? (
        <View pointerEvents="none" style={[wokeLineStyle, { paddingLeft: leadingWidthOffset }]}>
          <Icon name="Bell" size={11} color={colors.statusWarning} />
          <Text numberOfLines={1} style={styles.wokeText}>
            {woke.summary}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

function GitHubMetaLink({
  accessibilityLabel,
  icon,
  iconColor,
  label,
  suffix = "",
  textStyle,
  hoverColor,
  onPress,
  children,
}: {
  readonly accessibilityLabel: string;
  readonly icon: string;
  readonly iconColor: string;
  readonly label: string;
  readonly suffix?: string;
  readonly textStyle: TextStyle;
  readonly hoverColor: string;
  readonly onPress: () => void;
  readonly children?: ReactNode;
}) {
  const [hovered, setHovered] = useState(false);
  const hoverProps = useMemo(() => webHoverProps(setHovered), []);

  return (
    <Pressable
      accessibilityRole="link"
      accessibilityLabel={accessibilityLabel}
      onPress={onPress}
      {...hoverProps}
      style={metaItemStyle}
    >
      <Icon name={icon} size={12} color={iconColor} />
      <Text numberOfLines={1} style={hovered ? [textStyle, { color: hoverColor }] : textStyle}>
        <Text style={hovered ? underlineTextStyle : undefined}>{label}</Text>
        {suffix}
      </Text>
      {children}
    </Pressable>
  );
}

const underlineTextStyle: TextStyle = {
  textDecorationLine: "underline",
};

function ActionIconButton({
  icon,
  label,
  tooltip,
  color,
  hoverBg,
  onPress,
}: {
  readonly icon: string;
  readonly label: string;
  readonly tooltip: string;
  readonly color: string;
  readonly hoverBg: string;
  readonly onPress: (event?: unknown) => void;
}) {
  const ref = useRef<View>(null);
  useEffect(() => {
    // On web the Pressable renders a DOM element; give it a native hover tooltip.
    if (Platform.OS !== "web") return;
    const node = ref.current as unknown as { setAttribute?: (name: string, value: string) => void } | null;
    node?.setAttribute?.("title", tooltip);
  }, [tooltip]);
  return (
    <Pressable
      ref={ref}
      accessibilityRole="button"
      accessibilityLabel={label}
      hitSlop={4}
      onPress={onPress}
      style={({ pressed }) => [
        iconButtonStyle,
        pressed ? { backgroundColor: hoverBg, opacity: 0.8 } : null,
      ]}
    >
      <Icon name={icon} size={13} color={color} />
    </Pressable>
  );
}

const fullRowHitTargetStyle = {
  position: "absolute",
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  borderRadius: 6,
} as const;

const titleLineStyle = {
  flexDirection: "row",
  alignItems: "center",
  minHeight: 20,
} as const;

const titlePressAreaStyle = {
  flexDirection: "row",
  alignItems: "center",
  flex: 1,
  minWidth: 0,
} as const;

const projectIconSlotStyle = {
  width: 18,
  height: 18,
  marginRight: 8,
  flexShrink: 0,
  position: "relative",
} as const;

const standaloneDotSlotStyle = {
  width: 10,
  height: 18,
  marginRight: 6,
  flexShrink: 0,
  alignItems: "center",
  justifyContent: "center",
} as const;

const metaLineStyle = {
  flexDirection: "row",
  alignItems: "center",
  flexWrap: "nowrap",
  gap: 5,
  marginTop: 2,
  minWidth: 0,
  overflow: "hidden",
} as const;

const metaShrinkStyle = {
  flexShrink: 1,
  minWidth: 0,
} as const;

const branchInlineStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 3,
  flexShrink: 2,
  minWidth: 0,
  overflow: "hidden",
} as const;

const slimRowLineStyle = {
  flexDirection: "row",
  alignItems: "center",
  minHeight: 22,
  gap: 8,
} as const;

const slimPressAreaStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 8,
  flex: 1,
  minWidth: 0,
} as const;

const trailingMetaStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 6,
  marginLeft: 8,
  flexShrink: 0,
} as const;

const diffStatStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 4,
  flexShrink: 0,
} as const;

const quickActionsStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 2,
  marginLeft: 6,
  flexShrink: 0,
} as const;

const iconButtonStyle = {
  padding: 3,
  borderRadius: 4,
} as const;

const fixedIconWrapStyle = {
  flexShrink: 0,
} as const;

const metaItemStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 3,
  flexShrink: 0,
} as const;

const subLineStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 4,
  paddingLeft: 24,
  marginTop: 2,
  minWidth: 0,
} as const;

const wokeLineStyle = {
  flexDirection: "row",
  alignItems: "center",
  gap: 4,
  marginTop: 2,
  minWidth: 0,
} as const;

export const rowLayoutStyles = {
  titleLine: titleLineStyle,
  titlePressArea: titlePressAreaStyle,
  projectIconSlot: projectIconSlotStyle,
  standaloneDotSlot: standaloneDotSlotStyle,
  metaLine: metaLineStyle,
  branchInline: branchInlineStyle,
  trailingMeta: trailingMetaStyle,
  diffStat: diffStatStyle,
  fixedIconWrap: fixedIconWrapStyle,
  metaItem: metaItemStyle,
} as const;
