import type { WorkspaceIndicator } from "@getpaseo/plugin";
import { getGitHubSnoozeWatches, type WorkspaceSnooze } from "./metadata";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const EVENING_HOUR = 18;
const MORNING_HOUR = 9;

export type SnoozePresetId = "hour" | "three-hours" | "evening" | "tomorrow" | "next-week";

export interface SnoozePreset {
  readonly id: SnoozePresetId;
  readonly label: string;
  readonly whenLabel: string;
  readonly snoozedUntil: string;
}

export type FallbackTimerPresetId = "none" | "4h" | "tomorrow" | "2d" | "1w";

export interface FallbackTimerPreset {
  readonly id: FallbackTimerPresetId;
  readonly label: string;
  readonly snoozedUntil: string | null;
}

export type CustomSnoozeInput =
  | { readonly mode: "date"; readonly date: string; readonly time: string }
  | {
      readonly mode: "duration";
      readonly amount: string;
      readonly unit: "minutes" | "hours" | "days";
    };

export function formatTimeAmPm(date: Date): string {
  const hours24 = date.getHours();
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const suffix = hours24 >= 12 ? "PM" : "AM";
  const hours12 = hours24 % 12 || 12;
  return `${hours12}:${minutes} ${suffix}`;
}

function atLocalHour(base: Date, hour: number): Date {
  const next = new Date(base.getTime());
  next.setHours(hour, 0, 0, 0);
  return next;
}

function addLocalDays(base: Date, days: number): Date {
  const next = new Date(base.getTime());
  next.setDate(next.getDate() + days);
  return next;
}

function shortWeekday(date: Date): string {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
  return days[date.getDay()] ?? "";
}

export function localSnoozeDate(date: Date): string {
  return `${String(date.getFullYear()).padStart(4, "0")}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function localSnoozeTime(date: Date): string {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function resolveSnoozePresets(now: Date): ReadonlyArray<SnoozePreset> {
  const inOneHour = new Date(now.getTime() + HOUR_MS);
  const inThreeHours = new Date(now.getTime() + 3 * HOUR_MS);
  const presets: SnoozePreset[] = [
    {
      id: "hour",
      label: "In 1 hour",
      whenLabel: formatTimeAmPm(inOneHour),
      snoozedUntil: inOneHour.toISOString(),
    },
    {
      id: "three-hours",
      label: "In 3 hours",
      whenLabel: formatTimeAmPm(inThreeHours),
      snoozedUntil: inThreeHours.toISOString(),
    },
  ];

  const evening = atLocalHour(now, EVENING_HOUR);
  if (evening.getTime() - now.getTime() > HOUR_MS) {
    presets.push({
      id: "evening",
      label: "This evening",
      whenLabel: formatTimeAmPm(evening),
      snoozedUntil: evening.toISOString(),
    });
  }

  const tomorrow = atLocalHour(addLocalDays(now, 1), MORNING_HOUR);
  presets.push({
    id: "tomorrow",
    label: "Tomorrow",
    whenLabel: formatTimeAmPm(tomorrow),
    snoozedUntil: tomorrow.toISOString(),
  });

  const daysUntilMonday = (1 - now.getDay() + 7) % 7 || 7;
  const nextWeek = atLocalHour(addLocalDays(now, daysUntilMonday), MORNING_HOUR);
  if (nextWeek.getTime() !== tomorrow.getTime()) {
    presets.push({
      id: "next-week",
      label: "Next week",
      whenLabel: `${shortWeekday(nextWeek)} ${formatTimeAmPm(nextWeek)}`,
      snoozedUntil: nextWeek.toISOString(),
    });
  }

  return presets;
}

export function resolveFallbackTimerPresets(now: Date): ReadonlyArray<FallbackTimerPreset> {
  const inFourHours = new Date(now.getTime() + 4 * HOUR_MS);
  const tomorrow = atLocalHour(addLocalDays(now, 1), MORNING_HOUR);
  const twoDays = atLocalHour(addLocalDays(now, 2), MORNING_HOUR);
  const oneWeek = atLocalHour(addLocalDays(now, 7), MORNING_HOUR);
  return [
    { id: "none", label: "None", snoozedUntil: null },
    { id: "4h", label: "4 hours", snoozedUntil: inFourHours.toISOString() },
    { id: "tomorrow", label: "Tomorrow 9:00 AM", snoozedUntil: tomorrow.toISOString() },
    { id: "2d", label: "2 days", snoozedUntil: twoDays.toISOString() },
    { id: "1w", label: "1 week", snoozedUntil: oneWeek.toISOString() },
  ];
}

export function resolveCustomSnooze(input: CustomSnoozeInput, now: Date): string | null {
  let wake: Date;
  if (input.mode === "duration") {
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const unitMs = { minutes: MINUTE_MS, hours: HOUR_MS, days: DAY_MS }[input.unit];
    wake = new Date(now.getTime() + amount * unitMs);
  } else {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || !/^\d{2}:\d{2}$/.test(input.time)) return null;
    wake = new Date(`${input.date}T${input.time}:00`);
    if (localSnoozeDate(wake) !== input.date || localSnoozeTime(wake) !== input.time) return null;
  }
  return Number.isFinite(wake.getTime()) && wake.getTime() > now.getTime()
    ? wake.toISOString()
    : null;
}

export function isTimerElapsed(snooze: WorkspaceSnooze, nowMs: number): boolean {
  if (snooze.snoozedUntil == null) return false;
  const wakeMs = Date.parse(snooze.snoozedUntil);
  if (Number.isNaN(wakeMs)) return true;
  return wakeMs <= nowMs;
}

export const BABYSIT_PROMPT_GRACE_MS = 5_000;

export function isSnoozedWorkspaceResumed(
  snooze: WorkspaceSnooze | null,
  lastPromptAt: string | null | undefined,
): boolean {
  if (!snooze || !lastPromptAt) return false;
  const snoozedAtMs = Date.parse(snooze.snoozedAt);
  const lastPromptMs = Date.parse(lastPromptAt);
  if (!Number.isFinite(snoozedAtMs) || !Number.isFinite(lastPromptMs)) return false;
  if (lastPromptMs <= snoozedAtMs) return false;
  if (snooze.lastBabysitPromptAt) {
    const babysitMs = Date.parse(snooze.lastBabysitPromptAt);
    if (Number.isFinite(babysitMs) && lastPromptMs <= babysitMs + BABYSIT_PROMPT_GRACE_MS) {
      return false;
    }
  }
  return true;
}

export function isEffectivelySnoozed(
  snooze: WorkspaceSnooze | null,
  options: {
    nowMs: number;
    indicator?: WorkspaceIndicator;
    lastPromptAt?: string | null;
    wakeOnAgentAttention?: boolean;
  },
): boolean {
  if (!snooze) return false;
  if (isSnoozedWorkspaceResumed(snooze, options.lastPromptAt)) {
    return false;
  }
  if (
    options.wakeOnAgentAttention &&
    (options.indicator === "needs_input" || options.indicator === "failed")
  ) {
    return false;
  }
  if (snooze.mode === "time") {
    return snooze.snoozedUntil != null && !isTimerElapsed(snooze, options.nowMs);
  }
  if (snooze.mode === "github+time") {
    if (snooze.snoozedUntil != null && isTimerElapsed(snooze, options.nowMs)) return false;
    return true;
  }
  return true;
}

/**
 * Compact countdown label for snoozed rows: "12m", "2h", "3d".
 * Rounds up so an active snooze never reads "0m".
 */
export function formatSnoozeCountdown(snoozedUntil: string, nowMs: number): string {
  const wakeMs = Date.parse(snoozedUntil);
  if (Number.isNaN(wakeMs)) return "now";
  const remaining = wakeMs - nowMs;
  if (remaining <= 0) return "now";
  if (remaining < HOUR_MS) return `${Math.max(1, Math.ceil(remaining / MINUTE_MS))}m`;
  if (remaining < DAY_MS) return `${Math.ceil(remaining / HOUR_MS)}h`;
  return `${Math.ceil(remaining / DAY_MS)}d`;
}

export function formatRelativeAge(isoTimestamp: string, nowMs: number): string {
  const ts = Date.parse(isoTimestamp);
  if (Number.isNaN(ts)) return "";
  const elapsed = Math.max(0, nowMs - ts);
  if (elapsed < MINUTE_MS) return "now";
  if (elapsed < HOUR_MS) return `${Math.floor(elapsed / MINUTE_MS)}m`;
  if (elapsed < DAY_MS) return `${Math.floor(elapsed / HOUR_MS)}h`;
  return `${Math.floor(elapsed / DAY_MS)}d`;
}

export function relativeAgeTickIntervalMs(elapsedMs: number): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs < HOUR_MS) return MINUTE_MS;
  if (elapsedMs < DAY_MS) return 5 * MINUTE_MS;
  return 30 * MINUTE_MS;
}

export function snoozeBadgeTickIntervalMs(remainingMs: number): number | null {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null;
  if (remainingMs < HOUR_MS) return 30_000;
  if (remainingMs < DAY_MS) return 5 * MINUTE_MS;
  return 30 * MINUTE_MS;
}

export function formatSnoozeBadge(snooze: WorkspaceSnooze, nowMs: number): string {
  const hasTime = snooze.snoozedUntil != null && !isTimerElapsed(snooze, nowMs);
  const timePart = hasTime && snooze.snoozedUntil ? formatSnoozeCountdown(snooze.snoozedUntil, nowMs) : null;
  if (snooze.mode === "time") {
    return timePart ?? "now";
  }
  const watches = snooze.github ? getGitHubSnoozeWatches(snooze.github) : [];
  const ghPart =
    watches.length > 1
      ? `#${watches[0]!.target.number} +${watches.length - 1}`
      : watches.length === 1
        ? `#${watches[0]!.target.number}`
        : "GH";
  return timePart ? `${ghPart} · ${timePart}` : ghPart;
}

/**
 * Compute the soonest future wake timestamp in milliseconds across a list of snoozes,
 * or null if none have a pending timer. Used for zero-idle event-driven setTimeout scheduling.
 */
export function nextSnoozeWakeMs(
  snoozes: ReadonlyArray<WorkspaceSnooze | null>,
  nowMs: number,
): number | null {
  let soonest: number | null = null;
  for (const snooze of snoozes) {
    if (!snooze?.snoozedUntil) continue;
    const wakeMs = Date.parse(snooze.snoozedUntil);
    if (Number.isNaN(wakeMs) || wakeMs <= nowMs) continue;
    if (soonest === null || wakeMs < soonest) soonest = wakeMs;
  }
  return soonest;
}
