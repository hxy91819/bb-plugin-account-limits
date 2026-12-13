import type { QuotaAccount, FableWeekly } from "./contract.js";

/**
 * 池级聚合：同一供应商的账号合并为一个资源池；官方 Claude 周汇总带显式容量权重策略。
 * server（Provider Usage 来源）和 app（“账户额度”池视图）共用，保持纯函数、不引 Node API。
 */

export type CliproxyWindowKind = "five-hour" | "daily" | "weekly" | "custom";

export interface CliproxyWindowIdentity {
  /** 归一化后的窗口身份（去掉账号/分组前缀后的窗口种类），池聚合按它分组。 */
  id: string;
  kind: CliproxyWindowKind;
  /** 短标签；官方 Usage 卡片标签列很窄，非标准窗口必须自带短名。 */
  label: string;
}

/** 账号窗口里 "<分组>: <窗口>" 的分组名缩写，例如 Antigravity 的 Gemini/Claude+GPT 桶。 */
const shortGroupPrefixes: Record<string, string> = {
  "gemini models": "Gem",
  "claude and gpt models": "C/G",
};

function normalizeBaseWindow(label: string): CliproxyWindowIdentity {
  const text = label.trim().toLowerCase();
  if (text === "5-hour limit" || text === "five-hour limit" || text === "5h" || text === "session") return { id: "5h", kind: "five-hour", label: "5h" };
  if (text === "weekly limit" || text === "7d") return { id: "7d", kind: "weekly", label: "7d" };
  if (text === "daily limit") return { id: "1d", kind: "daily", label: "1d" };
  if (text === "weekly fable limit") return { id: "scoped", kind: "custom", label: "Fable 7d" };
  if (text === "weekly scoped limit") return { id: "scoped", kind: "custom", label: "scoped" };
  if (text === "weekly opus limit") return { id: "opus-7d", kind: "custom", label: "Opus 7d" };
  if (text === "monthly limit") return { id: "30d", kind: "custom", label: "30d" };
  if (text === "current limit") return { id: "current", kind: "custom", label: "cur" };
  if (text === "secondary limit") return { id: "secondary", kind: "custom", label: "sec" };
  if (text === "current period") return { id: "period", kind: "custom", label: "period" };
  const minutes = /^(\d+(?:\.\d+)?)[- ]minute limit$/u.exec(text);
  if (minutes) return { id: `${minutes[1]}m`, kind: "custom", label: `${minutes[1]}m` };
  return { id: `custom:${text}`, kind: "custom", label: label.trim() };
}

/**
 * 归一化窗口身份："<分组>: <窗口>" 拆出分组前缀并缩写；无前缀的标准窗口保留真实 kind
 * （官方卡片会把 Five-hour/Weekly limit 缩写回 5h/7d），其余一律 custom + 短标签。
 */
export function normalizeCliproxyWindow(label: string): CliproxyWindowIdentity {
  const sep = label.indexOf(": ");
  if (sep < 0) return normalizeBaseWindow(label);
  const prefix = label.slice(0, sep).trim();
  const base = normalizeBaseWindow(label.slice(sep + 2));
  const short = shortGroupPrefixes[prefix.toLowerCase()] ?? prefix;
  return { id: `${short} ${base.id}`, kind: "custom", label: `${short} ${base.label}` };
}

/** 保留模型分组顺序；组内按 5h、日、周、其他排列，返回新数组以兼容已有缓存。 */
export function orderQuotaWindows<T extends { label: string }>(windows: readonly T[]): T[] {
  const groups = new Map<string, number>();
  const ranks: Record<string, number> = { "5h": 0, "1d": 1, "7d": 2 };
  return windows.map(window => {
    const separator = window.label.lastIndexOf(": ");
    const shortGroup = /^(.*\S) (5h|7d)$/u.exec(window.label);
    const group = separator >= 0 ? window.label.slice(0, separator) : shortGroup?.[1] ?? "";
    const label = separator >= 0 ? window.label.slice(separator + 2) : shortGroup?.[2] ?? window.label;
    if (!groups.has(group)) groups.set(group, groups.size);
    return { window, group: groups.get(group)!, rank: ranks[normalizeBaseWindow(label).id] ?? 3 };
  }).sort((a, b) => a.group - b.group || a.rank - b.rank).map(entry => entry.window);
}

export interface PoolWindow {
  id: string;
  kind: CliproxyWindowKind;
  label: string;
  /** Σ(weight × usedPercent) / Σ weight，只在报出该窗口的 ok 账号上加权。 */
  usedPercent: number;
  /** 该窗口内所有账号中最早的重置时间；都没有则为 null。 */
  resetsAt: string | null;
  /** 覆盖率分子：报出该窗口的账号数（分母是结果上的 totalAccounts）。 */
  accounts: number;
  /** 该窗口已用 ≥100% 的账号数。 */
  exhausted: number;
}

export type CliproxyPoolUsage =
  | { status: "ok"; okAccounts: number; totalAccounts: number; windows: PoolWindow[] }
  | { status: "error"; message: string };

export interface AccountPoolType {
  id: string;
  label: string | null;
  accounts: readonly QuotaAccount[];
  note?: string;
  estimated?: boolean;
}

/** Identity fallbacks (including email/account names) are not verified subscription metadata. */
export function verifiedAccountPlan(account: QuotaAccount): string | null {
  const usage = account.usage.status === "ok" ? account.usage : account.lastKnown?.usage;
  const raw = usage?.planLabel?.replace(/ \(cached\)$/iu, "").trim().replace(/\s+/gu, " ");
  return raw && raw.toLowerCase() !== account.label.trim().replace(/\s+/gu, " ").toLowerCase()
    && raw !== account.key && !raw.includes("@") ? raw : null;
}

/** Weekly ratios only. Team's reported multiplier is an explicitly estimated ratio. */
function claudeWeeklyCapacity(account: QuotaAccount): { weight: number; estimated: boolean } | null {
  const rawPlan = verifiedAccountPlan(account);
  const plan = rawPlan?.toLowerCase();
  if (!plan) return null;
  const official: Record<string, number> = { pro: 1, "max 5x": 5, ultra: 10, "max 20x": 10 };
  if (Object.hasOwn(official, plan)) return { weight: official[plan]!, estimated: false };
  const team = /^team ([1-9]\d*)x(?: · [\w-]+)?$/u.exec(plan);
  return team && Number.isFinite(Number(team[1])) ? { weight: Number(team[1]), estimated: true } : null;
}

export function isClaudeProvider(id: string): boolean {
  return ["claude", "claude-code", "cliproxy-claude", "account-pool:claude-code"].includes(id);
}

export function isFableWeek(label: string): boolean {
  return /^(?:weekly (?:· )?fable(?: limit)?|fable(?: 7d)?)$/iu.test(label);
}

export function estimateFableWeek(accounts: readonly QuotaAccount[], fallbackUpdatedAt: string | null, now: number): FableWeekly | undefined {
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
    const expires = Math.min(observed + 3_600_000, weekly.resetsAt ? Date.parse(weekly.resetsAt) : Infinity,
      fable.resetsAt ? Date.parse(fable.resetsAt) : Infinity);
    if (!Number.isFinite(expires) || expires <= now || observed > now + 300_000) continue;
    const weight = account.weight * (claudeWeeklyCapacity(account)?.weight ?? 1);
    const available = Math.min(100 - fable.usedPercent, 2 * (100 - weekly.usedPercent));
    capacity += weight;
    remaining += weight * available;
    reportingAccounts++;
    if (available > 0) accountsWithRemaining++;
    validUntil = Math.min(validUntil, expires);
  }
  if (!reportingAccounts) return undefined;
  return { remainingPercent: Math.min(100, remaining / capacity), accountsWithRemaining,
    reportingAccounts, totalAccounts, validUntil: new Date(validUntil).toISOString() };
}

const CLAUDE_WEEKLY_POOL = "claude-weighted-weekly";

/** Same-service accounts stay in one pool; Claude applies explicit weekly capacity weights. */
export function groupProviderAccountTypes(providerId: string, accounts: readonly QuotaAccount[]): AccountPoolType[] {
  if (providerId !== "cliproxy-claude") return groupAccountTypes(accounts);
  const known = accounts.filter(account => claudeWeeklyCapacity(account) !== null);
  if (!known.length) return groupAccountTypes(accounts);
  const estimated = known.filter(account => claudeWeeklyCapacity(account)!.estimated);
  const multipliers = [...new Set(estimated.map(account => claudeWeeklyCapacity(account)!.weight))].sort((a, b) => a - b);
  const unknownOk = accounts.filter(account => account.usage.status === "ok" && claudeWeeklyCapacity(account) === null);
  const parts = [
    "周权重：Pro ×1、Max ×5、Ultra（原 Max 20x）×10。",
    ...(estimated.length ? [`Team 按账号报告倍率 ${multipliers.map(weight => `×${weight}`).join(" / ")} 估算（${estimated.length} 个账号），并非官方周额度比例。`] : []),
    ...(unknownOk.length ? [`另有 ${unknownOk.length} 个账号套餐未识别，按基础权重 ×1 估算。`] : []),
    "总周额度按容量加权，5h 和模型上限见账号明细。",
  ];
  return [{ id: CLAUDE_WEEKLY_POOL, label: null, accounts, estimated: estimated.length > 0 || unknownOk.length > 0, note: parts.join("") }];
}

/** Computed pool inputs; never stored in a source snapshot/cache. */
export interface PoolAccount extends QuotaAccount {
  poolWindowIds?: readonly string[];
}

/** Keep every account of the same provider together in a single pool. */
export function groupAccountTypes(accounts: readonly QuotaAccount[]): AccountPoolType[] {
  return [{ id: "default", label: null, accounts }];
}

export interface AccountPoolGroup extends AccountPoolType {
  accounts: readonly PoolAccount[];
  typeId: string;
  typeLabel: string | null;
  kind: "default" | "without-weekly";
}

/** One resource pool per provider; Claude weekly pooling filters to all-model weekly windows. */
export function groupAccountPools(providerId: string, accounts: readonly QuotaAccount[]): AccountPoolGroup[] {
  return groupProviderAccountTypes(providerId, accounts).map(type => ({
    id: type.id,
    kind: "default",
    typeId: type.id,
    typeLabel: type.label,
    label: type.label,
    ...(type.note ? { note: type.note, estimated: type.estimated } : {}),
    accounts: type.id === CLAUDE_WEEKLY_POOL ? type.accounts.map(account => {
      const capacity = claudeWeeklyCapacity(account);
      const baseWeight = Number.isFinite(account.weight) && account.weight > 0 ? account.weight : 1;
      return {
        ...account,
        weight: (capacity?.weight ?? 1) * baseWeight,
        poolWindowIds: account.usage.status === "ok" ? account.usage.windows
          .filter(window => normalizeCliproxyWindow(window.label).id === "7d")
          .map(window => window.id ?? "7d") : [],
      };
    }) : type.accounts,
  }));
}

/** 只统计 status=ok 的账号；没有任何 ok 账号时返回 error，绝不显示 0 用量。 */
export function aggregateCliproxyPool(accounts: readonly PoolAccount[]): CliproxyPoolUsage {
  if (accounts.length === 0) return { status: "error", message: "该供应商没有可用的账号。" };
  const okAccounts = accounts.filter(account => account.usage.status === "ok");
  if (okAccounts.length === 0) return { status: "error", message: "该供应商的全部账号额度查询均失败。" };
  const groups = new Map<string, { identity: CliproxyWindowIdentity; weight: number; weighted: number; resetsAtMs: number | null; accounts: number; exhausted: number }>();
  for (const account of okAccounts) {
    if (account.usage.status !== "ok") continue;
    const weight = Number.isFinite(account.weight) && account.weight > 0 ? account.weight : 1;
    const seen = new Set<string>();
    for (const window of account.usage.windows) {
      const normalized = normalizeCliproxyWindow(window.label);
      const identity = { ...normalized, id: window.id ?? normalized.id };
      if (account.poolWindowIds && !account.poolWindowIds.includes(identity.id)) continue;
      if (seen.has(identity.id)) continue;
      seen.add(identity.id);
      let group = groups.get(identity.id);
      if (!group) {
        group = { identity, weight: 0, weighted: 0, resetsAtMs: null, accounts: 0, exhausted: 0 };
        groups.set(identity.id, group);
      }
      group.weight += weight;
      group.weighted += weight * window.usedPercent;
      group.accounts += 1;
      if (window.usedPercent >= 100) group.exhausted += 1;
      if (window.resetsAt !== null) {
        const time = Date.parse(window.resetsAt);
        if (Number.isFinite(time) && (group.resetsAtMs === null || time < group.resetsAtMs)) group.resetsAtMs = time;
      }
    }
  }
  return {
    status: "ok",
    okAccounts: okAccounts.length,
    totalAccounts: accounts.length,
    windows: orderQuotaWindows([...groups.values()].map(group => ({
      id: group.identity.id,
      kind: group.identity.kind,
      label: group.identity.label,
      usedPercent: group.weighted / group.weight,
      resetsAt: group.resetsAtMs === null ? null : new Date(group.resetsAtMs).toISOString(),
      accounts: group.accounts,
      exhausted: group.exhausted,
    }))),
  };
}
