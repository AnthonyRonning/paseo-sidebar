import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { type ComponentRef, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Modal as RNModal, Text, View } from "react-native";
import {
  resolveEffectiveBabysit,
  type GitHubTarget,
  type WorkspacePrSummary,
  type WorkspaceSidebarState,
  type WorkspaceSnooze,
} from "../shared/metadata";
import type { SidebarSection } from "../shared/sections";
import { resolveSnoozePresets } from "../shared/snooze";
import { resolveSidebarTypography } from "../shared/typography";
import {
  clampMenuPosition,
  openExternal,
  useWebMenuDismiss,
  webBackdropContextMenuProps,
  webHoverProps,
  type MenuAnchorPoint,
} from "./web";

const FLOATING_MENU_WIDTH = 228;
const SNOOZE_SUBMENU_WIDTH = 244;

export function WorkspaceMenuModal({
  open,
  onOpenChange,
  anchor,
  compact,
  workspaceTitle,
  branch,
  directory,
  section,
  triageShelves = false,
  babysitByDefault = false,
  isPinned,
  canMoveUp,
  canMoveDown,
  state,
  snooze,
  pr,
  detectedTarget,
  detectedTargets,
  theme,
  onTogglePin,
  onMoveToAction,
  onMoveToReview,
  onMoveUp,
  onMoveDown,
  onSnoozeGitHubQuick,
  onOpenCustomGitHubSnooze,
  onSnoozeTimePreset,
  onOpenCustomSnooze,
  onOpenSnoozeSheet,
  onWake,
  onCheckGitHubNow,
  onSettle,
  onUnsettle,
  onHide,
  onUnhide,
  onToggleBabysit,
  onToggleAutoSettle,
  onOpenLinkModal,
  onRename,
  onRegenerateTitle,
  onCopyBranch,
  onCopyPath,
  onArchive,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly anchor: MenuAnchorPoint | null;
  readonly compact: boolean;
  readonly workspaceTitle: string;
  readonly branch: string | null;
  readonly directory: string;
  readonly section: SidebarSection;
  readonly triageShelves?: boolean;
  readonly babysitByDefault?: boolean;
  readonly isPinned: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
  readonly state: WorkspaceSidebarState;
  readonly snooze: WorkspaceSnooze | null;
  readonly pr: WorkspacePrSummary | null;
  readonly detectedTarget: GitHubTarget | null;
  readonly detectedTargets?: ReadonlyArray<GitHubTarget>;
  readonly theme: PluginTheme;
  readonly onTogglePin: () => void;
  readonly onMoveToAction: () => void;
  readonly onMoveToReview: () => void;
  readonly onMoveUp: () => void;
  readonly onMoveDown: () => void;
  readonly onSnoozeGitHubQuick: () => void;
  readonly onOpenCustomGitHubSnooze?: () => void;
  readonly onSnoozeTimePreset: (snoozedUntil: string) => void;
  readonly onOpenCustomSnooze: () => void;
  readonly onOpenSnoozeSheet: () => void;
  readonly onWake: () => void;
  readonly onCheckGitHubNow: () => void;
  readonly onSettle: () => void;
  readonly onUnsettle: () => void;
  readonly onHide: () => void;
  readonly onUnhide: () => void;
  readonly onToggleBabysit: () => void;
  readonly onToggleAutoSettle: () => void;
  readonly onOpenLinkModal: () => void;
  readonly onRename: (nextTitle: string | null) => Promise<void>;
  readonly onRegenerateTitle: () => void;
  readonly onCopyBranch: () => void;
  readonly onCopyPath: () => void;
  readonly onArchive: () => void;
}) {
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(workspaceTitle);
  const [measuredHeight, setMeasuredHeight] = useState(320);
  const [submenuHeight, setSubmenuHeight] = useState(210);
  const [snoozeRowTop, setSnoozeRowTop] = useState(32);
  const [snoozeSubmenuOpen, setSnoozeSubmenuOpen] = useState(false);
  const [prevOpen, setPrevOpen] = useState(open);
  const [activeTitle, setActiveTitle] = useState(workspaceTitle);
  const renameInputRef = useRef<ComponentRef<typeof TextInput>>(null);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setConfirmArchive(false);
      setRenaming(false);
      setTitleDraft(workspaceTitle);
      setActiveTitle(workspaceTitle);
      setSnoozeSubmenuOpen(false);
    }
  }

  useEffect(() => {
    if (!open || !renaming) return;
    const focusAndSelect = () => {
      const input = renameInputRef.current;
      if (!input) return;
      input.focus();
      if (Platform.OS === "web") {
        (input as unknown as { select?: () => void }).select?.();
      }
    };
    const first = setTimeout(focusAndSelect, 50);
    const retry = setTimeout(() => {
      const input = renameInputRef.current;
      if (input && !input.isFocused?.()) {
        focusAndSelect();
      }
    }, 180);
    return () => {
      clearTimeout(first);
      clearTimeout(retry);
    };
  }, [open, renaming]);

  const submitRename = useCallback(async () => {
    const trimmed = titleDraft.trim();
    await onRename(trimmed.length > 0 ? trimmed : null);
    onOpenChange(false);
  }, [onOpenChange, onRename, titleDraft]);

  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const isDesktopWeb = !compact && Platform.OS === "web";
  const isDesktopFloating = isDesktopWeb && anchor !== null;
  const useFloatingMenu = open && !renaming && isDesktopFloating;
  useWebMenuDismiss(useFloatingMenu, close);

  const timePresets = useMemo(() => (open ? resolveSnoozePresets(new Date()) : []), [open]);

  const position = useMemo(() => {
    if (!anchor) return { x: 16, y: 16 };
    return clampMenuPosition(anchor, FLOATING_MENU_WIDTH, measuredHeight);
  }, [anchor, measuredHeight]);

  const submenuPosition = useMemo(() => {
    const preferredX = position.x + FLOATING_MENU_WIDTH - 2;
    const preferredY = position.y + snoozeRowTop;
    const rightClamped = clampMenuPosition(
      { x: preferredX, y: preferredY },
      SNOOZE_SUBMENU_WIDTH,
      submenuHeight,
    );
    // If right side didn't fit and collided over main menu, flip submenu to the left of main menu.
    if (rightClamped.x < preferredX - 4 && position.x >= SNOOZE_SUBMENU_WIDTH + 8) {
      return clampMenuPosition(
        { x: position.x - SNOOZE_SUBMENU_WIDTH + 2, y: preferredY },
        SNOOZE_SUBMENU_WIDTH,
        submenuHeight,
      );
    }
    return rightClamped;
  }, [position.x, position.y, snoozeRowTop, submenuHeight]);

  const backdropContextProps = useMemo(() => webBackdropContextMenuProps(close), [close]);

  const { colors } = theme;
  const typography = resolveSidebarTypography(theme.fontSize);
  const runAndClose = (fn: () => void) => () => {
    onOpenChange(false);
    fn();
  };
  const closeSubmenu = useCallback(() => setSnoozeSubmenuOpen(false), []);

  const effectiveTargets =
    detectedTargets && detectedTargets.length > 0
      ? detectedTargets
      : detectedTarget
        ? [detectedTarget]
        : [];
  const ghSnoozeLabel =
    effectiveTargets.length > 1
      ? `Until GitHub activity (#${effectiveTargets[0]!.number} +${effectiveTargets.length - 1})`
      : effectiveTargets.length === 1
        ? `Until GitHub activity (#${effectiveTargets[0]!.number})`
        : "Until GitHub activity";

  const regenMs = state.regenerateTitleRequestedAt
    ? Date.parse(state.regenerateTitleRequestedAt)
    : Number.NaN;
  const isRegeneratingTitle = Number.isFinite(regenMs) && Date.now() - regenMs < 90_000;
  const babysitEnabled = resolveEffectiveBabysit(state, babysitByDefault);
  const babysitLabel = babysitEnabled
    ? state.babysit === null && babysitByDefault
      ? "Babysit PR: On (default)"
      : "Babysit PR: On"
    : "Babysit PR: Off";

  const menuItems = (
    <View style={{ gap: 1 }}>
      {triageShelves ? (
        section === "action" ? (
          <MenuItem
            icon="Inbox"
            label="Move to Review"
            theme={theme}
            onHoverIn={closeSubmenu}
            onPress={runAndClose(onMoveToReview)}
          />
        ) : (
          <MenuItem
            icon="Flag"
            label="Move to Action"
            theme={theme}
            onHoverIn={closeSubmenu}
            onPress={runAndClose(onMoveToAction)}
          />
        )
      ) : null}

      {section === "settled" ? (
        <MenuItem
          icon="RotateCcw"
          label="Un-settle"
          theme={theme}
          onHoverIn={closeSubmenu}
          onPress={runAndClose(onUnsettle)}
        />
      ) : (
        <MenuItem
          icon="CheckCheck"
          label="Settle"
          theme={theme}
          onHoverIn={closeSubmenu}
          onPress={runAndClose(onSettle)}
        />
      )}

      {section === "snoozed" ? (
        <>
          <MenuItem
            icon="Bell"
            label="Wake now"
            color={colors.accent}
            theme={theme}
            onHoverIn={closeSubmenu}
            onPress={runAndClose(onWake)}
          />
          {snooze?.github ? (
            <MenuItem
              icon="RefreshCw"
              label="Check GitHub now"
              theme={theme}
              onHoverIn={closeSubmenu}
              onPress={runAndClose(onCheckGitHubNow)}
            />
          ) : null}
        </>
      ) : (
        <View
          onLayout={(e) => setSnoozeRowTop(Math.round(e.nativeEvent.layout.y))}
        >
          <MenuItem
            icon="Moon"
            label="Snooze"
            chevron
            active={useFloatingMenu && snoozeSubmenuOpen}
            theme={theme}
            onHoverIn={() => {
              if (useFloatingMenu) setSnoozeSubmenuOpen(true);
            }}
            onPress={() => {
              if (useFloatingMenu) {
                setSnoozeSubmenuOpen((v) => !v);
              } else {
                onOpenChange(false);
                onOpenSnoozeSheet();
              }
            }}
          />
        </View>
      )}

      <MenuItem
        icon="Pin"
        label={isPinned ? "Unpin" : "Pin"}
        theme={theme}
        onHoverIn={closeSubmenu}
        onPress={runAndClose(onTogglePin)}
      />

      {canMoveUp ? (
        <MenuItem
          icon="ArrowUp"
          label="Move up"
          theme={theme}
          onHoverIn={closeSubmenu}
          onPress={runAndClose(onMoveUp)}
        />
      ) : null}
      {canMoveDown ? (
        <MenuItem
          icon="ArrowDown"
          label="Move down"
          theme={theme}
          onHoverIn={closeSubmenu}
          onPress={runAndClose(onMoveDown)}
        />
      ) : null}

      {section === "hidden" ? (
        <MenuItem
          icon="Eye"
          label="Unhide"
          theme={theme}
          onHoverIn={closeSubmenu}
          onPress={runAndClose(onUnhide)}
        />
      ) : (
        <MenuItem
          icon="EyeOff"
          label="Hide"
          theme={theme}
          onHoverIn={closeSubmenu}
          onPress={runAndClose(onHide)}
        />
      )}

      <View
        style={{
          height: 1,
          backgroundColor: colors.border,
          marginVertical: 4,
          marginHorizontal: 4,
        }}
      />

      <MenuItem
        icon="Pencil"
        label="Rename…"
        theme={theme}
        onHoverIn={closeSubmenu}
        onPress={() => setRenaming(true)}
      />

      <MenuItem
        icon="Sparkles"
        label={isRegeneratingTitle ? "Regenerating title…" : "Regenerate title"}
        disabled={isRegeneratingTitle}
        theme={theme}
        onHoverIn={closeSubmenu}
        onPress={runAndClose(onRegenerateTitle)}
      />

      {branch ? (
        <MenuItem
          icon="GitBranch"
          label="Copy branch name"
          theme={theme}
          onHoverIn={closeSubmenu}
          onPress={runAndClose(onCopyBranch)}
        />
      ) : null}

      {directory ? (
        <MenuItem
          icon="Copy"
          label="Copy path"
          theme={theme}
          onHoverIn={closeSubmenu}
          onPress={runAndClose(onCopyPath)}
        />
      ) : null}

      <MenuItem
        icon="Link"
        label={state.githubTarget ? "Edit linked PR / Issue URL…" : "Link PR / Issue URL…"}
        theme={theme}
        onHoverIn={closeSubmenu}
        onPress={runAndClose(onOpenLinkModal)}
      />

      {pr?.url || state.githubTarget?.url ? (
        <MenuItem
          icon="ExternalLink"
          label="Open on GitHub"
          theme={theme}
          onHoverIn={closeSubmenu}
          onPress={runAndClose(() => {
            const url = state.githubTarget?.url ?? pr?.url;
            if (url) void openExternal(url);
          })}
        />
      ) : null}

      <MenuItem
        icon="Baby"
        label={babysitLabel}
        theme={theme}
        onHoverIn={closeSubmenu}
        onPress={runAndClose(onToggleBabysit)}
      />

      <MenuItem
        icon="SlidersHorizontal"
        label={`Auto-settle: ${state.autoSettleDisabled ? "Disabled" : "Enabled"}`}
        theme={theme}
        onHoverIn={closeSubmenu}
        onPress={runAndClose(onToggleAutoSettle)}
      />

      <View
        style={{
          height: 1,
          backgroundColor: colors.border,
          marginVertical: 4,
          marginHorizontal: 4,
        }}
      />

      {confirmArchive ? (
        <MenuItem
          icon="Archive"
          label="Click again to confirm archive"
          color={colors.statusDanger}
          theme={theme}
          onHoverIn={closeSubmenu}
          onPress={runAndClose(onArchive)}
        />
      ) : (
        <MenuItem
          icon="Archive"
          label="Archive workspace"
          color={colors.statusDanger}
          theme={theme}
          onHoverIn={closeSubmenu}
          onPress={() => setConfirmArchive(true)}
        />
      )}
    </View>
  );

  // Desktop/web floating context menu + side-by-side Snooze flyout submenu
  if (useFloatingMenu) {
    return (
      <RNModal visible transparent animationType="none" onRequestClose={close}>
        <View style={{ flex: 1 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close context menu"
            onPress={close}
            style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
            {...backdropContextProps}
          />
          <View
            onLayout={(e) => {
              const h = Math.ceil(e.nativeEvent.layout.height);
              if (h > 0 && h !== measuredHeight) setMeasuredHeight(h);
            }}
            style={{
              position: "absolute",
              left: position.x,
              top: position.y,
              width: FLOATING_MENU_WIDTH,
              backgroundColor: colors.surface1,
              borderColor: colors.border,
              borderWidth: 1,
              borderRadius: 8,
              padding: 4,
              shadowColor: "#000000",
              shadowOpacity: 0.35,
              shadowRadius: 16,
              shadowOffset: { width: 0, height: 6 },
              elevation: 12,
            }}
          >
            {menuItems}
          </View>

          {snoozeSubmenuOpen && section !== "snoozed" ? (
            <View
              onLayout={(e) => {
                const h = Math.ceil(e.nativeEvent.layout.height);
                if (h > 0 && h !== submenuHeight) setSubmenuHeight(h);
              }}
              style={{
                position: "absolute",
                left: submenuPosition.x,
                top: submenuPosition.y,
                width: SNOOZE_SUBMENU_WIDTH,
                backgroundColor: colors.surface1,
                borderColor: colors.border,
                borderWidth: 1,
                borderRadius: 8,
                padding: 4,
                shadowColor: "#000000",
                shadowOpacity: 0.35,
                shadowRadius: 16,
                shadowOffset: { width: 0, height: 6 },
                elevation: 13,
              }}
            >
              <View style={{ gap: 1 }}>
                <SubmenuItem
                  label={ghSnoozeLabel}
                  theme={theme}
                  onPress={runAndClose(onSnoozeGitHubQuick)}
                />
                {effectiveTargets.length > 0 && onOpenCustomGitHubSnooze ? (
                  <SubmenuItem
                    label="Watch multiple PRs / GitHub options..."
                    theme={theme}
                    onPress={runAndClose(onOpenCustomGitHubSnooze)}
                  />
                ) : null}
                {timePresets.map((preset) => (
                  <SubmenuItem
                    key={preset.id}
                    label={`${preset.label} (${preset.whenLabel})`}
                    theme={theme}
                    onPress={runAndClose(() => onSnoozeTimePreset(preset.snoozedUntil))}
                  />
                ))}
                <View
                  style={{
                    height: 1,
                    backgroundColor: colors.border,
                    marginVertical: 4,
                    marginHorizontal: 4,
                  }}
                />
                <SubmenuItem
                  label="Custom..."
                  theme={theme}
                  onPress={runAndClose(onOpenCustomSnooze)}
                />
              </View>
            </View>
          ) : null}
        </View>
      </RNModal>
    );
  }

  // On desktop/web, don't mount the sheet Modal at all unless Rename is active (or animating closed).
  if (isDesktopWeb && !renaming && (!open || anchor !== null)) {
    return null;
  }

  // Rename dialog or mobile/compact sheet
  return (
    <Modal
      title={renaming ? `Rename — ${activeTitle}` : activeTitle}
      open={open}
      onOpenChange={onOpenChange}
    >
      <Modal.Content>
        {renaming ? (
          <View style={{ gap: 10 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: typography.bodySize }}>
              Rename workspace (leave empty to reset to branch name):
            </Text>
            <TextInput
              ref={renameInputRef}
              value={titleDraft}
              onChangeText={setTitleDraft}
              autoFocus
              selectTextOnFocus
              returnKeyType="done"
              onSubmitEditing={() => {
                void submitRename();
              }}
              style={{
                color: colors.foreground,
                backgroundColor: colors.surface1,
                borderColor: colors.border,
                borderWidth: 1,
                borderRadius: 6,
                paddingHorizontal: 10,
                paddingVertical: 8,
                fontSize: typography.inputSize,
              }}
            />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  if (isDesktopWeb) {
                    onOpenChange(false);
                  } else {
                    setRenaming(false);
                  }
                }}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: typography.bodySize }}>
                  Cancel
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  void submitRename();
                }}
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 7,
                  borderRadius: 6,
                  backgroundColor: colors.accent,
                }}
              >
                <Text
                  style={{
                    color: colors.accentForeground,
                    fontSize: typography.bodySize,
                    fontWeight: "600",
                  }}
                >
                  Save
                </Text>
              </Pressable>
            </View>
          </View>
        ) : (
          menuItems
        )}
      </Modal.Content>
    </Modal>
  );
}

function MenuItem({
  icon,
  label,
  chevron,
  active,
  disabled,
  color,
  theme,
  onHoverIn,
  onPress,
}: {
  readonly icon: string;
  readonly label: string;
  readonly chevron?: boolean;
  readonly active?: boolean;
  readonly disabled?: boolean;
  readonly color?: string;
  readonly theme: PluginTheme;
  readonly onHoverIn?: () => void;
  readonly onPress: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const hoverProps = useMemo(
    () =>
      webHoverProps((next) => {
        setHovered(next);
        if (next) onHoverIn?.();
      }),
    [onHoverIn],
  );
  const ink = disabled ? theme.colors.foregroundMuted : (color ?? theme.colors.foreground);
  const typography = resolveSidebarTypography(theme.fontSize);

  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingHorizontal: 8,
        paddingVertical: 6,
        borderRadius: 5,
        opacity: disabled ? 0.6 : 1,
        backgroundColor: !disabled && (pressed || hovered || active) ? theme.colors.surface2 : "transparent",
      })}
    >
      <Icon name={icon} size={13} color={ink} />
      <Text
        numberOfLines={1}
        style={{
          color: ink,
          fontSize: typography.bodySize,
          lineHeight: typography.bodyLineHeight,
          flex: 1,
        }}
      >
        {label}
      </Text>
      {chevron ? <Icon name="ChevronRight" size={13} color={theme.colors.foregroundMuted} /> : null}
    </Pressable>
  );
}

function SubmenuItem({
  label,
  theme,
  onPress,
}: {
  readonly label: string;
  readonly theme: PluginTheme;
  readonly onPress: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const hoverProps = useMemo(() => webHoverProps(setHovered), []);
  const typography = resolveSidebarTypography(theme.fontSize);

  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 5,
        backgroundColor: pressed || hovered ? theme.colors.surface2 : "transparent",
      })}
    >
      <Text
        numberOfLines={1}
        style={{
          color: theme.colors.foreground,
          fontSize: typography.bodySize,
          lineHeight: typography.bodyLineHeight,
          flex: 1,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}
