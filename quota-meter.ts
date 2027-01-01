import type { PoolRecoveryStep } from "./contract.js";
import type { PoolRecovery } from "./pool-recovery.js";
import { formatQuotaPercent, quotaPercentLabels, quotaTone } from "./quota-presentation.js";
import type { WeeklyPace } from "./weekly-pace.js";

export type DisplayMode = "remaining" | "used";

type Observation = { usedPercent: number; partial?: boolean; pace?: WeeklyPace | null };

export function quotaValue(observation: Observation, mode: DisplayMode, precision: 0 | 1) {
  const used = Math.max(0, Math.min(100, observation.usedPercent));
  const remaining = 100 - used;
  const percent = mode === "used" ? used : remaining;
  const formatted = quotaPercentLabels(used, precision)[mode];
  return {
    percent, formatted, remaining,
    modeLabel: mode === "used" ? "已用" : "剩余",
    tone: quotaTone(observation.partial ? null : used, observation.pace),
  };
}

type Schedule = Pick<PoolRecovery, "steps" | "overduePercent" | "unknownPercent">;
type Segment = {
  key: string;
  percent: number;
  title: string;
  kind: "current" | "future" | "unresolved" | "preview" | "empty";
  strength?: number;
};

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

function recoveryNumber(value: number): string {
  return formatQuotaPercent(value, 1);
}

function recoveryStrength(index: number, count: number): number {
  return 100 - 60 * index / Math.max(1, count - 1);
}

function recoveryDetail(step: PoolRecoveryStep) {
  return step.contributions.map(item => `${item.label} +${recoveryNumber(item.gainPercent)} 个百分点`).join("、");
}

export function quotaMeter(observation: Observation & { coverage?: number | null; recovery?: Schedule | null },
  { mode, precision, now, showForecast }: { mode: DisplayMode; precision: 0 | 1; now: number; showForecast: boolean }) {
  const value = quotaValue(observation, mode, precision);
  const coverage = observation.partial ? observation.coverage ?? null : null;
  const recovery = observation.partial && mode !== "used" ? null : observation.recovery;
  if (!recovery || observation.usedPercent <= 0) {
    return { ...value, coverage, segments: null, forecast: null };
  }

  const { steps, overduePercent, unknownPercent } = recovery;
  const upcoming = steps.filter(step => Date.parse(step.resetsAt) <= now + 86_400_000);
  const grouped = upcoming.length > 1 && !overduePercent && !unknownPercent;
  const forecastCount = showForecast && !observation.partial ? (grouped ? upcoming.length : 1) : 0;
  const used = mode === "used";
  const future = steps.map((step, index): Segment => ({
    key: step.resetsAt, percent: step.gainPercent,
    kind: used ? "future" : index < forecastCount ? "preview" : "empty",
    strength: recoveryStrength(index, steps.length),
    title: `${compactReset(step.resetsAt, now)} · 预计恢复 ${recoveryNumber(step.gainPercent)} 个百分点${step.remainingPercent === null ? "" : ` · 预计剩余 ${recoveryNumber(step.remainingPercent)}%`} · ${recoveryDetail(step)}`,
  }));
  const overdue: Segment = { key: "overdue", percent: overduePercent, kind: used ? "unresolved" : "empty",
    title: `已到重置时间，待刷新 · ${recoveryNumber(overduePercent)} 个百分点` };
  const unknown: Segment = { key: "unknown", percent: unknownPercent, kind: used ? "unresolved" : "empty",
    title: `重置或测量时间待确认 · ${recoveryNumber(unknownPercent)} 个百分点，未计入定时预测` };
  const current: Segment = { key: "remaining", percent: value.remaining, kind: "current", title: `当前剩余 ${value.formatted}%` };
  const forecast = future.slice(0, forecastCount);
  const later = future.slice(forecastCount);
  const before = used ? [unknown, overdue, ...later.reverse()] : [current, overdue];
  const after = used ? [] : [...later, unknown];
  const segments = [...before, ...(used ? forecast.reverse() : forecast), ...after].filter(segment => segment.percent > 0);
  const first = steps[0];
  if (!first || !forecast.length) return { ...value, coverage, segments, forecast: null };

  const gain = forecast.reduce((sum, segment) => sum + segment.percent, 0);
  const start = before.reduce((sum, segment) => sum + segment.percent, 0);
  const time = grouped ? "24h 内" : compactReset(first.resetsAt, now).replace(/^还剩 /u, "").replace(/ 0 分钟重置$/u, "重置").replace(/重置$/u, "后").replaceAll(" ", "");
  const detail = steps.map(step => `${new Date(step.resetsAt).toLocaleString()} · ${recoveryDetail(step)}`).join("\n");
  return { ...value, coverage, segments, forecast: { start, gain, time, detail, resetsAt: first.resetsAt } };
}
