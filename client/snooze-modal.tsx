import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Platform, Pressable, Modal as RNModal, Text, View } from "react-native";
import { parseGitHubUrls } from "../shared/github-url";
import {
  dedupeGitHubTargets,
  gitHubTargetIdentity,
  type GitHubTarget,
  type GitHubTriggers,
} from "../shared/metadata";
import {
  localSnoozeDate,
  localSnoozeTime,
  resolveCustomSnooze,
  resolveFallbackTimerPresets,
  resolveSnoozePresets,
  type FallbackTimerPresetId,
} from "../shared/snooze";
import { resolveSidebarTypography } from "../shared/typography";
import {
  clampMenuPosition,
  useWebMenuDismiss,
  webBackdropContextMenuProps,
  webHoverProps,
  type MenuAnchorPoint,
} from "./web";

export type SnoozeModalInitialMode = "menu" | "custom-time" | "custom-github";

type ModalMode = "menu" | "custom";
type CustomTab = "time" | "github";

const FLOATING_SNOOZE_WIDTH = 244;

export function SnoozeModal({
  open,
  onOpenChange,
  initialMode = "menu",
  anchor,
  compact,
  workspaceTitle,
  detectedTarget,
  detectedTargets,
  defaultTriggers,
  babysitEnabled = false,
  babysitByDefault = false,
  theme,
  onSnoozeTime,
  onSnoozeGitHub,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialMode?: SnoozeModalInitialMode;
  readonly anchor: MenuAnchorPoint | null;
  readonly compact: boolean;
  readonly workspaceTitle: string;
  readonly detectedTarget: GitHubTarget | null;
  readonly detectedTargets?: ReadonlyArray<GitHubTarget>;
  readonly defaultTriggers: GitHubTriggers;
  readonly babysitEnabled?: boolean;
  readonly babysitByDefault?: boolean;
  readonly theme: PluginTheme;
  readonly onSnoozeTime: (snoozedUntil: string) => Promise<void>;
  readonly onSnoozeGitHub: (input: {
    readonly target: GitHubTarget;
    readonly targets: ReadonlyArray<GitHubTarget>;
    readonly triggers: GitHubTriggers;
    readonly fallbackUntil: string | null;
    readonly saveTargetOverride: boolean;
    readonly babysitOverride?: boolean | null;
  }) => Promise<void>;
}) {
  const initialTargets = useMemo(() => {
    if (detectedTargets && detectedTargets.length > 0) {
      return dedupeGitHubTargets(detectedTargets);
    }
    return detectedTarget ? [detectedTarget] : [];
  }, [detectedTarget, detectedTargets]);

  const [mode, setMode] = useState<ModalMode>("menu");
  const [customTab, setCustomTab] = useState<CustomTab>("time");
  const [watchedTargets, setWatchedTargets] = useState<GitHubTarget[]>([]);
  const [urlInput, setUrlInput] = useState("");
  const [triggers, setTriggers] = useState<GitHubTriggers>(defaultTriggers);
  const [babysitDraft, setBabysitDraft] = useState(babysitEnabled);
  const [fallbackId, setFallbackId] = useState<FallbackTimerPresetId>("none");
  const [customTimeMode, setCustomTimeMode] = useState<"duration" | "date">("duration");
  const [durationAmount, setDurationAmount] = useState("2");
  const [durationUnit, setDurationUnit] = useState<"minutes" | "hours" | "days">("hours");
  const [dateStr, setDateStr] = useState("");
  const [timeStr, setTimeStr] = useState("09:00");
  const [error, setError] = useState<string | null>(null);
  const [measuredHeight, setMeasuredHeight] = useState(240);

  const initialTargetsSignature = initialTargets.map(gitHubTargetIdentity).join("|");

  useEffect(() => {
    if (!open) return;
    const now = new Date();
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60_000);
    if (initialMode === "custom-github") {
      setMode("custom");
      setCustomTab("github");
    } else if (initialMode === "custom-time") {
      setMode("custom");
      setCustomTab("time");
    } else {
      setMode("menu");
      setCustomTab("time");
    }
    setWatchedTargets(initialTargets);
    setUrlInput("");
    setTriggers(defaultTriggers);
    setBabysitDraft(babysitEnabled);
    setFallbackId("none");
    setCustomTimeMode("duration");
    setDurationAmount("2");
    setDurationUnit("hours");
    setDateStr(localSnoozeDate(tomorrow));
    setTimeStr(localSnoozeTime(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 0)));
    setError(null);
  }, [open, initialMode, initialTargetsSignature, defaultTriggers, babysitEnabled]);

  const close = useCallback(() => onOpenChange(false), [onOpenChange]);
  const useFloatingMenu =
    open && mode === "menu" && !compact && Platform.OS === "web" && anchor !== null;
  useWebMenuDismiss(useFloatingMenu, close);

  const position = useMemo(() => {
    if (!anchor) return { x: 16, y: 16 };
    return clampMenuPosition(anchor, FLOATING_SNOOZE_WIDTH, measuredHeight);
  }, [anchor, measuredHeight]);

  const backdropContextProps = useMemo(() => webBackdropContextMenuProps(close), [close]);

  const timePresets = useMemo(() => (open ? resolveSnoozePresets(new Date()) : []), [open]);
  const fallbackPresets = useMemo(
    () => (open ? resolveFallbackTimerPresets(new Date()) : []),
    [open],
  );

  const handleOneClickGitHub = useCallback(() => {
    if (initialTargets.length === 0) {
      setMode("custom");
      setCustomTab("github");
      return;
    }
    // Close right away: the sidebar shows the snooze optimistically and
    // errors surface as a toast.
    onOpenChange(false);
    void onSnoozeGitHub({
      target: initialTargets[0]!,
      targets: initialTargets,
      triggers: defaultTriggers,
      fallbackUntil: null,
      saveTargetOverride: false,
    });
  }, [initialTargets, defaultTriggers, onSnoozeGitHub, onOpenChange]);

  const handleAddUrls = useCallback(() => {
    const trimmed = urlInput.trim();
    if (!trimmed) return;
    const { targets: parsed, invalid } = parseGitHubUrls(trimmed);
    if (invalid.length > 0) {
      setError(
        `Invalid GitHub PR/issue URL: ${invalid[0]} (expected https://github.com/owner/repo/pull/123).`,
      );
      return;
    }
    if (parsed.length === 0) return;
    setWatchedTargets((prev) => dedupeGitHubTargets([...prev, ...parsed]));
    setUrlInput("");
    setError(null);
  }, [urlInput]);

  const handleRemoveTarget = useCallback((targetToRemove: GitHubTarget) => {
    const removeKey = gitHubTargetIdentity(targetToRemove);
    setWatchedTargets((prev) => prev.filter((item) => gitHubTargetIdentity(item) !== removeKey));
    setError(null);
  }, []);

  const handleConfirmGitHubCustom = useCallback(() => {
    const trimmed = urlInput.trim();
    let finalTargets = watchedTargets;
    if (trimmed) {
      const { targets: parsed, invalid } = parseGitHubUrls(trimmed);
      if (invalid.length > 0) {
        setError(
          `Invalid GitHub PR/issue URL: ${invalid[0]} (expected https://github.com/owner/repo/pull/123).`,
        );
        return;
      }
      finalTargets = dedupeGitHubTargets([...watchedTargets, ...parsed]);
    }
    if (finalTargets.length === 0) {
      setError(
        "Add at least one valid GitHub PR or issue URL (e.g. https://github.com/owner/repo/pull/123).",
      );
      return;
    }
    if (
      !triggers.comments &&
      !triggers.reviews &&
      !triggers.commits &&
      !triggers.checks &&
      !triggers.prState
    ) {
      setError("Select at least one GitHub activity trigger.");
      return;
    }
    const primary = finalTargets[0]!;
    const fallbackPreset = fallbackPresets.find((p) => p.id === fallbackId);
    const saveOverride = Boolean(
      finalTargets.length === 1 && (!detectedTarget || primary.url !== detectedTarget.url),
    );
    const babysitOverride =
      babysitDraft !== babysitEnabled
        ? babysitDraft === babysitByDefault
          ? null
          : babysitDraft
        : undefined;
    setError(null);
    // Close right away: the sidebar shows the snooze optimistically and
    // errors surface as a toast.
    onOpenChange(false);
    void onSnoozeGitHub({
      target: primary,
      targets: finalTargets,
      triggers,
      fallbackUntil: fallbackPreset?.snoozedUntil ?? null,
      saveTargetOverride: saveOverride,
      ...(babysitOverride !== undefined ? { babysitOverride } : {}),
    });
  }, [
    urlInput,
    watchedTargets,
    detectedTarget,
    triggers,
    babysitDraft,
    babysitEnabled,
    babysitByDefault,
    fallbackPresets,
    fallbackId,
    onSnoozeGitHub,
    onOpenChange,
  ]);

  const handleConfirmCustomTime = useCallback(() => {
    const resolved = resolveCustomSnooze(
      customTimeMode === "duration"
        ? { mode: "duration", amount: durationAmount, unit: durationUnit }
        : { mode: "date", date: dateStr, time: timeStr },
      new Date(),
    );
    if (!resolved) {
      setError("Enter a valid future time or positive duration.");
      return;
    }
    setError(null);
    // Close right away: the sidebar shows the snooze optimistically and
    // errors surface as a toast.
    onOpenChange(false);
    void onSnoozeTime(resolved);
  }, [customTimeMode, durationAmount, durationUnit, dateStr, timeStr, onSnoozeTime, onOpenChange]);

  const { colors } = theme;
  const typography = resolveSidebarTypography(theme.fontSize);
  const ghLabel =
    initialTargets.length > 1
      ? `Until GitHub activity (#${initialTargets[0]!.number} +${initialTargets.length - 1})`
      : initialTargets.length === 1
        ? `Until GitHub activity (#${initialTargets[0]!.number})`
        : "Until GitHub activity";

  const flatMenuItems = (
    <View style={{ gap: 1 }}>
      <SnoozeMenuItem
        label={ghLabel}
        theme={theme}
        onPress={handleOneClickGitHub}
      />

      {initialTargets.length > 0 ? (
        <SnoozeMenuItem
          label="Watch multiple PRs / GitHub options..."
          theme={theme}
          onPress={() => {
            setCustomTab("github");
            setMode("custom");
          }}
        />
      ) : null}

      {timePresets.map((preset) => (
        <SnoozeMenuItem
          key={preset.id}
          label={`${preset.label} (${preset.whenLabel})`}
          theme={theme}
          onPress={() => {
            // Close right away: the sidebar shows the snooze optimistically and
            // errors surface as a toast.
            onOpenChange(false);
            void onSnoozeTime(preset.snoozedUntil);
          }}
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

      <SnoozeMenuItem
        label="Custom..."
        theme={theme}
        onPress={() => {
          setCustomTab("time");
          setMode("custom");
        }}
      />
    </View>
  );

  if (useFloatingMenu) {
    return (
      <RNModal visible transparent animationType="none" onRequestClose={close}>
        <View style={{ flex: 1 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close snooze menu"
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
              width: FLOATING_SNOOZE_WIDTH,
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
            {flatMenuItems}
          </View>
        </View>
      </RNModal>
    );
  }

  return (
    <Modal title={`Snooze — ${workspaceTitle}`} open={open} onOpenChange={onOpenChange}>
      <Modal.Content>
        {mode === "menu" ? flatMenuItems : null}

        {mode === "custom" ? (
          <View style={{ gap: 12 }}>
            {/* Switch between Custom Time and Custom GitHub */}
            <View style={{ flexDirection: "row", gap: 6 }}>
              {(
                [
                  { id: "time", label: "Time" },
                  { id: "github", label: "GitHub activity" },
                ] as const
              ).map((tab) => {
                const active = customTab === tab.id;
                return (
                  <Pressable
                    key={tab.id}
                    accessibilityRole="button"
                    onPress={() => {
                      setCustomTab(tab.id);
                      setError(null);
                    }}
                    style={{
                      flex: 1,
                      alignItems: "center",
                      paddingVertical: 7,
                      borderRadius: 6,
                      backgroundColor: active ? colors.surface2 : colors.surface1,
                      borderWidth: 1,
                      borderColor: active ? colors.accent : colors.border,
                    }}
                  >
                    <Text
                      style={{
                        color: colors.foreground,
                        fontSize: typography.bodySize,
                        fontWeight: "600",
                      }}
                    >
                      {tab.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {customTab === "time" ? (
              <View style={{ gap: 12 }}>
                <View style={{ flexDirection: "row", gap: 6 }}>
                  {(["duration", "date"] as const).map((tab) => {
                    const active = customTimeMode === tab;
                    return (
                      <Pressable
                        key={tab}
                        accessibilityRole="button"
                        onPress={() => {
                          setCustomTimeMode(tab);
                          setError(null);
                        }}
                        style={{
                          flex: 1,
                          alignItems: "center",
                          paddingVertical: 6,
                          borderRadius: 6,
                          backgroundColor: active ? colors.surface2 : "transparent",
                          borderWidth: 1,
                          borderColor: active ? colors.border : "transparent",
                        }}
                      >
                        <Text
                          style={{
                            color: active ? colors.foreground : colors.foregroundMuted,
                            fontSize: typography.bodySize,
                          }}
                        >
                          {tab === "duration" ? "In duration" : "Date & time"}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                {customTimeMode === "duration" ? (
                  <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
                    <TextInput
                      value={durationAmount}
                      onChangeText={setDurationAmount}
                      keyboardType="numeric"
                      style={{
                        width: 72,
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
                    {(["minutes", "hours", "days"] as const).map((unit) => {
                      const selected = durationUnit === unit;
                      return (
                        <Pressable
                          key={unit}
                          accessibilityRole="button"
                          onPress={() => setDurationUnit(unit)}
                          style={{
                            paddingHorizontal: 10,
                            paddingVertical: 8,
                            borderRadius: 6,
                            backgroundColor: selected ? colors.accent : colors.surface1,
                            borderWidth: 1,
                            borderColor: selected ? colors.accent : colors.border,
                          }}
                        >
                          <Text
                            style={{
                              color: selected ? colors.accentForeground : colors.foreground,
                              fontSize: typography.bodySize,
                            }}
                          >
                            {unit}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : (
                  <View style={{ flexDirection: "row", gap: 8 }}>
                    <TextInput
                      value={dateStr}
                      onChangeText={setDateStr}
                      placeholder="YYYY-MM-DD"
                      placeholderTextColor={colors.foregroundMuted}
                      style={{
                        flex: 1,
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
                    <TextInput
                      value={timeStr}
                      onChangeText={setTimeStr}
                      placeholder="HH:MM"
                      placeholderTextColor={colors.foregroundMuted}
                      style={{
                        width: 90,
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
                  </View>
                )}

                {error ? (
                  <Text style={{ color: colors.statusDanger, fontSize: typography.bodySize }}>
                    {error}
                  </Text>
                ) : null}

                <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={close}
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 8,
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
                    onPress={handleConfirmCustomTime}
                    style={{
                      paddingHorizontal: 14,
                      paddingVertical: 8,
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
                      Snooze
                    </Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <View style={{ gap: 12 }}>
                <View style={{ gap: 6 }}>
                  <Text
                    style={{
                      color: colors.foregroundMuted,
                      fontSize: typography.captionSize,
                      fontWeight: "600",
                    }}
                  >
                    GITHUB PR OR ISSUE URLS (WAKE ON ANY)
                  </Text>

                  {watchedTargets.length > 0 ? (
                    <View style={{ gap: 4 }}>
                      {watchedTargets.map((target) => {
                        const key = gitHubTargetIdentity(target);
                        return (
                          <View
                            key={key}
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              gap: 8,
                              paddingHorizontal: 10,
                              paddingVertical: 6,
                              borderRadius: 6,
                              backgroundColor: colors.surface1,
                              borderWidth: 1,
                              borderColor: colors.border,
                            }}
                          >
                            <Icon
                              name={target.kind === "pr" ? "GitPullRequest" : "CircleDot"}
                              size={12}
                              color={colors.statusSuccess}
                            />
                            <Text
                              numberOfLines={1}
                              style={{
                                flex: 1,
                                color: colors.foreground,
                                fontSize: typography.bodySize,
                              }}
                            >
                              {target.owner}/{target.repo}#{target.number}
                            </Text>
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={`Remove ${target.owner}/${target.repo}#${target.number}`}
                              onPress={() => handleRemoveTarget(target)}
                              hitSlop={4}
                              style={{ padding: 2 }}
                            >
                              <Icon name="X" size={12} color={colors.foregroundMuted} />
                            </Pressable>
                          </View>
                        );
                      })}
                    </View>
                  ) : null}

                  <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
                    <TextInput
                      value={urlInput}
                      onChangeText={(text) => {
                        setUrlInput(text);
                        setError(null);
                      }}
                      onSubmitEditing={handleAddUrls}
                      returnKeyType="done"
                      placeholder={
                        watchedTargets.length > 0
                          ? "Add another PR or issue URL..."
                          : "https://github.com/owner/repo/pull/123"
                      }
                      placeholderTextColor={colors.foregroundMuted}
                      autoCapitalize="none"
                      autoCorrect={false}
                      style={{
                        flex: 1,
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
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Add GitHub URL"
                      disabled={urlInput.trim().length === 0}
                      onPress={handleAddUrls}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 8,
                        borderRadius: 6,
                        backgroundColor: colors.surface2,
                        borderWidth: 1,
                        borderColor: colors.border,
                        opacity: urlInput.trim().length === 0 ? 0.5 : 1,
                      }}
                    >
                      <Text
                        style={{
                          color: colors.foreground,
                          fontSize: typography.bodySize,
                          fontWeight: "600",
                        }}
                      >
                        Add
                      </Text>
                    </Pressable>
                  </View>
                  <Text style={{ color: colors.foregroundMuted, fontSize: typography.captionSize }}>
                    Paste one or more PR/issue URLs (space, comma, or newline separated).
                  </Text>
                </View>

                <View style={{ gap: 6 }}>
                  <Text
                    style={{
                      color: colors.foregroundMuted,
                      fontSize: typography.captionSize,
                      fontWeight: "600",
                    }}
                  >
                    WAKE ON
                  </Text>
                  <TriggerToggleRow
                    label="New comments & review comments (from others)"
                    checked={triggers.comments}
                    theme={theme}
                    onToggle={() => setTriggers((t) => ({ ...t, comments: !t.comments }))}
                  />
                  <TriggerToggleRow
                    label="New PR reviews (approved / changes requested)"
                    checked={triggers.reviews}
                    theme={theme}
                    onToggle={() => setTriggers((t) => ({ ...t, reviews: !t.reviews }))}
                  />
                  <TriggerToggleRow
                    label="New commits pushed to branch (by others)"
                    checked={triggers.commits}
                    theme={theme}
                    onToggle={() => setTriggers((t) => ({ ...t, commits: !t.commits }))}
                  />
                  <TriggerToggleRow
                    label="CI / check status changes (fail or all pass)"
                    checked={triggers.checks}
                    theme={theme}
                    onToggle={() => setTriggers((t) => ({ ...t, checks: !t.checks }))}
                  />
                  <TriggerToggleRow
                    label="PR merged or closed"
                    checked={triggers.prState}
                    theme={theme}
                    onToggle={() => setTriggers((t) => ({ ...t, prState: !t.prState }))}
                  />
                </View>

                <View style={{ gap: 6 }}>
                  <Text
                    style={{
                      color: colors.foregroundMuted,
                      fontSize: typography.captionSize,
                      fontWeight: "600",
                    }}
                  >
                    PR BABYSIT
                  </Text>
                  <TriggerToggleRow
                    label="Feed reviews & merge conflicts into thread while snoozed"
                    checked={babysitDraft}
                    theme={theme}
                    onToggle={() => setBabysitDraft((v) => !v)}
                  />
                </View>

                <View style={{ gap: 6 }}>
                  <Text
                    style={{
                      color: colors.foregroundMuted,
                      fontSize: typography.captionSize,
                      fontWeight: "600",
                    }}
                  >
                    FALLBACK TIMER (OPTIONAL)
                  </Text>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    {fallbackPresets.map((preset) => {
                      const selected = fallbackId === preset.id;
                      return (
                        <Pressable
                          key={preset.id}
                          accessibilityRole="button"
                          onPress={() => setFallbackId(preset.id)}
                          style={{
                            paddingHorizontal: 10,
                            paddingVertical: 6,
                            borderRadius: 6,
                            backgroundColor: selected ? colors.accent : colors.surface1,
                            borderWidth: 1,
                            borderColor: selected ? colors.accent : colors.border,
                          }}
                        >
                          <Text
                            style={{
                              color: selected ? colors.accentForeground : colors.foreground,
                              fontSize: typography.bodySize,
                            }}
                          >
                            {preset.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>

                {error ? (
                  <Text style={{ color: colors.statusDanger, fontSize: typography.bodySize }}>
                    {error}
                  </Text>
                ) : null}

                <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={close}
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 8,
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
                    onPress={handleConfirmGitHubCustom}
                    style={{
                      paddingHorizontal: 14,
                      paddingVertical: 8,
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
                      Snooze until activity
                    </Text>
                  </Pressable>
                </View>
              </View>
            )}
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

function SnoozeMenuItem({
  label,
  disabled,
  theme,
  onPress,
}: {
  readonly label: string;
  readonly disabled?: boolean;
  readonly theme: PluginTheme;
  readonly onPress: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const hoverProps = useMemo(() => webHoverProps(setHovered), []);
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

function TriggerToggleRow({
  label,
  checked,
  theme,
  onToggle,
}: {
  readonly label: string;
  readonly checked: boolean;
  readonly theme: PluginTheme;
  readonly onToggle: () => void;
}) {
  const { colors } = theme;
  const typography = resolveSidebarTypography(theme.fontSize);
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked }}
      onPress={onToggle}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingVertical: 4,
      }}
    >
      <View
        style={{
          width: 16,
          height: 16,
          borderRadius: 4,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: checked ? colors.accent : "transparent",
          borderWidth: 1,
          borderColor: checked ? colors.accent : colors.border,
        }}
      >
        {checked ? <Icon name="Check" size={11} color={colors.accentForeground} /> : null}
      </View>
      <Text style={{ color: colors.foreground, fontSize: typography.bodySize, flex: 1 }}>
        {label}
      </Text>
    </Pressable>
  );
}
