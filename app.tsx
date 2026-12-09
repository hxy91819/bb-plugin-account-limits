import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { toast } from "sonner";
import { definePluginApp, experimental_Icon as BbIcon, experimental_usePluginId, useBbNavigate, useSdk, useSettings } from "@get-bb/plugin-sdk/app";
import type { AccountLimitsPanelSnapshot, QuotaAccount, ProviderSnapshot, QuotaSourceId } from "./contract.js";
import { aggregateCliproxyPool, groupAccountPools, normalizeCliproxyWindow, orderQuotaWindows, verifiedAccountPlan, type PoolWindow } from "./pool.js";
import { AntigravityIcon, GrokIcon, ProviderBrandIcon, providerBrand } from "./provider-icons.js";
import { createQuotaUiStore, createQuotaAlertTracker, visibleQuota, visiblePoolGroups, quotaProviderRefreshInput, compactServiceSummaries, compactServiceTypes, compactCodexPoolTypes, isCodexQuotaProvider, orderAccountsByReset, quotaTone, weeklyPaceAdvice, formatQuotaPercent, quotaWindowDisplayLabel, quotaWindowPeriod, poolCoverage, partialPoolPace, unassignedQuotaFailures, incompleteQuotaMessage, providerAccounts, type QuotaUiStore } from "./quota-presentation.js";
import { useQuotaData, useQuotaPreference, useQuotaChoicePreference } from "./quota-ui.js";
import { panelStyles } from "./panel-styles.js";
import { buildPoolRecovery, type PoolRecovery } from "./pool-recovery.js";
import { buildWeeklyPace, isWeeklyBudget, type WeeklyPace } from "./weekly-pace.js";
import { buildNextWeeklyReset, type NextWeeklyReset, type ResetAccount } from "./pool-reset.js";

function compactReset(value: string | null, now: number): string {
  const resetAt = value ? Date.parse(value) : NaN;
  if (!Number.isFinite(resetAt)) return "重置时间未知";
  const remainingMs = resetAt - now;
  if (remainingMs <= 0) return "已到重置时间，待刷新";
  const minutes = Math.floor(remainingMs / 60_000);
  if (minutes < 1) return "不到 1 分钟重置";
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const duration = days > 0 ? `${days} 天 ${hours % 24} 小时`
    : hours > 0 ? `${hours} 小时 ${minutes % 60} 分钟` : `${minutes} 分钟`;
  return `还剩 ${duration}重置`;
}

function updatedLabel(value: string | null): string {
  if (value === null) return "测量时间未知";
  const elapsedMs = Math.max(0, Date.now() - new Date(value).getTime());
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 1) return "刚刚更新";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

type OkUsage = Extract<ProviderSnapshot["providers"][number]["usage"], { status: "ok" }>;
type QuotaWindow = OkUsage["windows"][number];
type PanelProvider = AccountLimitsPanelSnapshot["machines"][number]["providers"][number];
type DisplayMode = "remaining" | "used";
type PanelView = "accounts" | "pool";

function displayWindowLabel(window: QuotaWindow): string {
  const prefix = window.accountLabel ? `${window.accountLabel} · ` : "";
  return prefix && window.label.startsWith(prefix) ? window.label.slice(prefix.length) : window.label;
}

function shortWindowLabel(label: string): string {
  const exact: Record<string, string> = {
    "5-hour limit": "5h",
    "Five-hour limit": "5h",
    "Weekly limit": "周",
    "Weekly scoped limit": "Fable",
    "Current limit": "当前",
    "Secondary limit": "次级",
  };
  if (exact[label]) return exact[label];
  return label
    .replaceAll("Gemini Models: ", "Gemini ")
    .replaceAll("Claude and GPT models: ", "C/GPT ")
    .replaceAll("5-hour limit", "5h")
    .replaceAll("Weekly limit", "周")
    .replace(/\b7d\b/gu, "周")
    .replace(/(\d+)-minute limit/u, "$1m");
}

function groupWindowsByAccount(windows: readonly QuotaWindow[]) {
  const groups = new Map<string, QuotaWindow[]>();
  for (const window of windows) {
    const accountLabel = window.accountLabel ?? "账户额度";
    const group = groups.get(accountLabel);
    if (group) group.push(window);
    else groups.set(accountLabel, [window]);
  }
  return [...groups.entries()];
}

function remainingPercent(usedPercent: number): number {
  return Math.max(0, Math.min(100, 100 - usedPercent));
}

type MeterWindow = QuotaWindow & { detail?: string; displayLabel?: string; recovery?: PoolRecovery | null; pace?: WeeklyPace | null; pooled?: boolean; nextReset?: NextWeeklyReset; partial?: boolean; coverage?: number | null };

function accountWindows(account: QuotaAccount, now: number, updatedAt: string | null): MeterWindow[] {
  if (account.usage.status !== "ok") return [];
  return account.usage.windows.map(window => ({ ...window, accountLabel: null,
    pace: isWeeklyBudget(window.label) ? buildWeeklyPace([account], window.id ?? normalizeCliproxyWindow(window.label).id, now, updatedAt) : null,
  }));
}

const PANEL_STYLE_ATTR = "data-account-limits-styles";
const injectedStyleDocs = new WeakMap<Document, string>();
function ensurePanelStyles(doc: Document | null | undefined) {
  if (!doc?.head) return;
  if (injectedStyleDocs.get(doc) === panelStyles) return;
  let style = doc.head.querySelector<HTMLStyleElement>(`style[${PANEL_STYLE_ATTR}]`);
  if (!style) {
    style = doc.createElement("style");
    style.setAttribute(PANEL_STYLE_ATTR, "1");
    doc.head.appendChild(style);
  }
  if (style.textContent !== panelStyles) style.textContent = panelStyles;
  injectedStyleDocs.set(doc, panelStyles);
}

function usePanelStyles(ref?: React.RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    ensurePanelStyles(ref?.current?.ownerDocument ?? (typeof document !== "undefined" ? document : null));
  }, [ref]);
}

const zhNumberFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
function recoveryNumber(value: number): string {
  return value > 0 && value < 0.1 ? "<0.1" : zhNumberFormat.format(value);
}

function recoveryStrength(index: number, count: number): number {
  return 100 - 60 * index / Math.max(1, count - 1);
}

function RecoverySegments({ recovery, mode, now }: { recovery: PoolRecovery; mode: DisplayMode; now: number }) {
  const segments = [
    ...(mode === "remaining" ? [{ key: "remaining", percent: recovery.remainingPercent, kind: "current", strength: 100, title: `当前剩余 ${recoveryNumber(recovery.remainingPercent)}%` }] : []),
    { key: "overdue", percent: recovery.overduePercent, kind: "unresolved", strength: 40, title: `已到重置时间，待刷新 · ${recoveryNumber(recovery.overduePercent)} 个百分点` },
    ...recovery.steps.map((step, index) => ({ key: step.resetsAt, percent: step.gainPercent, kind: "future",
      strength: recoveryStrength(index, recovery.steps.length) * (mode === "remaining" ? 0.45 : 1),
      title: `${compactReset(step.resetsAt, now)} · 预计恢复 ${recoveryNumber(step.gainPercent)} 个百分点 · 预计剩余 ${recoveryNumber(step.remainingPercent)}%`,
    })),
    { key: "unknown", percent: recovery.unknownPercent, kind: "unresolved", strength: 40, title: `重置时间未知 · ${recoveryNumber(recovery.unknownPercent)} 个百分点，未计入定时预测` },
  ];
  return <>{segments.filter(segment => segment.percent > 0).map(segment => <span key={segment.key}
    className={`limits-recovery-segment limits-recovery-segment--${segment.kind}`} aria-hidden="true" title={segment.title}
    style={{ width: `${segment.percent}%`, "--recovery-strength": `${segment.strength}%` } as CSSProperties} />)}</>;
}

function PanelIcon({ name, spinning = false }: { name: "refresh" | "accounts" | "pool" | "info" | "layers" | "settings" | "open" | "collapse"; spinning?: boolean }) {
  if (name === "refresh") return <BbIcon name="RotateCcw" className={`limits-icon${spinning ? " limits-icon--spin" : ""}`} aria-hidden="true" />;
  const paths = {
    accounts: <><circle cx="9" cy="8" r="3" /><path d="M3 21v-3a6 6 0 0 1 12 0v3M16 5a3 3 0 0 1 0 6M18 15a5 5 0 0 1 3 4v2" /></>,
    pool: <><path d="m12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5" /></>,
    info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v6M12 7h.01" /></>,
    settings: <><path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2"/><circle cx="15" cy="17" r="2"/></>,
    open: <><path d="M14 3h7v7M21 3l-9 9M10 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-5"/></>,
    collapse: <path d="m6 9 6 6 6-6"/>,
    layers: <><rect x="3" y="3" width="7" height="7" rx="2" /><rect x="14" y="3" width="7" height="7" rx="2" /><rect x="3" y="14" width="7" height="7" rx="2" /><path d="M14 17.5h7M17.5 14v7" /></>,
  };
  return <svg className={`limits-icon${spinning ? " limits-icon--spin" : ""}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

function ProviderMark({ id, name }: { id: string; name: string }) {
  const brand = providerBrand(id, name);
  if (brand) return <ProviderBrandIcon brand={brand} className="limits-mark-icon" />;
  return <span className="limits-mark-letter" aria-hidden="true">{id.includes("codex") ? "⌘" : name.slice(0, 1).toUpperCase()}</span>;
}

function Explanation({ children, text, className = "" }: { children: React.ReactNode; text: string; className?: string }) {
  return <details className={`limits-explanation ${className}`}>
    <summary>{children}</summary>
    <p className="limits-explanation-copy">{text}</p>
  </details>;
}

function resetAccountLabel(account: ResetAccount): string {
  if (account.state === "unknown") return "余量待确认";
  if (account.state === "exhausted") return "周额已用尽";
  return `周剩 ${recoveryNumber(account.remainingPercent!)}%${account.state === "blocked" ? "，5h 暂受限" : ""}`;
}

function NextReset({ summary, now }: { summary: NextWeeklyReset; now: number }) {
  const prefix = summary.unknownAccounts > 0 ? "最近已知重置" : "最近重置";
  if (summary.resetsAt === null) return <p className="limits-reset limits-next-reset">最近重置时间未知</p>;
  const countdown = compactReset(summary.resetsAt, now).replace(/^还剩 /u, "").replace(/重置$/u, "").replaceAll(" ", "");
  const counts = { available: 0, exhausted: 0, blocked: 0, unknown: 0 };
  for (const account of summary.accounts) counts[account.state] += 1;
  const states = summary.accounts.length === 1 ? [resetAccountLabel(summary.accounts[0]!)] : [
    counts.available > 0 ? `${counts.available} 有余量` : "",
    counts.exhausted > 0 ? `${counts.exhausted} 已耗尽` : "",
    counts.blocked > 0 ? `${counts.blocked} 5h 暂受限` : "",
    counts.unknown > 0 ? `${counts.unknown} 待确认` : "",
  ].filter(Boolean);
  const prioritize = summary.accounts.some(account => account.prioritize);
  const details = summary.accounts.map(account => `${account.label}：${resetAccountLabel(account)}${account.prioritize ? "，建议先用" : ""}${account.state === "unknown" ? `（${account.reason}）` : ""}`).join("；")
    + (summary.unknownAccounts > 0 ? `；另有 ${summary.unknownAccounts} 个账号的周窗口或重置时间未知。` : "");
  return <Explanation text={details} className="limits-reset limits-next-reset"><span role="note" aria-label={`${prefix}账号：${countdown}。${details}`} title={details}>
    <span className="limits-next-reset-time">{prefix}：{countdown}</span>
    <span className="limits-next-reset-divider" aria-hidden="true"> · </span>
    <span className="limits-next-reset-count">{summary.accounts.length} 个账号 · </span>
    <span className="limits-next-reset-state" data-state={counts.unknown === summary.accounts.length ? "unknown" : counts.exhausted === summary.accounts.length ? "exhausted" : "available"}>{states.map((state, index) => <span key={state} className={states.length > 1 ? "limits-next-reset-category" : undefined}>{state}{index < states.length - 1 ? "、" : ""}</span>)}</span>
    {prioritize && <span className="limits-next-reset-priority">建议先用</span>}
  </span></Explanation>;
}

function WindowMeter({ window, now, mode }: { window: MeterWindow; now: number; mode: DisplayMode }) {
  const label = displayWindowLabel(window);
  const remaining = remainingPercent(window.usedPercent);
  const percent = mode === "used" ? 100 - remaining : remaining;
  const reset = compactReset(window.resetsAt, now);
  const depleted = remaining <= 10;
  const advice = window.pace ? window.pooled ? weeklyPaceAdvice(window.pace) : { ...window.pace, prioritize: false } : null;
  return <li className="limits-meter" data-pace={window.pace?.level} data-tone={window.partial ? "unknown" : quotaTone(window.usedPercent, window.pace)} data-depleted={!window.partial && depleted || undefined} data-warning={!window.partial && remaining <= 20 && !depleted || undefined}>
    <div className="limits-meter-heading">
      <div className="limits-meter-title">
        <span className="limits-meter-label" title={window.displayLabel ?? shortWindowLabel(label)}>{window.partial ? "已获取账号的" : ""}{window.displayLabel ?? shortWindowLabel(label)}</span>
      </div>
      <span className="limits-meter-number">{`${formatQuotaPercent(percent, window.pooled ? 1 : 0)}%`}</span>
    </div>
    <div className={`limits-meter-track${window.recovery && window.recovery.usedPercent > 0 ? " limits-meter-track--recovery" : ""}`} role="progressbar" aria-label={`${window.partial ? "已获取账号的 " : ""}${label} ${mode === "used" ? "已用" : "剩余"}额度`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={window.partial ? `仅已获取账号${mode === "used" ? "已用" : "剩余"} ${formatQuotaPercent(percent, 1)}%；其余额度未知` : undefined} title={`${label} · ${reset}`}>
      {window.partial && window.coverage != null
        ? <><div className="limits-meter-known" style={{ width: `${window.coverage}%` }}><div className="limits-meter-fill" style={{ width: `${percent}%` }} /></div><span className="limits-meter-unknown" style={{ width: `${100 - window.coverage}%` }} title="额度未知" /></>
        : window.recovery && window.recovery.usedPercent > 0 ? <RecoverySegments recovery={window.recovery} mode={mode} now={now} /> : <div className="limits-meter-fill" style={{ width: `${percent}%` }} />}
    </div>
    {advice && <div className="limits-meter-advice">
      <Explanation text={advice.reason}><span className="limits-pace" data-level={advice.level} role="note"
          aria-label={`周额度建议：${advice.label}。${window.pooled && !advice.prioritize ? "整池节奏。" : ""}${advice.reason}`} title={advice.reason}>{window.pooled && !window.partial ? <><span className="limits-pace-scope">{advice.prioritize ? "使用建议" : "整池节奏"}</span><span>{advice.label}</span></> : advice.label}</span></Explanation>
    </div>}
    {window.nextReset
      ? <><NextReset summary={window.nextReset} now={now} />{window.detail && <p className="limits-reset limits-pool-coverage">{window.detail}</p>}</>
      : <p className="limits-reset">{window.detail ? `${reset} · ${window.detail}` : reset}</p>}
  </li>;
}

function modelWeeklyName(label: string): string | null {
  if (/^(weekly scoped limit|scoped)$/iu.test(label)) return "Fable";
  const model = /\b(fable|opus|sonnet|haiku)\b/iu.exec(label)?.[1];
  return model && /\b(weekly|7d)\b/iu.test(label) ? model[0].toUpperCase() + model.slice(1).toLowerCase() : null;
}

function MeterList({ windows, now, mode }: { windows: readonly MeterWindow[]; now: number; mode: DisplayMode }) {
  const columns = Math.min(Math.max(windows.length, 1), 4);
  return <ul className="limits-meters" data-columns={columns} style={{ "--quota-columns": columns } as CSSProperties}>
    {windows.map((window, index) => <WindowMeter key={`${window.label}-${index}`} window={window} now={now} mode={mode} />)}
  </ul>;
}

function SecondaryQuota({ window, now, mode, kind }: { window: MeterWindow; now: number; mode: DisplayMode; kind: "session" | "cap" }) {
  const remaining = remainingPercent(window.usedPercent);
  const percent = mode === "used" ? 100 - remaining : remaining;
  const label = displayWindowLabel(window);
  const model = modelWeeklyName(window.label);
  return <li className={`limits-secondary limits-${kind}`} data-exhausted={kind === "session" && remaining === 0 || undefined} title={window.detail}>
    <span className="limits-secondary-arrow" aria-hidden="true">↳</span>
    <div className="limits-secondary-content">
      <span className={`limits-secondary-heading limits-${kind}-heading`}>
        <span className={`limits-${kind}-label`}>{kind === "session" ? "5h" : `${model} 周上限`}</span>
        <span className={`limits-${kind}-value`} data-depleted={kind === "cap" && remaining <= 10 || undefined} role="progressbar"
          aria-label={`${label} ${mode === "used" ? "已用" : "剩余"}额度`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
          aria-valuetext={kind === "cap" ? `${mode === "used" ? "已用" : "剩余"} ${formatQuotaPercent(percent, window.pooled ? 1 : 0)}%，以 ${model} 自身周上限计算` : undefined}>
          <span className={`limits-${kind}-mode`}>{mode === "used" ? "已用" : "剩余"}</span> {formatQuotaPercent(percent, window.pooled ? 1 : 0)}%
        </span>
        {kind === "session" && remaining === 0 && <span className="limits-session-blocked">暂受限</span>}
      </span>
      <span className={`limits-secondary-segment limits-${kind}-reset`}><span aria-hidden="true"> · </span>{compactReset(window.resetsAt, now)}</span>
      {window.detail && <span className={`limits-secondary-segment limits-${kind}-detail`}><span aria-hidden="true"> · </span>{window.detail}</span>}
    </div>
  </li>;
}

function ModelCap(props: { window: MeterWindow; now: number; mode: DisplayMode }) {
  return <SecondaryQuota {...props} kind="cap" />;
}
function SessionStatus(props: { window: MeterWindow; now: number; mode: DisplayMode }) {
  return <SecondaryQuota {...props} kind="session" />;
}

/** Weekly budgets lead; 5h and model caps remain distinct, subordinate constraints. */
function QuotaWindows({ providerId, windows, now, mode }: {
  providerId: string; windows: readonly MeterWindow[]; now: number; mode: DisplayMode;
}) {
  const ordered = orderQuotaWindows(windows).map(window => ({ ...window, label: displayWindowLabel(window), accountLabel: null, displayLabel: window.displayLabel ?? quotaWindowDisplayLabel(providerId, displayWindowLabel(window)) }));
  const claude = ["claude", "claude-code", "cliproxy-claude", "account-pool:claude-code"].includes(providerId);
  const modelWindows = claude ? ordered.filter(window => modelWeeklyName(window.label) !== null) : [];
  const groups = new Map<string, { weekly: MeterWindow[]; sessions: MeterWindow[] }>();
  const getGroup = (family: string) => {
    let group = groups.get(family);
    if (!group) { group = { weekly: [], sessions: [] }; groups.set(family, group); }
    return group;
  };
  const otherWindows: MeterWindow[] = [];
  for (const window of ordered) {
    if (modelWindows.includes(window)) continue;
    const period = quotaWindowPeriod(window.label);
    if (!period) { otherWindows.push(window); continue; }
    const group = getGroup(period.family);
    (period.period === "7d" ? group.weekly : group.sessions).push(window);
  }
  if (modelWindows.length) getGroup("");
  if (!groups.size) return <MeterList windows={otherWindows} now={now} mode={mode} />;
  return <div className="limits-budget-grid">
    {[...groups].map(([family, group]) => {
      const totalLabel = claude && !family ? "总周额度" : `${family ? `${family} ` : ""}周额度`;
      return <div key={family} role="group" aria-label={family ? `${family} 周额度` : "周额度"} className="limits-weekly">
        {group.weekly.length
          ? <MeterList windows={group.weekly.map(window => ({ ...window, displayLabel: claude && !family ? "总周额度" : window.displayLabel }))} now={now} mode={mode} />
          : <div className="limits-weekly-unknown"><span>{totalLabel}</span><span className="limits-unknown-value">—</span><span className="limits-reset">{totalLabel}未返回</span></div>}
        {claude && !family && group.weekly.some(window => window.usedPercent >= 100) && <p className="limits-exhausted">总周额度已用尽</p>}
        {group.sessions.length > 0 && <ul className="limits-sessions" aria-label={`${family ? `${family} ` : ""}5h 短期限制`}>
          {group.sessions.map((window, index) => <SessionStatus key={`${window.label}-${index}`} window={window} now={now} mode={mode} />)}
        </ul>}
        {!family && modelWindows.length > 0 && <div role="group" aria-label="模型周上限" className="limits-caps">
          <ul>{modelWindows.map((window, index) => <ModelCap key={`${window.label}-${index}`} window={window} now={now} mode={mode} />)}</ul>
        </div>}
      </div>;
    })}
    {otherWindows.length > 0 && <div className="limits-other-windows"><MeterList windows={otherWindows} now={now} mode={mode} /></div>}
  </div>;
}

function poolWindowDetail(window: PoolWindow, totalAccounts: number, failedAccounts: number, unavailableAccounts: number): string {
  return [window.accounts < totalAccounts ? incompleteQuotaMessage(window.accounts, totalAccounts, failedAccounts, unavailableAccounts) : "",
    window.exhausted > 0 ? `${window.accounts < totalAccounts ? "已获取账号中" : "全池 "}${window.exhausted} 账号已耗尽` : ""].filter(Boolean).join(" · ");
}

function PoolUsage({ provider, now, mode, unassigned = 0, queryFailures = 0 }: { provider: PanelProvider; now: number; mode: DisplayMode; unassigned?: number; queryFailures?: number }) {
  const { groups, omittedUnassigned } = useMemo(() => {
    const all = groupAccountPools(provider.id, providerAccounts(provider));
    const visible = visiblePoolGroups(all);
    const visibleSet = new Set(visible);
    const omitted = visible.length < all.length
      ? all.filter(group => !visibleSet.has(group)).flatMap(group => [...group.accounts])
      : [];
    return {
      omittedUnassigned: omitted,
      groups: visible.map(group => {
        const memberKeys = new Set(group.accounts.map(member => member.key));
        const outside = provider.accounts.filter(account => !memberKeys.has(account.key));
        return {
          group,
          outsideFailures: unassignedQuotaFailures(provider.id, outside, true),
          outsideUnassigned: unassignedQuotaFailures(provider.id, outside),
        };
      }),
    };
  }, [provider]);
  return <div className="limits-pools">
    {omittedUnassigned.length > 0 && <UnknownAccounts accounts={omittedUnassigned} now={now} />}
    {groups.map(({ group, outsideFailures, outsideUnassigned }) => <section key={group.id}
      className="limits-pool"
      aria-label={group.label ? `${group.label} 的池额度` : undefined}>
      <h3 className="limits-pool-label"><PanelIcon name="pool" />{group.label ?? "资源池"}<span className="limits-pool-count">{group.accounts.length} 个账号汇总</span></h3>
      {group.note && <p className="limits-message" role="note">{group.note}</p>}
      <PoolGroupUsage providerId={provider.id} accounts={group.accounts} providerUsage={provider.usage} updatedAt={provider.updatedAt} now={now} mode={mode} queryFailures={queryFailures + outsideFailures} unassigned={unassigned + outsideUnassigned} />
    </section>)}
  </div>;
}

function PoolGroupUsage({ providerId, accounts, providerUsage, updatedAt, now, mode, unassigned = 0, queryFailures = 0, coverageAccounts = accounts }: {
  coverageAccounts?: readonly PanelProvider["accounts"][number][];
  unassigned?: number;
  queryFailures?: number;
  providerId: string;
  accounts: readonly PanelProvider["accounts"][number][];
  providerUsage: PanelProvider["usage"]; updatedAt: string | null; now: number; mode: DisplayMode;
}) {
  const computed = useMemo(() => {
    const pool = aggregateCliproxyPool(accounts);
    const failedAccounts = accounts.filter(account => account.usage.status === "error").length + queryFailures;
    const unavailableAccounts = accounts.filter(account => account.usage.status !== "ok").length + unassigned - failedAccounts;
    if (pool.status !== "ok") return { pool, windows: null as MeterWindow[] | null };
    const totalCount = coverageAccounts.length + unassigned;
    const windows: MeterWindow[] = pool.windows.map(window => {
      const partial = window.accounts < totalCount;
      const weekly = isWeeklyBudget(window.label);
      return {
        accountLabel: null, label: window.label, usedPercent: window.usedPercent, resetsAt: window.resetsAt,
        detail: poolWindowDetail(window, totalCount, failedAccounts, unavailableAccounts),
        partial,
        coverage: unassigned ? null : poolCoverage(coverageAccounts, window.id),
        pooled: true,
        nextReset: weekly ? buildNextWeeklyReset(accounts, window.id, now, updatedAt) : undefined,
        recovery: partial ? null : buildPoolRecovery(accounts, window.id, now),
        pace: weekly ? (partial ? partialPoolPace(failedAccounts) : buildWeeklyPace(accounts, window.id, now, updatedAt)) : null,
      };
    });
    return { pool, windows };
  }, [accounts, coverageAccounts, now, queryFailures, unassigned, updatedAt]);
  if (computed.pool.status !== "ok") {
    const message = accounts.length === 0 && providerUsage.status === "error" ? providerUsage.message : computed.pool.message;
    return <><UnknownAccounts accounts={accounts} now={now} /><p className="limits-message limits-message--error">{message}</p></>;
  }
  if (!computed.windows || computed.windows.length === 0) return <p className="limits-message">未报告额度窗口。</p>;
  return <><UnknownAccounts accounts={accounts} now={now} /><QuotaWindows providerId={providerId} windows={computed.windows} now={now} mode={mode} /></>;
}

function Usage({ providerId, usage, now, mode, updatedAt = null }: { providerId: string; usage: ProviderSnapshot["providers"][number]["usage"]; now: number; mode: DisplayMode; updatedAt?: string | null }) {
  if (usage.status === "ok") {
    if (usage.windows.length === 0) return <p className="limits-message">未报告额度窗口。</p>;
    return <div className="limits-accounts">
      {orderAccountsByReset(groupWindowsByAccount(usage.windows).map(([accountLabel, windows]) => ({
        key: accountLabel, label: accountLabel, weight: 1,
        usage: { status: "ok", planLabel: usage.planLabel, windows: windows.map(window => ({ ...window, label: displayWindowLabel(window) })) },
      })), now).map(account => <section key={account.key} aria-label={`${account.label} 的额度`} className="limits-account">
        <h3 className="limits-account-name" title={account.label}>{account.label}</h3>
        <QuotaWindows providerId={providerId} windows={accountWindows(account, now, updatedAt)} now={now} mode={mode} />
      </section>)}
    </div>;
  }
  const messages: Record<Exclude<typeof usage.status, "ok" | "error">, string> = {
    unauthenticated: "账号尚未登录。",
    expired: "账号登录已过期。",
    not_installed: "查询组件尚未安装。",
  };
  return <p className="limits-message limits-message--error">{usage.status === "error" ? usage.message : messages[usage.status]}</p>;
}

function UnknownAccounts({ accounts, now }: { accounts: readonly PanelProvider["accounts"][number][]; now: number }) {
  const missing = accounts.filter(account => account.usage.status !== "ok");
  if (!missing.length) return null;
  const hasHistory = missing.some(account => account.lastKnown?.usage.windows.length);
  return <details className="limits-unknown-accounts" open={hasHistory}>
    <summary>{missing.length} 个账号未获取当前额度{hasHistory && " · 上次数据"}</summary>
    {missing.map(account => <p key={account.key}>{account.label}：{account.usage.status === "error" ? "查询失败，额度未知；查询失败不代表账号不能使用。" : account.usage.status === "expired" ? "登录已过期，需重新登录。" : account.usage.status === "unauthenticated" ? "尚未登录，需登录。" : "所需组件未安装。"}{account.lastKnown
      ? <>上次成功更新于 {new Date(account.lastKnown.updatedAt).toLocaleString()}；{account.lastKnown.usage.windows.map(window =>
        <span key={window.id ?? normalizeCliproxyWindow(window.label).id}>
          {normalizeCliproxyWindow(window.label).label}：上次{isWeeklyBudget(window.label) ? "周" : ""}剩余 {formatQuotaPercent(100 - window.usedPercent, 1)}%（非当前额度）
          {window.resetsAt && Date.parse(window.resetsAt) <= now && " · 已过重置时间，额度待更新"}
        </span>)}</>
      : "暂无成功查询记录"}。</p>)}
  </details>;
}

function AccountUsage({ provider, now, mode, hideFailures = false }: { provider: PanelProvider; now: number; mode: DisplayMode; hideFailures?: boolean }) {
  const ordered = useMemo(() => provider.accounts.length === 0
    ? []
    : orderAccountsByReset(provider.accounts.filter(account => !hideFailures || account.usage.status === "ok" || Boolean(account.lastKnown)), now),
    [provider.accounts, hideFailures, now]);
  if (provider.accounts.length === 0) return <Usage providerId={provider.id} usage={provider.usage} now={now} mode={mode} updatedAt={provider.updatedAt} />;
  return <div className="limits-accounts">
    {ordered.map((account, index) => <section key={account.key} aria-label={`${account.label} 的额度`}
      className="limits-account">
      <div className="limits-identity">
        <span className="limits-account-index" aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>
        <div className="limits-identity-text">
          <h3 className="limits-account-name" title={account.label}>{account.label}</h3>
          <div className="limits-account-meta">
            {account.usage.status === "ok" && account.usage.planLabel && account.usage.planLabel.trim() !== account.label.trim() && <span className="limits-plan">{account.usage.planLabel}</span>}
            {account.updatedAt !== undefined && <span>{updatedLabel(account.updatedAt)}</span>}
          </div>
        </div>
      </div>
      {account.usage.status === "ok"
        ? account.usage.windows.length === 0
          ? <p className="limits-message">未报告额度窗口。</p>
          : <QuotaWindows providerId={provider.id} windows={accountWindows(account, now, provider.updatedAt)} now={now} mode={mode} />
        : <><UnknownAccounts accounts={[account]} now={now} /><Usage providerId={provider.id} usage={account.usage} now={now} mode={mode} /></>}
    </section>)}
  </div>;
}

function accountCountLabel(planLabel: string | null): string | null {
  const match = planLabel?.match(/(\d+\/\d+)\s+accounts$/u);
  return match?.[1] ?? planLabel;
}

function ModelLimitNote({ provider }: { provider: PanelProvider }) {
  if (!["claude", "claude-code", "cliproxy-claude", "account-pool:claude-code"].includes(provider.id)) return null;
  const windows = provider.accounts.length > 0
    ? provider.accounts.flatMap(account => account.usage.status === "ok" ? account.usage.windows.map(window => ({ ...window, accountLabel: null })) : [])
    : provider.usage.status === "ok" ? provider.usage.windows : [];
  if (!windows.some(window => modelWeeklyName(displayWindowLabel(window)) !== null)) return null;
  return <p className="limits-footnote"><PanelIcon name="info" /><span>模型上限不是额外额度：订阅内使用同时计入总周，百分比分别计算，不可相加。总周缺失时，总余量未知。</span></p>;
}

const sourceNames: Record<QuotaSourceId, string> = { cliproxy: "CLI Proxy", "account-pool": "BB Account Pooler", "bb-providers": "BB 已有账户" };
const collapsedSourcesKey = "account-limits.collapsed-sources.v1";
function SourceGroup({ source, machines, children }: { source: QuotaSourceId; machines: AccountLimitsPanelSnapshot["machines"]; children: React.ReactNode }) {
  const [collapsed, setCollapsed] = useState(() => {
    try { return JSON.parse(window.localStorage.getItem(collapsedSourcesKey) ?? "{}")[source] === true; }
    catch { return false; }
  });
  const providers = machines.flatMap(machine => machine.providers);
  const accounts = providers.reduce((count, provider) => count + (provider.accounts.length || (provider.usage.status === "ok" ? groupWindowsByAccount(provider.usage.windows).length : 0)), 0);
  return <details className="limits-source-group" open={!collapsed} onToggle={event => {
    const next = !event.currentTarget.open;
    if (next === collapsed) return;
    setCollapsed(next);
    try {
      const saved = JSON.parse(window.localStorage.getItem(collapsedSourcesKey) ?? "{}");
      window.localStorage.setItem(collapsedSourcesKey, JSON.stringify({ ...saved, [source]: next }));
    } catch { /* Folding still works when storage is unavailable. */ }
  }}>
    <summary className="limits-source-summary" aria-label={`${sourceNames[source]} 来源`}>
      <span className="limits-source-chevron" aria-hidden="true">›</span>
      <span className="limits-source-title">{sourceNames[source]}</span>
      <span className="limits-source-count">{providers.length} 服务 · {accounts} 账号</span>
      {machines.some(machine => machine.error || machine.status !== "connected") && <span className="limits-source-warning">需要关注</span>}
    </summary>
    <div className="limits-source-content">{children}</div>
  </details>;
}

function QuotaMark() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 19a10 10 0 1 1 16 0Z"/><path d="m12 13 4-4"/><circle cx="12" cy="13" r="1.2" fill="currentColor" stroke="none"/></svg>;
}

function AccountLimitsPanel({ store }: { store: QuotaUiStore }) {
  const panelRef = useRef<HTMLElement>(null);
  usePanelStyles(panelRef);
  const [hideFailures, setHideFailures] = useQuotaPreference("hide-failures");
  const [mode, changeMode] = useQuotaChoicePreference<DisplayMode>("display-mode", "remaining", ["remaining", "used"]);
  const [view, changeView] = useQuotaChoicePreference<PanelView>("view", "pool", ["accounts", "pool"]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const { snapshot: rawSnapshot, error, loading, refresh } = useQuotaData(store);
  const { values: displaySettings } = useSettings();
  const hideFreeAccounts = displaySettings?.hideFreeAccounts === true;
  const snapshot = useMemo(() => visibleQuota(rawSnapshot, hideFailures, hideFreeAccounts), [rawSnapshot, hideFailures, hideFreeAccounts]);
  const load = (force = false) => refresh(force ? { force: true } : {});
  const refreshProvider = (providerId: string, source: QuotaSourceId, machineId: string) => refresh(quotaProviderRefreshInput(providerId, source, machineId));

  const { sourceGroups, providers, accountCount } = useMemo(() => {
    const groups = (["bb-providers", "account-pool", "cliproxy"] as const).map(source => ({ source,
      machines: snapshot?.machines.filter(machine => (machine.source ?? "cliproxy") === source) ?? [],
    })).filter(group => group.machines.length > 0);
    const list = snapshot?.machines.flatMap(machine => machine.providers) ?? [];
    const count = list.reduce((total, provider) => total + (provider.accounts.length ||
      (provider.usage.status === "ok" ? groupWindowsByAccount(provider.usage.windows).length : 0)), 0);
    return { sourceGroups: groups, providers: list, accountCount: count };
  }, [snapshot]);
  return <main ref={panelRef} className="limits-panel">
    <div className="limits-shell">
      <header className="limits-hero">
        <div className="limits-title-wrap">
          <div className="limits-emblem"><QuotaMark /></div>
          <div><h1 className="limits-title">账户额度</h1><p className="limits-subtitle">订阅窗口与模型上限，一处查看。</p></div>
        </div>
        <div className="limits-overview" aria-label="额度记录概览">
          <div className="limits-stat"><span className="limits-stat-number">{snapshot ? providers.length : "—"}</span><span className="limits-stat-label">接入服务</span></div>
          <div className="limits-stat" title="按展示的账号行计数，不代表独立订阅或额度池。"><span className="limits-stat-number">{snapshot ? accountCount : "—"}</span><span className="limits-stat-label">账号记录</span></div>
        </div>
      </header>
      <div className="limits-toolbar">
        <label className="limits-preference"><input type="checkbox" checked={view === "accounts"}
          onChange={event => changeView(event.target.checked ? "accounts" : "pool")} />显示账号详情</label>
        <div className="limits-toolbar-end">
          <div className="limits-segments" role="group" aria-label="额度显示模式">
            {(["remaining", "used"] as const).map(value => <button key={value} type="button" aria-pressed={mode === value}
              className="limits-segment" aria-label={value === "used" ? "已用（Used）" : "剩余"}
              onClick={() => changeMode(value)}>{value === "used" ? "已用" : "剩余"}</button>)}
          </div>
          <button type="button" className="limits-button"
            disabled={loading} onClick={() => void load(true)}><PanelIcon name="refresh" spinning={loading} />{loading && snapshot ? "刷新中" : "刷新全部"}</button>
        </div>
      </div>
      <div className="limits-preferences"><label className="limits-preference"><input type="checkbox" checked={hideFailures} onChange={event => setHideFailures(event.target.checked)} />隐藏获取失败</label>
      <ReminderCheckbox full /></div>
      {providers.length > 0 && <p className="limits-recovery-legend"><span className="limits-recovery-key" aria-hidden="true" />{mode === "used"
        ? "已用部分按预计恢复批次分段，深色较近、浅色较远；斜纹为时间未知或待刷新。"
        : "实色为当前剩余，浅色分段为预计恢复（由近到远）；斜纹为时间未知或待刷新。"}</p>}
      {error && <p role="alert" className="limits-alert">{error}</p>}
      {!snapshot && loading && <p className="limits-loading" role="status"><PanelIcon name="refresh" spinning />正在读取账户额度…</p>}
      {snapshot && snapshot.machines.length === 0 && <p className="limits-empty">{rawSnapshot?.machines.length ? "暂无可显示的额度。可关闭隐藏获取失败查看失败记录。" : "暂无已接入的额度来源。请在 BB 配置支持额度查询的账户，也可接入 Account Pooler 或 CLI Proxy。"}</p>}
      {sourceGroups.map(group => <SourceGroup key={group.source} source={group.source} machines={group.machines}>
      {group.machines.map(machine => <section key={machine.id} className="limits-source-section" aria-label={`${machine.displayName} 的账户额度`}>
        {group.machines.length > 1 && <h2 className="limits-source-label">{machine.displayName}</h2>}
        {machine.status === "disconnected" && <p className="limits-empty">此机器未连接，无法读取额度。</p>}
        {machine.status === "error" && <p className="limits-alert">{machine.error ?? "读取此机器的额度失败。"}</p>}
        {machine.status === "connected" && machine.error && <p role="alert" className="limits-alert">{machine.error}</p>}
        {machine.status === "connected" && machine.providers.length === 0 && <p className="limits-empty">{machine.source === "account-pool" ? "Account Pooler 尚未添加账号。" : "没有启用的 Cliproxy 账户额度。"}</p>}
        {machine.status === "connected" && machine.providers.map(provider => <article key={provider.id} className="limits-provider" aria-label={`${provider.displayName} · ${machine.source === "bb-providers" ? "BB 已有账户" : machine.source === "account-pool" ? "Account Pooler" : "Cliproxy"}`}>
          <header className="limits-provider-head">
            <div className={`limits-provider-mark${provider.id.includes("claude") ? " limits-provider-mark--claude" : provider.id.includes("codex") ? " limits-provider-mark--codex" : ""}`}><ProviderMark id={provider.id} name={provider.displayName} /></div>
            <div className="limits-provider-title">
              <h2 className="limits-provider-name">{provider.displayName}</h2>
              <span className="limits-source-badge">{machine.source === "bb-providers" ? "BB 已有账户" : machine.source === "account-pool" ? "Account Pooler" : "Cliproxy"}</span>
              {provider.usage.status === "ok" && accountCountLabel(provider.usage.planLabel) && <span className="limits-provider-count">{accountCountLabel(provider.usage.planLabel)}</span>}
            </div>
            <div className="limits-provider-actions">
              <span className="limits-updated">{updatedLabel(provider.updatedAt)}</span>
              <button type="button" aria-label={`刷新 ${machine.source === "account-pool" ? "Account Pooler " : ""}${provider.displayName} 额度`} title="刷新此服务" className="limits-button limits-refresh" onClick={() => void refreshProvider(provider.id, machine.source ?? "cliproxy", machine.id)} disabled={loading}>
                <PanelIcon name="refresh" spinning={loading} />
              </button>
            </div>
          </header>
          <div className="limits-provider-body"><PoolUsage provider={provider} now={now} mode={mode} />
            {view === "accounts" && <section className="limits-account-details" aria-label="账号详情"><h3>账号详情</h3><AccountUsage provider={provider} now={now} mode={mode} hideFailures={hideFailures} /></section>}</div>
          <ModelLimitNote provider={provider} />
        </article>)}
      </section>)}
      </SourceGroup>)}
    </div>
  </main>;
}

function CompactQuota({ store, dismiss }: { store: QuotaUiStore; dismiss(): void }) {
  const panelRef = useRef<HTMLElement>(null);
  usePanelStyles(panelRef);
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const owner = panel.ownerDocument;
    let disposed = false;
    let restoreOutsideFocus: HTMLElement | null = null;
    const onOutsideClick = (event: MouseEvent) => {
      if (event.button !== 0 || event.composedPath().includes(panel)) return;
      // Capture avoids consuming the click that mounts us. Defer closing until
      // the host's footer toggle has run, so it cannot immediately reopen us.
      queueMicrotask(() => {
        if (disposed || !panel.isConnected) return;
        const focused = owner.activeElement;
        // BB restores focus to its trigger on dismissal. Preserve the target
        // the user just activated; passive unmount cleanup runs after the host's
        // layout focus restoration, so it does not steal input/composer focus.
        if (focused instanceof HTMLElement && focused !== owner.body && !panel.contains(focused)) {
          restoreOutsideFocus = focused;
        }
        dismiss();
      });
    };
    // Native click excludes touch scrolling; no touch/pointer default is blocked.
    owner.addEventListener("click", onOutsideClick, true);
    return () => {
      disposed = true;
      owner.removeEventListener("click", onOutsideClick, true);
      if (restoreOutsideFocus?.isConnected && owner.activeElement !== restoreOutsideFocus) {
        restoreOutsideFocus.focus({ preventScroll: true });
      }
    };
  }, [dismiss]);
  const { snapshot: rawSnapshot, error, loading, refresh } = useQuotaData(store);
  const [hideFailures, setHideFailures] = useQuotaPreference("hide-failures");
  const navigate = useBbNavigate();
  const [mode, setMode] = useQuotaChoicePreference<DisplayMode>("display-mode", "remaining", ["remaining", "used"]);
  const [view, setView] = useQuotaChoicePreference<PanelView>("view", "pool", ["accounts", "pool"]);
  const [selected, setSelected] = useState("");
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(timer); }, []);
  const { values: displaySettings } = useSettings();
  const hideFreeAccounts = displaySettings?.hideFreeAccounts === true;
  const snapshot = useMemo(() => visibleQuota(rawSnapshot, hideFailures, hideFreeAccounts), [rawSnapshot, hideFailures, hideFreeAccounts]);
  const entries = useMemo(() => snapshot?.machines.flatMap(machine => machine.providers.flatMap(provider =>
    compactServiceTypes(provider).map(type => {
      const memberKeys = new Set(type.accounts.map(member => member.key));
      const outside = provider.accounts.filter(account => !memberKeys.has(account.key));
      const unassignedAccounts = outside.filter(account => account.usage.status !== "ok" && !verifiedAccountPlan(account));
      const scopedProvider = { ...provider, accounts: [...type.accounts] };
      const queryFailures = unassignedQuotaFailures(provider.id, outside, true);
      const unassigned = unassignedQuotaFailures(provider.id, outside);
      const codex = isCodexQuotaProvider(provider.id);
      const allAccounts = providerAccounts(scopedProvider);
      const unknown = codex ? unassignedQuotaFailures(provider.id, allAccounts) : 0;
      const rawMetrics = compactServiceSummaries(scopedProvider, now, unassigned, queryFailures);
      return {
        key: JSON.stringify([machine.source, machine.id, provider.id, type.id]), machine,
        provider: scopedProvider,
        codex,
        accountCount: allAccounts.length,
        unknown,
        unassignedAccounts,
        rawMetrics,
        tier: type.label?.replace(/^Google AI /iu, "") ?? null,
        service: provider.displayName.replace(" (SDK)", "").replace(/^Gemini · /u, ""),
        name: `${provider.displayName}${type.label ? ` · ${type.label.replace(/^Google AI /iu, "")}` : ""}`,
        note: type.note,
        queryFailures,
        unassigned,
      };
    }))) ?? [], [snapshot, now]);
  const active = entries.find(entry => entry.key === selected) ?? entries.find(entry => providerAccounts(entry.provider).some(account => account.usage.status === "ok")) ?? entries[0];
  const activeMetrics = active ? active.rawMetrics : [];
  const activeCodexProviders = useMemo(() => active?.codex
    ? compactCodexPoolTypes(active.provider).map(type => ({ id: type.id, provider: { ...active.provider, accounts: [...type.accounts] } }))
    : [], [active]);
  const activeOrderedAccounts = useMemo(() => {
    if (view !== "accounts" || !active) return [];
    const accounts = active.codex ? active.provider.accounts : [...active.provider.accounts, ...active.unassignedAccounts];
    return accounts.length > 0
      ? orderAccountsByReset(accounts.filter(account => !hideFailures || account.usage.status === "ok" || Boolean(account.lastKnown)), now)
      : [];
  }, [view, active, hideFailures, now]);
  return <section ref={panelRef} className="limits-panel limits-compact" aria-label="账户额度精简版">
    <header className="limits-compact-head">
      <span className="limits-compact-brand"><QuotaMark /><strong>账户额度</strong></span>
      <button type="button" className="limits-compact-action" aria-label="刷新精简额度" title="刷新额度" disabled={loading} onClick={() => void refresh({ force: true })}><PanelIcon name="refresh" spinning={loading} /></button>
      <details className="limits-compact-settings">
        <summary aria-label="额度显示设置" title="显示设置"><PanelIcon name="settings" /></summary>
        <div className="limits-compact-options">
          <label><input type="checkbox" checked={hideFailures} onChange={event => setHideFailures(event.target.checked)} />隐藏失败</label>
          <ReminderCheckbox />
          <span>按池汇总，已用 80% / 95% 时提醒</span>
        </div>
      </details>
      <button type="button" className="limits-compact-action" aria-label="完整页面" title="打开完整页面" onClick={() => { navigate.toPluginPanel("account-limits"); dismiss(); }}><PanelIcon name="open" /></button>
      <button type="button" className="limits-compact-action" aria-label="收起账户额度" title="收起" onClick={dismiss}><PanelIcon name="collapse" /></button>
    </header>
    {error && <p role="alert" className="limits-alert">{error}</p>}
    <div className="limits-compact-controls" aria-label="小窗显示设置">
      <div className="limits-segments" role="group" aria-label="小窗额度模式">
        <button type="button" className="limits-segment" aria-label="小窗：已用" aria-pressed={mode === "used"} onClick={() => setMode("used")}>已用</button>
        <button type="button" className="limits-segment" aria-label="小窗：剩余" aria-pressed={mode === "remaining"} onClick={() => setMode("remaining")}>剩余</button>
      </div>
      <label className="limits-preference"><input type="checkbox" checked={view === "accounts"}
        onChange={event => setView(event.target.checked ? "accounts" : "pool")} />显示账号详情</label>
    </div>
    {entries.length > 0 && <div className="limits-compact-services" aria-label="额度服务">
      {entries.map(entry => {
        const { codex, unknown } = entry;
        const metrics = entry.rawMetrics.map(metric => ({ ...metric,
          percent: metric.usedPercent === null ? null : formatQuotaPercent(mode === "used" ? metric.usedPercent : 100 - metric.usedPercent, 1),
          tone: metric.partial ? "unknown" : quotaTone(metric.usedPercent, metric.pace),
        }));
        const metricValue = (metric: typeof metrics[number]) => {
          const value = metric.percent === null ? (metric.partial ? "未获取" : "—") : `${metric.percent}%`;
          if (!metric.partial) return value;
          return `${value}${metric.percent === null ? "" : "*"} · ${metric.reportingAccounts}/${metric.totalAccounts}`;
        };
        const summary = metrics.map(metric => `${metrics.length === 1 ? metric.fullLabel : metric.label}${metric.percent === null ? " —" : `${mode === "used" ? "已用" : "剩余"} ${metric.percent}%${metric.partial ? "*" : ""}`}`).join("，");
        const detail = metrics.map(metric => {
          const advice = metric.pace ? weeklyPaceAdvice(metric.pace) : null;
          return `${metric.fullLabel}${advice ? ` · ${advice.label}${advice.prioritize ? `（${advice.reason}）` : ""}` : ""} · ${metric.detail}`;
        }).join("；");
        const overview = metrics.length > 2 || (metrics.length > 1 && metrics.some(metric => metric.partial));
        return <button type="button" key={entry.key} className="limits-compact-service" data-overview={overview || undefined} data-tone={metrics.length === 1 ? metrics[0]!.tone : "normal"} aria-pressed={entry.key === active?.key}
          aria-label={entry.name}
          title={`${entry.machine.displayName} · ${sourceNames[entry.machine.source ?? "cliproxy"]}${unknown ? ` · ${unknown} 个账号额度未获取，套餐未知，不分摊到已知套餐` : ""}${summary ? ` · ${summary}（池汇总，各项分别统计） · ${detail}` : ""}`}
          onClick={() => setSelected(entry.key)}><span className="limits-compact-service-identity"><span className="limits-compact-service-heading"><ProviderMark id={entry.provider.id} name={entry.provider.displayName} /><span className="limits-compact-service-name">{entry.tier === "套餐未识别" ? "未标套餐" : entry.tier ?? entry.service}</span></span><span className="limits-compact-service-subtitle">{codex ? `${entry.accountCount} 个账号${unknown ? ` · ${unknown} 个未获取` : ""}` : entry.tier ? entry.service : "额度"}</span></span>{metrics.length > 1 || codex ? <span className="limits-compact-service-metrics">{metrics.map(metric => <span key={metric.key} className="limits-compact-service-metric" data-tone={metric.tone}><span>{metric.label === "C/G周" ? "C/GPT" : metric.label}</span><strong className={metrics.length === 1 ? "limits-compact-service-value" : undefined}>{metricValue(metric)}</strong></span>)}</span> : <span className="limits-compact-service-value">{metrics[0] ? metricValue(metrics[0]) : "—"}</span>}</button>;
      })}
    </div>}
    <div className="limits-compact-body">
      {active ? <>
        {active.machine.error && <p role="alert" className="limits-alert">{active.machine.error}</p>}
        {active.machine.status === "disconnected" ? <p className="limits-empty">此机器未连接，无法读取额度。</p> : <>
          <div className="limits-compact-context"><span title={`${sourceNames[active.machine.source ?? "cliproxy"]} · ${active.machine.displayName}`}>{sourceNames[active.machine.source ?? "cliproxy"]}</span><span>{mode === "used" ? "已用额度" : "剩余额度"} · {view === "accounts" ? "池 · 账号详情" : "池"}</span></div>
          {activeMetrics.filter(metric => metric.partial).map(metric => <p key={metric.key} className="limits-partial-note" role="note">
            {incompleteQuotaMessage(metric.reportingAccounts, metric.totalAccounts, metric.failedAccounts, metric.unavailableAccounts)}
          </p>)}
          {active.codex ? <>
            {active.unknown > 0 && <p className="limits-partial-note" role="note">
              {active.unknown} 个账号额度未获取，套餐未知，单独保留，不计入已知套餐汇总。
            </p>}
            {activeCodexProviders.map(entry => <PoolUsage key={entry.id}
              provider={entry.provider} now={now} mode={mode} />)}
          </> : <>{active.unassignedAccounts.length > 0 && <UnknownAccounts accounts={active.unassignedAccounts} now={now} />}<PoolUsage provider={active.provider} now={now} mode={mode} unassigned={active.unassigned} queryFailures={active.queryFailures} /></>}
          {view === "accounts" && <section className="limits-account-details" aria-label="账号详情"><h3>账号详情</h3>{active.provider.accounts.length ? activeOrderedAccounts.map(account => <section key={account.key} className="limits-compact-account" aria-label={`${account.label} 的额度`}>
            <div className="limits-compact-identity"><h3 title={account.label}>{account.label}</h3>{account.usage.status === "ok" && account.usage.planLabel && <span title={account.usage.planLabel}>{account.usage.planLabel}</span>}</div>
            {account.usage.status === "ok" ? account.usage.windows.length ? <QuotaWindows providerId={active.provider.id} windows={accountWindows(account, now, active.provider.updatedAt).map(window => ({ ...window, displayLabel: shortWindowLabel(window.label) === "周" ? "周额度" : undefined }))} now={now} mode={mode} /> : <p className="limits-message">未报告额度窗口。</p>
              : <><UnknownAccounts accounts={[account]} now={now} /><Usage providerId={active.provider.id} usage={account.usage} now={now} mode={mode} /></>}
          </section>) : <AccountUsage provider={active.provider} now={now} mode={mode} hideFailures={hideFailures} />}</section>}
          <ModelLimitNote provider={active.provider} />
        </>}
      </> : <p className="limits-empty">{loading ? "正在读取额度…" : rawSnapshot?.machines.length ? "暂无可显示的额度，可关闭隐藏失败查看详情。" : "暂无已接入的额度来源。"}</p>}
      {!hideFailures && snapshot?.machines.filter(machine => machine.providers.length === 0 && machine.error).map(machine => <p key={`${machine.source}:${machine.id}`} className="limits-alert">{machine.displayName}：{machine.error}</p>)}
    </div>
  </section>;
}

function ReminderCheckbox({ full = false }: { full?: boolean }) {
  const pluginId = experimental_usePluginId();
  const sdk = useSdk();
  const { values } = useSettings();
  const [saving, setSaving] = useState(false);

  async function save(reminders: boolean) {
    setSaving(true);
    try {
      await sdk.plugins.updateSettings({ pluginId, values: { reminders } });
    } catch {
      toast.error("无法保存资源池提醒设置");
    } finally {
      setSaving(false);
    }
  }

  return <label className={full ? "limits-preference" : undefined}>
    <input type="checkbox" checked={values?.reminders === true} disabled={!values || saving}
      onChange={event => void save(event.target.checked)} />
    {full ? "资源池提醒（已用 80% / 95%）" : "资源池提醒"}
  </label>;
}

function QuotaMonitor({ store }: { store: QuotaUiStore }) {
  const { snapshot, refresh } = useQuotaData(store);
  const { values } = useSettings();
  const reminders = values?.reminders === true;
  const [track] = useState(() => {
    try { return createQuotaAlertTracker(window.localStorage); }
    catch { return createQuotaAlertTracker(); }
  });
  useEffect(() => {
    if (!snapshot || !reminders) return;
    const alerts = track(visibleQuota(snapshot, false, values?.hideFreeAccounts === true)!);
    for (const alert of alerts) toast.warning(alert.title, { id: `account-limits:${alert.key}`, duration: 8_000, position: "top-right" });
  }, [snapshot, reminders, track, values?.hideFreeAccounts]);
  useEffect(() => {
    let lastRead = Date.now();
    let disposed = false;
    const update = () => {
      if (disposed || document.visibilityState === "hidden" || Date.now() - lastRead < 5 * 60_000) return;
      lastRead = Date.now();
      void refresh().catch(() => { /* The shared store renders the read error. */ });
    };
    const timer = setInterval(update, 60_000);
    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);
    return () => { disposed = true; clearInterval(timer); window.removeEventListener("focus", update); document.removeEventListener("visibilitychange", update); };
  }, [refresh]);
  return null;
}

export default definePluginApp(app => {
  // Provider Usage resolves these marks by resource providerId, including IDs
  // without an executable agent provider. Keep them scoped to Cliproxy.
  app.slots.experimental_providerIcon({ providerKind: "agent", providerId: "cliproxy-xai", icon: GrokIcon });
  app.slots.experimental_providerIcon({ providerKind: "agent", providerId: "cliproxy-antigravity", icon: AntigravityIcon });
  const store = createQuotaUiStore();
  app.experimental_sidebarFooter.register({
    kind: "disclosure", id: "quota", label: "账户额度", icon: "account-limits/quota",
    component: ({ dismiss }) => <CompactQuota store={store} dismiss={dismiss} />,
  });
  app.slots.experimental_appOverlay({ id: "quota-monitor", component: () => <QuotaMonitor store={store} /> });
  app.slots.navPanel({
    id: "account-limits",
    title: "账户额度",
    // 导航图标优先于插件品牌图标，与 package.json 的 bb.branding.icon 保持一致。
    icon: "account-limits/quota",
    path: "account-limits",
    component: () => <AccountLimitsPanel store={store} />,
  });
});
