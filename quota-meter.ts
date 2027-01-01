import type { PoolRecoveryStep } from "./contract.js";
import { normalizeCliproxyWindow, type PoolAccount } from "./pool.js";
import { formatQuotaPercent, quotaPercentLabels, quotaTone } from "./quota-presentation.js";
import type { WeeklyPace } from "./weekly-pace.js";

export type DisplayMode = "remaining" | "used";

export interface PoolMeterAccount {
  key: string;
  label: string;
  weight: number;
  usedPercent: number;
  resetsAt: string | null;
  stale: boolean;
}

export interface MeterSegment {
  key: string;
  label: string;
  percent: number;
  strength: number;
  stale: boolean;
  title: string;
}

export interface NextRecovery {
  resetsAt: string;
  timeText: string;
  gainPercent: number;
  gainFormatted: string;
  accountKeys: readonly string[];
  detail: string;
}

type Observation = {
  usedPercent: number;
  partial?: boolean;
  pace?: WeeklyPace | null;
  accounts?: readonly PoolMeterAccount[];
  recoverySteps?: readonly PoolRecoveryStep[];
};

const clampPercent = (value: number) => Math.max(0, Math.min(100, value));

/** Shared symmetric projection: used and remaining follow one geometry and segment model. */
export function metricOf(usedPercent: number, mode: DisplayMode): number {
  const used = clampPercent(usedPercent);
  return mode === "used" ? used : 100 - used;
}

export function quotaValue(observation: Pick<Observation, "usedPercent" | "partial" | "pace">, mode: DisplayMode, precision: 0 | 1) {
  const used = clampPercent(observation.usedPercent);
  const remaining = 100 - used;
  const percent = metricOf(used, mode);
  const formatted = quotaPercentLabels(used, precision)[mode];
  return {
    percent, formatted, remaining,
    modeLabel: mode === "used" ? "已用" : "剩余",
    tone: quotaTone(observation.partial ? null : used, observation.pace),
  };
}

export function compactReset(value: string | null, now: number): string {
  const resetAt = value ? Date.parse(value) : NaN;
  if (!Number.isFinite(resetAt)) return "重置时间未知";
  const remainingMs = resetAt - now;
  if (remainingMs <= 0) return "已到重置时间，待刷新";
  const minutes = Math.ceil(remainingMs / 60_000);
  if (remainingMs < 60_000) return "不到 1 分钟重置";
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const duration = days > 0 ? `${days} 天 ${hours % 24} 小时`
    : hours > 0 ? `${hours} 小时 ${minutes % 60} 分钟` : `${minutes} 分钟`;
  return `还剩 ${duration}重置`;
}

function recoveryTimeText(resetsAt: string, now: number): string {
  return compactReset(resetsAt, now)
    .replace(/^还剩 /u, "")
    .replace(/ 0 小时重置$/u, "重置")
    .replace(/ 0 分钟重置$/u, "重置")
    .replace(/重置$/u, "后")
    .replaceAll(" ", "");
}

function segmentStrength(index: number, count: number): number {
  return count <= 1 ? 100 : Math.round(100 - (55 * index) / (count - 1));
}

/** Order reporting accounts by soonest upcoming reset first, then overdue, then unknown. */
export function buildPoolMeterAccounts(accounts: readonly PoolAccount[], windowId: string, now: number): PoolMeterAccount[] {
  const rows = accounts.flatMap(account => {
    if (account.usage.status !== "ok" || (account.poolWindowIds && !account.poolWindowIds.includes(windowId))) return [];
    const window = account.usage.windows.find(candidate => (candidate.id ?? normalizeCliproxyWindow(candidate.label).id) === windowId);
    if (!window) return [];
    const weight = Number.isFinite(account.weight) && account.weight > 0 ? account.weight : 1;
    const parsed = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    const rank = !Number.isFinite(parsed) ? 2 : parsed > now ? 0 : 1;
    return [{
      rank,
      time: Number.isFinite(parsed) ? parsed : Infinity,
      item: {
        key: account.key,
        label: account.label,
        weight,
        usedPercent: clampPercent(window.usedPercent),
        resetsAt: window.resetsAt,
        stale: Boolean(account.staleError),
      },
    }];
  });
  return rows.sort((a, b) => a.rank - b.rank || (a.time === b.time ? 0 : a.time - b.time)).map(row => row.item);
}

/** Select the earliest upcoming reset batch (ignoring overdue cached resets) and its net recovery gain. */
export function buildNextRecovery(accounts: readonly PoolMeterAccount[], now: number): NextRecovery | null {
  const totalWeight = accounts.reduce((sum, account) => sum + account.weight, 0);
  if (!totalWeight) return null;
  const upcoming = accounts.flatMap(account => {
    const time = account.resetsAt ? Date.parse(account.resetsAt) : NaN;
    return Number.isFinite(time) && time > now ? [{ account, time }] : [];
  });
  if (!upcoming.length) return null;
  const earliest = Math.min(...upcoming.map(entry => entry.time));
  const batch = upcoming.filter(entry => Math.abs(entry.time - earliest) < 1000).map(entry => entry.account);
  const resetsAt = new Date(earliest).toISOString();
  const gainPercent = batch.reduce((sum, account) => sum + (account.weight / totalWeight) * account.usedPercent, 0);
  const contributions = batch.map(account => {
    const shareGain = (account.weight / totalWeight) * account.usedPercent;
    return `${account.label}${account.stale ? "（上次）" : ""} +${formatQuotaPercent(shareGain, 1)}%`;
  }).join("、");
  return {
    resetsAt,
    timeText: recoveryTimeText(resetsAt, now),
    gainPercent,
    gainFormatted: formatQuotaPercent(gainPercent, 1),
    accountKeys: batch.map(account => account.key),
    detail: `${new Date(earliest).toLocaleString()} · ${contributions}`,
  };
}

function nextRecoveryFromSteps(steps: readonly PoolRecoveryStep[], now: number): NextRecovery | null {
  const first = steps.find(step => {
    const time = Date.parse(step.resetsAt);
    return Number.isFinite(time) && time > now;
  });
  if (!first) return null;
  const contributions = first.contributions.map(item => `${item.label} +${formatQuotaPercent(item.gainPercent, 1)}%`).join("、");
  return {
    resetsAt: first.resetsAt,
    timeText: recoveryTimeText(first.resetsAt, now),
    gainPercent: first.gainPercent,
    gainFormatted: formatQuotaPercent(first.gainPercent, 1),
    accountKeys: [],
    detail: `${new Date(first.resetsAt).toLocaleString()} · ${contributions}`,
  };
}

export function quotaMeter(observation: Observation, { mode, precision, now, showRecovery = true }: {
  mode: DisplayMode; precision: 0 | 1; now: number; showRecovery?: boolean;
}) {
  const value = quotaValue(observation, mode, precision);
  const accounts = observation.accounts ?? [];
  const totalWeight = accounts.reduce((sum, account) => sum + account.weight, 0);

  let segments: MeterSegment[] | null = null;
  if (accounts.length > 1 && totalWeight > 0) {
    const raw = accounts.flatMap(account => {
      const accountMetric = metricOf(account.usedPercent, mode);
      const contribution = (account.weight / totalWeight) * accountMetric;
      if (contribution <= 0) return [];
      return [{
        key: account.key,
        label: account.label,
        percent: contribution,
        stale: account.stale,
        title: `${account.label}${account.stale ? "（沿用上次额度）" : ""} · ${value.modeLabel} ${formatQuotaPercent(accountMetric, 0)}%（占池 ${formatQuotaPercent(contribution, 1)}%）· ${compactReset(account.resetsAt, now)}`,
      }];
    });
    if (raw.length > 0) {
      segments = raw.map((item, index) => ({ ...item, strength: segmentStrength(index, raw.length) }));
    }
  }

  const nextRecovery = !showRecovery || observation.partial ? null
    : accounts.length > 0 ? buildNextRecovery(accounts, now)
    : observation.recoverySteps?.length ? nextRecoveryFromSteps(observation.recoverySteps, now)
    : null;

  return { ...value, segments, nextRecovery };
}
