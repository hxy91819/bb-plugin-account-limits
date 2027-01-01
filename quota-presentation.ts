import { groupNativeCodexProfiles, isNativeCodexProfile } from "./codex-profile-pool.js";
import type { AccountLimitsPanelSnapshot, AccountLimitsReadInput, QuotaAccount } from "./contract.js";
import { aggregateCliproxyPool, groupAccountPools, groupProviderAccountTypes, normalizeCliproxyWindow, verifiedAccountPlan, type PoolWindow } from "./pool.js";
import { buildWeeklyPace, isWeeklyBudget, type WeeklyPace } from "./weekly-pace.js";

/** Pool precedence affects presentation and reminders only; raw observations stay intact. */

function preferCodexPool(snapshot: AccountLimitsPanelSnapshot): AccountLimitsPanelSnapshot {
  const identities = new Set(snapshot.machines.flatMap(machine => machine.source === "account-pool"
    && machine.status === "connected" && !machine.error ? machine.providers.flatMap(provider =>
      provider.id === "account-pool:codex" && provider.usage.status === "ok" ? provider.accounts.flatMap(account =>
        account.accountKey && account.usage.status === "ok" && account.usage.windows.length ? [account.accountKey] : []) : []) : []));
  if (!identities.size) return snapshot;
  return { machines: snapshot.machines.flatMap(machine => {
    if (machine.source !== "bb-providers") return [machine];
    const providers = machine.providers.filter(provider => !isNativeCodexProfile(provider.id)
      || !provider.accounts.length || provider.accounts.some(account => !account.accountKey || !identities.has(account.accountKey)));
    return providers.length ? [{ ...machine, providers }] : [];
  }) };
}


/** Prefer BB's built-in Antigravity usage over a duplicate custom AGY entry on the same machine. */
function preferNativeAntigravity(snapshot: AccountLimitsPanelSnapshot): AccountLimitsPanelSnapshot {
  const hasDuplicate = (machine: AccountLimitsPanelSnapshot["machines"][number]) =>
    machine.source === "bb-providers"
    && machine.providers.some(provider => provider.id === "acp-agy")
    && machine.providers.some(provider => provider.id === "acp-antigravity"
      && ((provider.usage.status === "ok" && provider.usage.windows.length > 0)
        || provider.accounts.some(account => account.usage.status === "ok" && account.usage.windows.length > 0)));
  if (!snapshot.machines.some(hasDuplicate)) return snapshot;
  return { machines: snapshot.machines.map(machine => hasDuplicate(machine)
    ? { ...machine, providers: machine.providers.filter(provider => provider.id !== "acp-agy") }
    : machine) };
}

export function quotaProviderRefreshInput(providerId: string, source: NonNullable<AccountLimitsReadInput["source"]>, machineId: string): AccountLimitsReadInput {
  return { source, providerIds: [providerId], force: true,
    ...(source === "bb-providers" ? { hostId: machineId.startsWith("bb:") ? machineId.slice(3) : machineId } : {}) };
}

/** Transient query errors with cached lastKnown stay in the pool, flagged via staleError. */
export function retainLastKnownErrors(snapshot: AccountLimitsPanelSnapshot): AccountLimitsPanelSnapshot {
  let changed = false;
  const machines = snapshot.machines.map(machine => {
    if (machine.status !== "connected") return machine;
    let machineChanged = false;
    const providers = machine.providers.map(provider => {
      if (!provider.accounts.length) return provider;
      let providerChanged = false;
      const accounts = provider.accounts.map(account => {
        if (account.usage.status !== "error" || !account.lastKnown) return account;
        providerChanged = true;
        return {
          ...account,
          usage: account.lastKnown.usage,
          updatedAt: account.lastKnown.updatedAt,
          staleError: account.usage.message,
        };
      });
      if (!providerChanged) return provider;
      machineChanged = true;
      return { ...provider, accounts };
    });
    if (!machineChanged) return machine;
    changed = true;
    return { ...machine, providers };
  });
  return changed ? { machines } : snapshot;
}

/** Filtering is presentation-only: failed records remain in the underlying snapshot. */
export function visibleQuota(snapshot: AccountLimitsPanelSnapshot | null, hideFailures: boolean, hideFreeAccounts = false): AccountLimitsPanelSnapshot | null {
  if (!snapshot) return snapshot;
  const preferred = retainLastKnownErrors(groupNativeCodexProfiles(preferNativeAntigravity(preferCodexPool(filterAccounts(snapshot, hideFreeAccounts)))));
  if (!hideFailures) return preferred;
  return { machines: preferred.machines.flatMap(machine => {
    if (machine.status !== "connected") return [];
    const providers = machine.providers.flatMap(provider => {
      if (!provider.accounts.length) return provider.usage.status === "ok" ? [provider] : [];
      return provider.accounts.some(account => account.usage.status === "ok" || account.lastKnown) ? [provider] : [];
    });
    return providers.length || machine.providers.length === 0 ? [{ ...machine, providers }] : [];
  }) };
}

export function orderAccountsByReset(accounts: readonly QuotaAccount[], now: number): QuotaAccount[] {
  return accounts.map(account => {
    const windows = account.usage.status === "ok" ? account.usage.windows : [];
    const weekly = windows.filter(window => isWeeklyBudget(window.label));
    const other = windows.filter(window => quotaWindowPeriod(window.label)?.period !== "5h");
    const primary = weekly.length ? weekly : other.length ? other : windows;
    const resets = primary.flatMap(window => {
      const time = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
      return Number.isFinite(time) ? [time] : [];
    });
    const upcoming = resets.filter(time => time > now);
    const time = Math.min(...(upcoming.length ? upcoming : resets));
    return { account, time, rank: upcoming.length ? 0 : resets.length ? 1 : 2 };
  }).sort((a, b) => a.rank - b.rank || (a.time === b.time ? 0 : a.time - b.time)).map(entry => entry.account);
}

export type QuotaRead = (input: AccountLimitsReadInput) => Promise<AccountLimitsPanelSnapshot>;
export interface QuotaUiState {
  snapshot: AccountLimitsPanelSnapshot | null;
  error: string | null;
  loading: boolean;
}

/** One request and snapshot shared by the footer, full page and background monitor. */
export function createQuotaUiStore() {
  let state: QuotaUiState = { snapshot: null, error: null, loading: false };
  let pending: Promise<void> | null = null;
  let generation = 0;
  const listeners = new Set<() => void>();
  const publish = (next: QuotaUiState) => { state = next; for (const listener of listeners) listener(); };
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) { generation++; pending = null; state = { snapshot: null, error: null, loading: false }; }
      };
    },
    refresh(read: QuotaRead, input: AccountLimitsReadInput = {}) {
      if (pending) return pending;
      const current = generation;
      publish({ ...state, error: null, loading: true });
      pending = Promise.resolve().then(async () => {
        try {
          const result = await read(input);
          if (current !== generation) return;
          let snapshot = result;
          if (input.source && state.snapshot) {
            const replacements = new Map(result.machines.map(machine => [machine.id, machine]));
            const machines = state.snapshot.machines.flatMap(machine => {
              if ((machine.source ?? "cliproxy") !== input.source) return [machine];
              const replacement = replacements.get(machine.id);
              if (replacement) {
                replacements.delete(machine.id);
                return [replacement];
              }
              return input.hostId && machine.id.startsWith("bb:") && machine.id !== `bb:${input.hostId}` ? [machine] : [];
            });
            snapshot = { machines: [...machines, ...replacements.values()] };
          }
          pending = null;
          publish({ snapshot, error: null, loading: false });
        } catch (reason) {
          if (current === generation) {
            pending = null;
            publish({ ...state, error: reason instanceof Error ? reason.message : "读取账户额度失败。请稍后重试。", loading: false });
          }
        } finally {
          if (current === generation && pending !== null) {
            pending = null;
            publish({ ...state, loading: false });
          }
        }
      });
      return pending;
    },
  };
}
export type QuotaUiStore = ReturnType<typeof createQuotaUiStore>;

/** Account records and legacy flattened observations share the same pool inputs. */
export function providerAccounts(provider: AccountLimitsPanelSnapshot["machines"][number]["providers"][number]): readonly QuotaAccount[] {
  if (provider.accounts.length) return provider.accounts;
  const legacy = new Map<string, QuotaAccount>();
  if (provider.usage.status === "ok") {
    for (const window of provider.usage.windows) {
      const key = window.accountLabel ?? "provider";
      let account = legacy.get(key);
      if (!account) {
        account = { key, label: key, weight: 1, usage: { status: "ok", planLabel: provider.usage.planLabel, windows: [] } };
        legacy.set(key, account);
      }
      const prefix = window.accountLabel ? `${window.accountLabel} · ` : "";
      if (account.usage.status === "ok") account.usage.windows.push({ ...window,
        label: prefix && window.label.startsWith(prefix) ? window.label.slice(prefix.length) : window.label });
    }
  }
  return [...legacy.values()];
}

export interface QuotaAlert { key: string; level: number; title: string; resetsAt: number | null; }
export function quotaAlerts(snapshot: AccountLimitsPanelSnapshot): QuotaAlert[] {
  const now = Date.now();
  return groupNativeCodexProfiles(preferNativeAntigravity(preferCodexPool(snapshot))).machines.flatMap(machine => machine.status !== "connected" || machine.error ? [] : machine.providers.flatMap(provider => {
    const accounts = providerAccounts(provider);
    // Failed reads lose their tier in the normalized DTO. They may belong to any
    // current cohort, so do not let regrouping manufacture a smaller full pool.
    if (accounts.some(account => account.usage.status !== "ok" || account.staleError)) return [];
    const groups = groupAccountPools(provider.id, accounts);
    const emptyTypes = new Set(groups.filter(group => group.accounts.some(account =>
      account.usage.status === "ok" && account.usage.windows.length === 0)).map(group => group.typeId));
    if (emptyTypes.has("default")) return [];
    return groups.flatMap(group => {
      // An empty observation could have belonged to either Claude availability
      // subgroup; retain the type boundary when suppressing incomplete data.
      if (emptyTypes.has(group.typeId)) return [];
      const pool = aggregateCliproxyPool(group.accounts);
      if (pool.status !== "ok") return [];
      return pool.windows.flatMap(window => {
        // A partial/overdue observation cannot stand in for the complete pool.
        if (window.accounts !== pool.totalAccounts) return [];
        const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
        if (Number.isFinite(reset) && reset <= now) return [];
        const resets = group.accounts.map(account => {
          const raw = account.usage.status === "ok" ? account.usage.windows.find(candidate =>
            (candidate.id ?? normalizeCliproxyWindow(candidate.label).id) === window.id) : undefined;
          return raw?.resetsAt ? Date.parse(raw.resetsAt) : NaN;
        });
        // Only a synchronized whole-pool reset forms a single known cycle.
        // Moving the earliest reset in a staggered pool must not re-notify it.
        const sharedReset = resets.every(Number.isFinite) && new Set(resets).size === 1 ? resets[0]! : null;
        const key = JSON.stringify([machine.source ?? "cliproxy", machine.id, provider.id, "pool", group.id, window.id]);
        const level = window.usedPercent >= 95 ? 2 : window.usedPercent >= 80 ? 1 : 0;
        const label = quotaWindowDisplayLabel(provider.id, window.label)
          ?? (window.label === "scoped" ? "模型周上限" : /^(?:Opus|Fable) 7d$/u.test(window.label) ? window.label.replace("7d", "周上限") : window.label.replace(/\b7d$/u, "周额度"));
        return [{ key, level, resetsAt: sharedReset,
          title: `${provider.displayName} · ${machine.displayName}${group.label ? ` · ${group.label}` : ""} 资源池 · ${label} 已用 ${formatQuotaPercent(window.usedPercent, 1)}%${level === 2 ? "，额度紧张" : "，请留意余量"}（${window.accounts} 个账号汇总）` }];
      });
    });
  }));
}

export interface QuotaAlertStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}
interface AlertHistoryEntry { level: number; resetsAt: number | null; }
const alertHistoryKey = "account-limits.alert-history.v1";

/** Seed the first usable snapshot quietly; notify only subsequent crossings. */
export function createQuotaAlertTracker(storage?: QuotaAlertStorage) {
  let levels = new Map<string, AlertHistoryEntry>();
  let initialized = false;
  return (snapshot: AccountLimitsPanelSnapshot): QuotaAlert[] => {
    // Read again before deciding so another open page's recorded alerts are seen.
    try {
      const raw = storage?.getItem(alertHistoryKey);
      const saved: unknown = raw ? JSON.parse(raw) : null;
      if (Array.isArray(saved) && saved.every(entry => Array.isArray(entry) && entry.length === 2
        && typeof entry[0] === "string" && entry[1] !== null && typeof entry[1] === "object"
        && [0, 1, 2].includes(entry[1].level)
        && (entry[1].resetsAt === null || typeof entry[1].resetsAt === "number" && Number.isFinite(entry[1].resetsAt)))) {
        levels = new Map(saved.map(([key, value]) => [key, { level: value.level, resetsAt: value.resetsAt }]));
      }
    } catch { /* Unavailable or invalid storage keeps this page's in-memory state. */ }
    const observations = quotaAlerts(snapshot);
    const baseline = !initialized;
    if (observations.length) initialized = true;
    const alerts = observations.filter(alert => {
      const previous = levels.get(alert.key);
      const sameCycle = previous && (previous.resetsAt === null || alert.resetsAt === null || previous.resetsAt === alert.resetsAt);
      levels.set(alert.key, { level: alert.level, resetsAt: alert.resetsAt ?? previous?.resetsAt ?? null });
      return previous !== undefined && alert.level > (sameCycle ? previous.level : 0);
    });
    try { storage?.setItem(alertHistoryKey, JSON.stringify([...levels])); }
    catch { /* The tracker still deduplicates while this page stays open. */ }
    return baseline ? [] : alerts;
  };
}

/** Cursor subscription allowance and on-demand budget are separate denominators. */
export function quotaWindowDisplayLabel(providerId: string, label: string): string | undefined {
  if (!providerId.includes("cursor")) return undefined;
  if (/^plan usage$/iu.test(label)) return "套餐额度";
  if (/^on-demand spend$/iu.test(label)) return "按量预算";
  return undefined;
}

/** Avoid displaying a positive near-boundary fraction as exactly empty or full. */
export function quotaPercentLabels(used: number, precision: 0 | 1) {
  if (used > 0 && used < 0.1) return { used: "<0.1", remaining: ">99.9" };
  if (used > 99.9 && used < 100) return { used: ">99.9", remaining: "<0.1" };
  const digits = precision === 1 || used < 1 || used > 99 ? 1 : 0;
  const rounded = Number(used.toFixed(digits));
  return { used: String(rounded), remaining: String(Number((100 - rounded).toFixed(digits))) };
}

export function formatQuotaPercent(value: number, precision: 0 | 1 = 0): string {
  return quotaPercentLabels(value, precision).used;
}

/** Presentation pairing only: preserve the model suffix added by source adapters. */
export function quotaWindowPeriod(label: string): { family: string; period: "5h" | "7d" } | null {
  const separator = label.indexOf(" · ");
  const base = separator < 0 ? label : label.slice(0, separator);
  const model = separator < 0 ? "" : label.slice(separator + 3);
  const match = /^(?:(.+) )?(5h|7d)$/u.exec(base)
    ?? /^(?:(.+) )?(5h|7d)$/u.exec(normalizeCliproxyWindow(base).id);
  return match ? { family: [match[1], model].filter(Boolean).join(" · "), period: match[2] as "5h" | "7d" } : null;
}

export type QuotaTone = "unknown" | "critical" | "warning" | "generous" | "normal";

/** Lead with the usable expiring allowance; retain the long-term budget calculation. */
export function weeklyPaceAdvice(pace: WeeklyPace): Pick<WeeklyPace, "level" | "label" | "reason"> & { prioritize: boolean } {
  if (pace.expiringAccounts.length > 0 && pace.expiringRemainingPercent > 0
    && ["normal", "conserve", "generous"].includes(pace.level)) {
    const budget = pace.remainingPercent === undefined || pace.expectedPercent === undefined ? ""
      : `（周余量 ${formatQuotaPercent(pace.remainingPercent, 1)}%，均匀使用基准约 ${formatQuotaPercent(pace.expectedPercent, 1)}%）`;
    return { level: "generous", label: "快用临期额度", prioritize: true,
      reason: `优先使用 ${pace.expiringAccounts.join("、")}：24 小时内重置，其周余量合计占当前池 ${formatQuotaPercent(pace.expiringRemainingPercent, 1)} 个百分点。整池长期节奏为${pace.label}${budget}。短期窗口和模型自身上限仍单独约束。` };
  }
  return { level: pace.level, label: pace.label, reason: pace.reason, prioritize: false };
}

export function quotaTone(usedPercent: number | null, pace?: WeeklyPace | null): QuotaTone {
  if (usedPercent === null || Number.isNaN(usedPercent)) return "unknown";
  if (usedPercent >= 90) return "critical";
  const level = pace ? weeklyPaceAdvice(pace).level : undefined;
  if (level === "blocked" || level === "conserve") return "warning";
  if (level === "generous") return "generous";
  if (usedPercent >= 80) return "warning";
  return "normal";
}

export function unassignedQuotaFailures(_providerId: string, accounts: readonly QuotaAccount[], queryErrorsOnly = false): number {
  return accounts.filter(account => account.usage.status !== "ok" && (!queryErrorsOnly || account.usage.status === "error") && !verifiedAccountPlan(account)).length;
}
export function incompleteQuotaMessage(reporting: number, total: number, failed: number, unavailable = 0): string {
  const missing = Math.max(0, total - reporting - failed - unavailable);
  return [`覆盖 ${reporting}/${total}`,
    failed > 0 ? `${failed} 查询失败` : "",
    unavailable > 0 ? `${unavailable} 不可用` : "",
    missing > 0 ? `${missing} 未返回` : ""].filter(Boolean).join(" · ");
}
export function partialPoolPace(failedAccounts = 0): WeeklyPace {
  return { level: "unknown", label: "数据不完整", reason: "部分账号未返回该窗口，暂不判断整池使用节奏。" + (failedAccounts > 0 ? "额度查询失败不代表账号不能使用。" : ""),
    expiringAccounts: [], expiringRemainingPercent: 0 };
}
export function poolCoverage(accounts: readonly QuotaAccount[], windowId: string): number {
  const weight = (account: QuotaAccount) => Number.isFinite(account.weight) && account.weight > 0 ? account.weight : 1;
  const total = accounts.reduce((sum, account) => sum + weight(account), 0);
  const known = accounts.reduce((sum, account) => sum + (account.usage.status === "ok" && account.usage.windows.some(window =>
    (window.id ?? normalizeCliproxyWindow(window.label).id) === windowId) ? weight(account) : 0), 0);
  return total ? 100 * known / total : 0;
}
export interface CompactPoolSummary {
  key: string;
  label: string;
  fullLabel: string;
  usedPercent: number | null;
  detail: string;
  pace: WeeklyPace | null;
  /** Only reporting accounts enter the denominator; missing observations are excluded. */
  partial: boolean;
  reportingAccounts: number;
  totalAccounts: number;
  missingWeeklyAccounts: number;
  failedAccounts: number;
  unavailableAccounts: number;
}

/** Service cards always describe a pool, independent of the expanded account view. */
export function compactPoolSummaries(provider: AccountLimitsPanelSnapshot["machines"][number]["providers"][number], now: number, unassignedAccounts = 0, unassignedQueryFailures = 0): CompactPoolSummary[] {
  const accounts = providerAccounts(provider);
  const groups = groupAccountPools(provider.id, accounts);
  const claude = ["claude", "claude-code", "cliproxy-claude", "account-pool:claude-code"].includes(provider.id);
  return groups.flatMap<CompactPoolSummary>(group => {
    const typeAccounts = [...group.accounts];
    if (!typeAccounts.length) return [];
    const failedAccounts = typeAccounts.filter(account => account.usage.status === "error").length + unassignedQueryFailures;
    const unavailableAccounts = typeAccounts.filter(account => account.usage.status !== "ok").length + unassignedAccounts - failedAccounts;
    const missingWeekly = claude ? typeAccounts.filter(account => {
      const usage = account.usage.status === "ok" ? account.usage : account.lastKnown?.usage;
      return usage?.status === "ok" && usage.windows.length > 0
        && !usage.windows.some(window => normalizeCliproxyWindow(window.label).id === "7d");
    }).length : 0;
    const pool = aggregateCliproxyPool(group.accounts);
    if (pool.status !== "ok") return [{ key: group.id + ":unknown", label: "额度", fullLabel: "池额度未知",
      usedPercent: null, partial: true, reportingAccounts: 0, totalAccounts: typeAccounts.length + unassignedAccounts,
      missingWeeklyAccounts: missingWeekly, unavailableAccounts, failedAccounts, detail: incompleteQuotaMessage(0, typeAccounts.length + unassignedAccounts, failedAccounts, unavailableAccounts), pace: partialPoolPace(failedAccounts) }];
    if (!pool.windows.length) {
      if (missingWeekly > 0) return [{ key: `${group.id}:weekly-unknown`, label: "周未报", fullLabel: "总周额度未返回", usedPercent: null,
        detail: `${missingWeekly} 个账号未返回总周额度`, pace: null, partial: false,
        reportingAccounts: 0, totalAccounts: typeAccounts.length + unassignedAccounts, missingWeeklyAccounts: missingWeekly, unavailableAccounts, failedAccounts }];
      return [{ key: group.id + ":unknown", label: "额度", fullLabel: "池额度未知",
        usedPercent: null, partial: true, reportingAccounts: 0, totalAccounts: typeAccounts.length + unassignedAccounts,
        missingWeeklyAccounts: missingWeekly, unavailableAccounts, failedAccounts, detail: incompleteQuotaMessage(0, typeAccounts.length + unassignedAccounts, failedAccounts, unavailableAccounts), pace: partialPoolPace(failedAccounts) }];
    }
    const weekly = pool.windows.filter(window => isWeeklyBudget(window.label));
    if (claude && !weekly.length && missingWeekly > 0) return [{ key: `${group.id}:weekly-unknown`, label: "周未报", fullLabel: "总周额度未返回", usedPercent: null,
      detail: `${missingWeekly} 个账号未返回总周额度`, pace: null, partial: false,
      reportingAccounts: 0, totalAccounts: typeAccounts.length + unassignedAccounts, missingWeeklyAccounts: missingWeekly, unavailableAccounts, failedAccounts }];
    const cursor = pool.windows.filter(window => quotaWindowDisplayLabel(provider.id, window.label) !== undefined);
    const primary = pool.windows.filter(window => quotaWindowPeriod(window.label)?.period !== "5h");
    if (!primary.length) return [{ key: `${group.id}:weekly-unknown`, label: "周未报", fullLabel: "周额度未返回", usedPercent: null,
      detail: `${group.accounts.length} 个账号仅返回 5h 窗口，周额度未知`, pace: null, partial: false,
      reportingAccounts: 0, totalAccounts: typeAccounts.length + unassignedAccounts, missingWeeklyAccounts: missingWeekly, unavailableAccounts, failedAccounts }];
    const tightest = primary.reduce((a, b) => a.usedPercent >= b.usedPercent ? a : b);
    const selected = cursor.length ? cursor : weekly.length ? weekly : [tightest];
    return selected.map((window: PoolWindow) => {
      const cursorLabel = quotaWindowDisplayLabel(provider.id, window.label);
      const label = cursorLabel === "套餐额度" ? "套餐" : cursorLabel === "按量预算" ? "按量"
        : window.label === "7d" ? "周" : window.label.replace(/ 7d$/u, "周");
      const fullLabel = cursorLabel ? `池${cursorLabel}` : isWeeklyBudget(window.label) ? `${label === "周" ? "" : label.replace(/周$/u, " ")}池周额度` : `池 ${window.label}`;
      const pace = isWeeklyBudget(window.label) ? buildWeeklyPace(group.accounts, window.id, now, provider.updatedAt) : null;
      const partial = window.accounts < typeAccounts.length + unassignedAccounts;
      const stale = typeAccounts.some(account => Boolean(account.staleError));
      return { key: `${group.id}:${window.id}`, label, fullLabel, usedPercent: window.usedPercent, partial,
        reportingAccounts: window.accounts,
        totalAccounts: typeAccounts.length + unassignedAccounts,
        missingWeeklyAccounts: isWeeklyBudget(window.label) ? missingWeekly : 0,
        failedAccounts, unavailableAccounts,
        detail: `${window.accounts} 个账号汇总 · 覆盖 ${window.accounts}/${typeAccounts.length + unassignedAccounts}${group.label ? ` · ${group.label}` : ""}${group.note ? ` · ${group.note}` : ""}${missingWeekly && isWeeklyBudget(window.label) ? ` · ${missingWeekly} 个账号未返回总周额度` : ""}${partial ? " · * 仅统计已返回该窗口的账号，不代表全池额度" : stale ? " · * 含查询失败账号，沿用上次额度" : ""}`,
        pace: partial ? partialPoolPace(failedAccounts) : pace };
    });
  });
}


export function isUnidentifiedFailedOnly(group: { accounts: readonly QuotaAccount[] }): boolean {
  return group.accounts.length > 0 && group.accounts.every(account =>
    account.usage.status !== "ok" && !verifiedAccountPlan(account));
}

export function visiblePoolGroups<T extends { accounts: readonly QuotaAccount[] }>(groups: readonly T[]): T[] {
  const primary = groups.filter(group => !isUnidentifiedFailedOnly(group));
  return primary.length ? primary : [...groups];
}

/** One selector and one pool per provider; keep Codex minute-based window labels readable. */
export function isCodexQuotaProvider(id: string): boolean {
  return id === "codex" || id === "codex:profiles" || id.startsWith("codex-") || id === "cliproxy-codex" || id === "account-pool:codex";
}
export function compactServiceTypes(provider: AccountLimitsPanelSnapshot["machines"][number]["providers"][number]) {
  return groupProviderAccountTypes(provider.id, provider.accounts);
}
export function compactServiceSummaries(provider: AccountLimitsPanelSnapshot["machines"][number]["providers"][number], now: number, unassigned = 0, queryFailures = 0): CompactPoolSummary[] {
  const summaries = compactPoolSummaries(provider, now, unassigned, queryFailures);
  if (!isCodexQuotaProvider(provider.id)) return summaries;
  return summaries.map(metric => {
    const minutes = /^(\d+)m$/u.exec(metric.label);
    const days = minutes ? Number(minutes[1]) / 1440 : 0;
    const period = /^(?:30d|30 day limit)$/iu.test(metric.label) ? "30天"
      : days >= 1 && Number.isInteger(days) ? `${days}天`
      : null;
    if (!period) return metric;
    return { ...metric, label: period, fullLabel: `池${period}额度`, detail: `${period} · ${metric.detail}` };
  });
}

export function compactCodexPoolTypes(provider: AccountLimitsPanelSnapshot["machines"][number]["providers"][number]) {
  return groupProviderAccountTypes(provider.id, providerAccounts(provider));
}

/** Presentation preference only; source accounts and public resources stay intact. */
function filterAccounts(snapshot: AccountLimitsPanelSnapshot, hideFreeAccounts: boolean): AccountLimitsPanelSnapshot {
  if (!hideFreeAccounts && !snapshot.machines.some(machine => machine.source === "account-pool")) return snapshot;
  return { machines: snapshot.machines.flatMap(machine => {
    const providers = machine.providers.flatMap(provider => {
      const accounts = providerAccounts(provider);
      const kept = accounts.filter(account => {
        if (provider.id === "account-pool:codex") {
          const usage = account.usage;
          if (usage.status === "expired" || usage.status === "unauthenticated") return false;
          if (account.exclusionReason) return false;
        }
        return !hideFreeAccounts || verifiedAccountPlan(account)?.toLowerCase() !== "free";
      });
      if (kept.length === accounts.length) return [provider];
      if (!kept.length) return [];
      const healthy = kept.filter(account => account.usage.status === "ok");
      const usage: typeof provider.usage = healthy.length ? {
        status: "ok", planLabel: `${healthy.length}/${kept.length} accounts`,
        windows: healthy.flatMap(account => account.usage.status === "ok"
          ? account.usage.windows.map(window => ({ ...window, accountLabel: account.label })) : []),
      } : { status: "error", message: "保留账号的额度尚未获取。" };
      return [{ ...provider, accounts: kept, usage }];
    });
    return providers.length || !machine.providers.length ? [{ ...machine, providers }] : [];
  }) };
}
