import { buildWeeklyPace, isWeeklyBudget } from "./weekly-pace.js";
import { claudeWeeklyCapacity, isFableWeek, normalizeCliproxyWindow, verifiedAccountPlan, type PoolAccount } from "./pool.js";
import type { FableWeekly, PoolRecoveryStep, QuotaAccount } from "./contract.js";

type RecoveryGain = { label: string; resetsAt: number; weightedGain: number };

export interface PoolRecovery {
  usedPercent: number;
  remainingPercent: number;
  steps: PoolRecoveryStep[];
  unknownPercent: number;
  overduePercent: number;
}

/**
 * 当前测量在各账号下一次重置时归零的投影，不预测后续消耗或下一轮重置。
 * 与池均值保持同一窗口身份、首条去重、健康账号及权重分母；不修改池或 RPC。
 */
export function buildPoolRecovery(
  accounts: readonly PoolAccount[], windowId: string, now: number, fallbackUpdatedAt: string | null = null,
): PoolRecovery | null {
  const entries = accounts.flatMap(account => {
    if (account.usage.status !== "ok" || (account.poolWindowIds && !account.poolWindowIds.includes(windowId))) return [];
    const window = account.usage.windows.find(window => (window.id ?? normalizeCliproxyWindow(window.label).id) === windowId);
    if (!window) return [];
    return [{ account, window, weight: Number.isFinite(account.weight) && account.weight > 0 ? account.weight : 1 }];
  });
  if (entries.length === 0) return null;
  const totalWeight = entries.reduce((sum, entry) => sum + entry.weight, 0);
  const usedPercent = entries.reduce((sum, entry) => sum + entry.weight * entry.window.usedPercent, 0) / totalWeight;
  const remainingPercent = Math.max(0, Math.min(100, 100 - usedPercent));
  const gains = entries.map(({ account, window, weight }) => {
    const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
    const uncertain = reset > now && isWeeklyBudget(window.label) && buildWeeklyPace([account], windowId, now, fallbackUpdatedAt).level === "unknown";
    return { label: account.label, resetsAt: uncertain ? NaN : reset, weightedGain: weight * window.usedPercent };
  });
  return { usedPercent, remainingPercent, ...recoverySchedule(gains, totalWeight, remainingPercent, now) };
}

function recoverySchedule(gains: RecoveryGain[], totalWeight: number, remainingPercent: number, now: number) {
  let unknownPercent = 0;
  let overduePercent = 0;
  const groups = new Map<number, PoolRecoveryStep>();
  for (const { label, resetsAt, weightedGain } of gains) {
    const gainPercent = Math.min(100, weightedGain / totalWeight);
    if (gainPercent <= 0) continue;
    if (!Number.isFinite(resetsAt)) {
      unknownPercent += gainPercent;
    } else if (resetsAt <= now) {
      overduePercent += gainPercent;
    } else {
      let group = groups.get(resetsAt);
      if (!group) {
        group = { resetsAt: new Date(resetsAt).toISOString(), gainPercent: 0, contributions: [], remainingPercent: null };
        groups.set(resetsAt, group);
      }
      group.gainPercent = Math.min(100, group.gainPercent + gainPercent);
      group.contributions.push({ label, gainPercent });
    }
  }
  let projected = remainingPercent;
  const steps = [...groups].sort(([a], [b]) => a - b).map(([, group]) => {
    projected = Math.min(100, projected + group.gainPercent);
    if (!unknownPercent && !overduePercent) group.remainingPercent = projected;
    return group;
  });
  return { steps, unknownPercent, overduePercent };
}

export function estimateFableWeek(accounts: readonly QuotaAccount[], fallbackUpdatedAt: string | null, now: number): FableWeekly | undefined {
  const gains: RecoveryGain[] = [];
  const resetTime = (timestamp: string | null) => {
    const time = timestamp ? Date.parse(timestamp) : Infinity;
    return time > now + 7 * 86_400_000 ? Infinity : time;
  };
  let totalAccounts = 0;
  let reportingAccounts = 0;
  let accountsWithRemaining = 0;
  let capacity = 0;
  let remaining = 0;
  let validUntil = Infinity;
  for (const account of accounts) {
    const plan = verifiedAccountPlan(account)?.toLowerCase();
    if (plan && (/^(?:pro|free)\b/u.test(plan) || /\bstandard\b/u.test(plan))) continue;
    totalAccounts++;
    const { usage } = account;
    if (usage.status !== "ok" || usage.planLabel?.endsWith(" (cached)")) continue;
    const weekly = usage.windows.find(window => normalizeCliproxyWindow(window.label).id === "7d");
    const fable = usage.windows.find(window => isFableWeek(window.label));
    if (!weekly || !fable) continue;
    const timestamp = account.updatedAt === undefined ? fallbackUpdatedAt : account.updatedAt;
    if (!timestamp) continue;
    const observed = Date.parse(timestamp);
    const weeklyAt = resetTime(weekly.resetsAt);
    const fableAt = resetTime(fable.resetsAt);
    const expires = Math.min(observed + 3_600_000, weeklyAt, fableAt);
    if (!Number.isFinite(expires) || expires <= now || observed > now + 300_000) continue;
    const weight = account.weight * (claudeWeeklyCapacity(account)?.weight ?? 1);
    const shared = 2 * (100 - weekly.usedPercent);
    const dedicated = 100 - fable.usedPercent;
    const available = Math.min(shared, dedicated);
    const earlier = Math.min(weeklyAt, fableAt);
    const later = Math.max(weeklyAt, fableAt);
    const simultaneous = earlier === later || later - earlier < 1000;
    const afterFirst = simultaneous ? available : Math.min(100, earlier === weeklyAt ? dedicated : shared);
    if (afterFirst > available) gains.push({ label: account.label, resetsAt: earlier, weightedGain: weight * (afterFirst - available) });
    if (afterFirst < 100) gains.push({ label: account.label, resetsAt: later, weightedGain: weight * (100 - afterFirst) });
    capacity += weight;
    remaining += weight * available;
    reportingAccounts++;
    if (available > 0) accountsWithRemaining++;
    validUntil = Math.min(validUntil, expires);
  }
  if (!reportingAccounts) return undefined;
  const remainingPercent = Math.min(100, remaining / capacity);
  const { steps, unknownPercent } = recoverySchedule(gains, capacity, remainingPercent, now);
  return { remainingPercent, accountsWithRemaining,
    ...(reportingAccounts === totalAccounts && steps.length ? { recovery: { steps, unknownPercent } } : {}),
    reportingAccounts, totalAccounts, validUntil: new Date(validUntil).toISOString() };
}
