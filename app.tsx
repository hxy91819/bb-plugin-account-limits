import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef, type CSSProperties } from "react";
import { DndContext, MouseSensor, TouchSensor, pointerWithin, useDraggable, useDroppable, useSensor, useSensors } from "@dnd-kit/core";
import { toast } from "sonner";
import { definePluginApp, experimental_Icon as BbIcon, experimental_usePluginId, useBbNavigate, useSdk, useSettings } from "@get-bb/plugin-sdk/app";
import type { AccountLimitsPanelSnapshot, FableWeekly, QuotaAccount, ProviderSnapshot, QuotaSourceId } from "./contract.js";
import { aggregateCliproxyPool, groupAccountPools, isClaudeProvider, isFableWeek, normalizeCliproxyWindow, orderQuotaWindows, type PoolWindow } from "./pool.js";
import { AntigravityIcon, GrokIcon, ProviderBrandIcon, providerBrand } from "./provider-icons.js";
import { createQuotaUiStore, createQuotaAlertTracker, visibleQuota, quotaProviderRefreshInput, compactServiceSummaries, compactServiceTypes, isCodexQuotaProvider, orderAccountsByReset, weeklyPaceAdvice, formatQuotaPercent, quotaWindowDisplayLabel, quotaWindowPeriod, partialPoolPace, incompleteQuotaMessage, providerAccounts, type QuotaUiStore } from "./quota-presentation.js";
import { useServiceOrder, useQuotaData, useQuotaPreference, useQuotaChoicePreference } from "./quota-ui.js";
import { panelStyles } from "./panel-styles.js";
import { buildWeeklyPace, isWeeklyBudget, type WeeklyPace } from "./weekly-pace.js";
import { buildNextWeeklyReset, type NextWeeklyReset, type ResetAccount } from "./pool-reset.js";
import { buildPoolMeterAccounts, compactReset, quotaMeter, quotaValue, type DisplayMode, type PoolMeterAccount } from "./quota-meter.js";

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
type PanelView = "accounts" | "pool";

function displayWindowLabel(window: QuotaWindow): string {
  const prefix = window.accountLabel ? `${window.accountLabel} · ` : "";
  return prefix && window.label.startsWith(prefix) ? window.label.slice(prefix.length) : window.label;
}

function shortWindowLabel(label: string): string {
  const exact: Record<string, string> = {
    "5-hour limit": "5h",
    "Five-hour limit": "5h",
    "Five Hour Limit": "5h",
    "Weekly limit": "周",
    "Weekly Limit": "周",
    "Weekly scoped limit": "专属",
    "Current limit": "当前",
    "Secondary limit": "次级",
  };
  if (exact[label]) return exact[label];
  return label
    .replaceAll("Gemini Models: ", "Gemini ")
    .replaceAll("Claude and GPT models: ", "C/GPT ")
    .replace(/\b(?:5-hour|five[- ]hour) limit\b/giu, "5h")
    .replace(/\bweekly limit\b/giu, "周")
    .replace(/\b7d\b/gu, "周")
    .replace(/(\d+)-minute limit/u, "$1m");
}

function compactErrorSummary(message: string): string {
  if (message.includes("刷新失败") && message.includes("缓存")) return "刷新失败 · 显示缓存";
  if (message.includes("缓存")) return "暂不可用 · 显示缓存";
  return "读取失败";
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

type MeterWindow = QuotaWindow & {
  detail?: string;
  displayLabel?: string;
  accounts?: readonly PoolMeterAccount[];
  pace?: WeeklyPace | null;
  pooled?: boolean;
  multiAccount?: boolean;
  nextReset?: NextWeeklyReset;
  partial?: boolean;
  stale?: boolean;
  reportingAccounts?: number;
  totalAccounts?: number;
};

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

function recoveryNumber(value: number): string {
  return formatQuotaPercent(value, 1);
}

type Meter = ReturnType<typeof quotaMeter>;

function QuotaTrack({ meter, label, valueText, description, title, highlightedKeys, onHighlight }: {
  meter: Meter; label: string; valueText?: string; description?: string; title?: string;
  highlightedKeys?: readonly string[] | null;
  onHighlight?: (keys: readonly string[] | null) => void;
}) {
  const { percent, segments } = meter;
  const hiSet = highlightedKeys?.length ? new Set(highlightedKeys) : null;
  return <div className={`limits-meter-track${segments ? " limits-meter-track--segmented" : ""}`} role="progressbar"
    aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
    aria-valuetext={valueText} aria-description={description} title={title}>
    {segments
      ? segments.map(segment => {
        const highlighted = hiSet ? hiSet.has(segment.key) : false;
        const dimmed = hiSet ? !highlighted : false;
        return <span key={segment.key} className="limits-meter-segment" aria-hidden="true" title={segment.title}
          data-highlighted={highlighted || undefined} data-dimmed={dimmed || undefined}
          onMouseEnter={onHighlight ? () => onHighlight([segment.key]) : undefined}
          onMouseLeave={onHighlight ? () => onHighlight(null) : undefined}
          style={{ width: `${segment.percent}%`, "--segment-strength": `${segment.strength}%` } as CSSProperties} />;
      })
      : <div className="limits-meter-fill" style={{ width: `${percent}%` }} />}
  </div>;
}

function NextRecoveryRow({ recovery, label = "预计恢复周额度", prefix = "最近恢复", star = false, onHighlight }: {
  recovery: NonNullable<Meter["nextRecovery"]>; label?: string; prefix?: string; star?: boolean;
  onHighlight?: (keys: readonly string[] | null) => void;
}) {
  const gainText = recovery.gainPercent > 0 ? `+${recovery.gainFormatted}%${star ? "*" : ""}` : "已满额";
  return <div className="limits-next-recovery" role="group" aria-label={label} aria-description={recovery.detail} title={recovery.detail}
    onMouseEnter={onHighlight && recovery.accountKeys.length ? () => onHighlight(recovery.accountKeys) : undefined}
    onMouseLeave={onHighlight && recovery.accountKeys.length ? () => onHighlight(null) : undefined}>
    <span className="limits-next-recovery-time">{prefix}：<strong>{recovery.timeText}</strong></span>
    <span className="limits-next-recovery-gain" data-empty={recovery.gainPercent <= 0 || undefined}>{gainText}</span>
  </div>;
}

function PanelIcon({ name, spinning = false }: { name: "refresh" | "accounts" | "pool" | "layers" | "settings" | "open" | "collapse"; spinning?: boolean }) {
  if (name === "refresh") return <BbIcon name="RotateCcw" className={`limits-icon${spinning ? " limits-icon--spin" : ""}`} aria-hidden="true" />;
  const paths = {
    accounts: <><circle cx="9" cy="8" r="3" /><path d="M3 21v-3a6 6 0 0 1 12 0v3M16 5a3 3 0 0 1 0 6M18 15a5 5 0 0 1 3 4v2" /></>,
    pool: <><path d="m12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5" /></>,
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

function resetAccountLabel(account: ResetAccount, mode: DisplayMode = "remaining"): string {
  if (account.state === "unknown") return "余量待确认";
  if (account.state === "exhausted") return "周额已用尽";
  const value = mode === "used" ? 100 - account.remainingPercent! : account.remainingPercent!;
  const prefix = mode === "used" ? "周已用" : "周剩";
  return `${prefix} ${recoveryNumber(value)}%${account.state === "blocked" ? "，5h 暂受限" : ""}`;
}

function NextReset({ summary, now, single, mode = "remaining", omitTime = false }: { summary: NextWeeklyReset; now: number; single: boolean; mode?: DisplayMode; omitTime?: boolean }) {
  const prefix = summary.unknownAccounts > 0 ? "最近已知重置" : "最近重置";
  if (summary.resetsAt === null) return <p className="limits-reset limits-next-reset">最近重置时间未知</p>;
  const countdown = compactReset(summary.resetsAt, now).replace(/^还剩 /u, "").replace(/重置$/u, "").replaceAll(" ", "");
  const counts = { available: 0, exhausted: 0, blocked: 0, unknown: 0 };
  for (const account of summary.accounts) counts[account.state] += 1;
  const states = summary.accounts.length === 1 ? [resetAccountLabel(summary.accounts[0]!, mode)] : [
    counts.available > 0 ? `${counts.available} 有余量` : "",
    counts.exhausted > 0 ? `${counts.exhausted} 已耗尽` : "",
    counts.blocked > 0 ? `${counts.blocked} 5h 暂受限` : "",
    counts.unknown > 0 ? `${counts.unknown} 待确认` : "",
  ].filter(Boolean);
  const prioritize = summary.accounts.some(account => account.prioritize);
  const details = summary.accounts.map(account => `${account.label}：${resetAccountLabel(account, mode)}${account.prioritize ? "，建议先用" : ""}${account.state === "unknown" ? `（${account.reason}）` : ""}`).join("；")
    + (summary.unknownAccounts > 0 ? `；另有 ${summary.unknownAccounts} 个账号的周窗口或重置时间未知。` : "");
  return <div className="limits-reset limits-next-reset" role="note" aria-label={`${prefix}账号：${countdown}。${details}`} title={details}>
    {!omitTime && <span className="limits-next-reset-time">{prefix}：{countdown}</span>}
    {!single && <>
      {!omitTime && <span className="limits-next-reset-divider" aria-hidden="true"> · </span>}
      <span className="limits-next-reset-count">{summary.accounts.length} 个账号 · </span>
      <span className="limits-next-reset-state" data-state={counts.unknown === summary.accounts.length ? "unknown" : counts.exhausted === summary.accounts.length ? "exhausted" : "available"}>{states.map((state, index) => <span key={state} className={states.length > 1 ? "limits-next-reset-category" : undefined}>{state}{index < states.length - 1 ? "、" : ""}</span>)}</span>
    </>}
    {prioritize && <span className="limits-next-reset-priority">建议先用</span>}
  </div>;
}

type QuotaIconName = "Gemini 周额度" | "Claude / GPT 周额度" | "套餐额度" | "按量预算";

function quotaIconName(label: string): QuotaIconName | null {
  switch (label) {
    case "Gem周": return "Gemini 周额度";
    case "C/G周": return "Claude / GPT 周额度";
    case "套餐": return "套餐额度";
    case "按量": return "按量预算";
    default: return null;
  }
}

function QuotaIcon({ name }: { name: QuotaIconName }) {
  return <span className="limits-quota-icon" role="img" aria-label={name}>
    {name === "Gemini 周额度" ? <ProviderBrandIcon brand="gemini" />
      : name === "Claude / GPT 周额度" ? <><ProviderBrandIcon brand="claude" /><ProviderBrandIcon brand="openai" /></>
      : <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {name === "套餐额度"
          ? <><rect x="2" y="4" width="20" height="16" rx="3" /><path d="M2 9h20M6 15h4" /></>
          : <><path d="M3 19a10 10 0 1 1 18 0H3Z" /><path d="m12 15 5-6" /><circle cx="12" cy="15" r="1" /></>}
      </svg>}
  </span>;
}

function MeterLabel({ label, displayLabel }: { label: string; displayLabel?: string }) {
  const period = quotaWindowPeriod(label);
  const family = period?.period === "7d" ? quotaIconName(`${period.family}周`) : null;
  const budget = displayLabel === "套餐额度" || displayLabel === "按量预算" ? displayLabel : null;
  const icon = family ?? budget;
  return <span className="limits-meter-label" title={icon ?? displayLabel ?? shortWindowLabel(label)}>
    {icon && <QuotaIcon name={icon} />}{family ? "周" : displayLabel ?? shortWindowLabel(label)}
  </span>;
}

function WindowMeter({ window, now, mode }: { window: MeterWindow; now: number; mode: DisplayMode }) {
  const [highlightedKeys, setHighlightedKeys] = useState<readonly string[] | null>(null);
  const label = displayWindowLabel(window);
  const meter = quotaMeter(window, { mode, precision: window.pooled ? 1 : 0, now, showRecovery: Boolean(window.multiAccount && window.nextReset) });
  const { remaining, formatted, modeLabel, nextRecovery } = meter;
  const reset = compactReset(window.resetsAt, now);
  const depleted = remaining <= 10;
  const star = Boolean(window.partial || window.stale);
  const advice = window.pace ? window.pooled ? weeklyPaceAdvice(window.pace) : { ...window.pace, prioritize: false } : null;
  const next = window.nextReset;
  const sameNext = Boolean(nextRecovery && next?.resetsAt === nextRecovery.resetsAt);
  const showNext = next && (!sameNext || !window.multiAccount
    || next.accounts.length > 0 || next.accounts.some(account => account.prioritize || account.state === "blocked"));
  return <li className="limits-meter" data-pace={window.pace?.level} data-tone={meter.tone} data-depleted={!window.partial && depleted || undefined} data-warning={!window.partial && remaining <= 20 && !depleted || undefined}>
    <div className="limits-meter-heading">
      <div className="limits-meter-title">
        <MeterLabel label={label} displayLabel={window.displayLabel} />
        {advice && <span className="limits-pace" data-level={advice.level} role="note"
          aria-label={`周额度建议：${advice.label}。${window.pooled && !advice.prioritize ? "整池节奏。" : ""}${advice.reason}`} title={advice.reason}>{advice.label}</span>}
        {window.partial && window.reportingAccounts !== undefined && window.totalAccounts !== undefined && <span className="limits-pool-count">覆盖 {window.reportingAccounts}/{window.totalAccounts}</span>}
      </div>
      <span className="limits-meter-number">{formatted}%{star && <span className="limits-stale-star" title={window.stale ? "含查询失败账号，沿用上次额度" : "仅统计已返回账号"}>*</span>}</span>
    </div>
    <QuotaTrack meter={meter} label={`${window.partial ? "已获取账号的 " : ""}${label} ${modeLabel}额度`}
      valueText={window.partial ? `仅已获取账号${modeLabel} ${formatted}%；其余额度未知` : undefined} title={`${label} · ${reset}`}
      highlightedKeys={highlightedKeys} onHighlight={meter.segments ? setHighlightedKeys : undefined} />
    {nextRecovery && <NextRecoveryRow recovery={nextRecovery} label="预计恢复周额度"
      prefix={window.nextReset?.unknownAccounts ? "最近已知恢复" : "最近恢复"} star={star}
      onHighlight={meter.segments ? setHighlightedKeys : undefined} />}
    {window.nextReset
      ? <>{showNext && <NextReset summary={window.nextReset} now={now} single={!window.multiAccount} mode={mode} omitTime={sameNext} />}{window.detail && <p className="limits-reset limits-pool-coverage">{window.detail}</p>}</>
      : <p className="limits-reset">{window.detail ? `${reset} · ${window.detail}` : reset}</p>}
  </li>;
}

function modelWeeklyName(label: string): string | null {
  if (isFableWeek(label)) return "Fable";
  if (/^(weekly scoped limit|scoped)$/iu.test(label)) return "专属";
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
  const { percent, formatted, remaining, modeLabel } = quotaValue(window, mode, window.pooled ? 1 : 0);
  const label = displayWindowLabel(window);
  const model = modelWeeklyName(window.label);
  return <li className={`limits-secondary limits-${kind}`} data-exhausted={kind === "session" && remaining === 0 || undefined} title={window.detail}>
    <span className="limits-secondary-arrow" aria-hidden="true">↳</span>
    <div className="limits-secondary-content">
      <span className={`limits-secondary-heading limits-${kind}-heading`}>
        <span className={`limits-${kind}-label`}>{kind === "session" ? "5h" : `${model} 周上限`}</span>
        <span className={`limits-${kind}-value`} data-depleted={kind === "cap" && remaining <= 10 || undefined} role="progressbar"
          aria-label={`${label} ${modeLabel}额度`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
          aria-valuetext={kind === "cap" ? `${modeLabel} ${formatted}%，以 ${model} 自身周上限计算` : undefined}>
          <span className={`limits-${kind}-mode`}>{modeLabel}</span> {formatted}%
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
  const claude = isClaudeProvider(providerId);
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
        {!family && modelWindows.length > 0 && <div role="group" aria-label="模型周上限" title="模型用量同时计入总周额度，百分比不可相加" className="limits-caps">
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

function FableMeter({ estimate, now, mode }: { estimate: FableWeekly; now: number; mode: DisplayMode }) {
  const { remainingPercent, reportingAccounts, totalAccounts, accountsWithRemaining } = estimate;
  const partial = reportingAccounts < totalAccounts;
  const usedPercent = 100 - remainingPercent;
  const meter = quotaMeter({ usedPercent, partial, recoverySteps: estimate.recovery?.steps }, { mode, precision: 1, now, showRecovery: true });
  const { formatted } = meter;
  const label = `Fable 周${meter.modeLabel}`;
  const detail = `已用包含其他模型消耗总周额度后无法再用于 Fable 的部分。覆盖 ${reportingAccounts}/${totalAccounts}，其中 ${accountsWithRemaining} 个账号有余量。未计入 5h 限制或额外付费额度。`;
  if (Date.parse(estimate.validUntil) <= now) return <p className="limits-reset">Fable 周额度待刷新</p>;
  return <div className="limits-meter limits-fable" data-tone={meter.tone} title={detail}>
    <div className="limits-meter-heading">
      <span className="limits-meter-title">
        <span className="limits-meter-label">{label}</span>
        {partial && <span className="limits-pool-count">覆盖 {reportingAccounts}/{totalAccounts}</span>}
      </span>
      <span className="limits-meter-number">≈{formatted}%{partial && <span className="limits-stale-star">*</span>}</span>
    </div>
    <QuotaTrack meter={meter} label={label}
      valueText={`约 ${formatted}%，覆盖 ${reportingAccounts}/${totalAccounts}`} description={detail} />
    {meter.nextRecovery && <NextRecoveryRow recovery={meter.nextRecovery} label="预计恢复 Fable 周额度" star={partial} />}
  </div>;
}

function PoolUsage({ provider, now, mode, view, showFailures, unassigned = 0, queryFailures = 0 }: { provider: PanelProvider; now: number; mode: DisplayMode; view: PanelView; showFailures: boolean; unassigned?: number; queryFailures?: number }) {
  const accounts = useMemo(() => providerAccounts(provider), [provider]);
  const groups = useMemo(() => groupAccountPools(provider.id, accounts), [provider.id, accounts]);
  const single = accounts.length === 1;
  if (single && view === "accounts") {
    return <>
      {provider.fableWeekly && <FableMeter estimate={provider.fableWeekly} now={now} mode={mode} />}
      <UnknownAccounts accounts={accounts} now={now} mode={mode} showFailures={false} />
    </>;
  }
  return <div className="limits-pools">
    {groups.map(group => {
      const hasStale = group.accounts.some(account => Boolean(account.staleError));
      return <section key={group.id}
        className="limits-pool"
        data-stale={hasStale || undefined}
        aria-label={!single && group.label ? `${group.label} 的池额度` : undefined}>
        {!single && <h3 className="limits-pool-label" title={group.note}><PanelIcon name="pool" />{group.label ?? "资源池"}<span className="limits-pool-count">{group.accounts.length} 个账号汇总</span>{group.estimated && <span>含估算</span>}{hasStale && <span>含上次缓存*</span>}</h3>}
        <PoolGroupUsage fableWeekly={provider.fableWeekly} providerId={provider.id} accounts={group.accounts} providerUsage={provider.usage} updatedAt={provider.updatedAt} now={now} mode={mode} queryFailures={queryFailures} unassigned={unassigned} />
        <UnknownAccounts accounts={group.accounts} now={now} mode={mode} showFailures={showFailures} />
      </section>;
    })}
  </div>;
}

function PoolGroupUsage({ providerId, fableWeekly, accounts, providerUsage, updatedAt, now, mode, unassigned = 0, queryFailures = 0, coverageAccounts = accounts }: {
  fableWeekly?: FableWeekly;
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
      const meterAccounts = buildPoolMeterAccounts(accounts, window.id, now);
      const stale = meterAccounts.some(account => account.stale);
      return {
        accountLabel: null, label: window.label, usedPercent: window.usedPercent, resetsAt: window.resetsAt,
        detail: poolWindowDetail(window, totalCount, failedAccounts, unavailableAccounts),
        partial, stale,
        reportingAccounts: window.accounts,
        totalAccounts: totalCount,
        pooled: true, multiAccount: totalCount > 1,
        accounts: meterAccounts,
        nextReset: weekly ? buildNextWeeklyReset(accounts, window.id, now, updatedAt) : undefined,
        pace: weekly ? (partial ? partialPoolPace(failedAccounts) : buildWeeklyPace(accounts, window.id, now, updatedAt)) : null,
      };
    });
    return { pool, windows };
  }, [accounts, coverageAccounts, now, providerId, queryFailures, unassigned, updatedAt]);
  if (computed.pool.status !== "ok") {
    const message = accounts.length === 0 && providerUsage.status === "error" ? providerUsage.message : computed.pool.message;
    return <p className="limits-message limits-message--error">{message}</p>;
  }
  if (!computed.windows || computed.windows.length === 0) return <p className="limits-message">未报告额度窗口。</p>;
  const windows = fableWeekly ? computed.windows.filter(window => !isFableWeek(window.label)) : computed.windows;
  return <>
    <QuotaWindows providerId={providerId} windows={windows} now={now} mode={mode} />
    {fableWeekly && <FableMeter estimate={fableWeekly} now={now} mode={mode} />}
  </>;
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

function accountFailureReason(account: PanelProvider["accounts"][number]): string {
  if (account.staleError) return "查询失败 · 沿用上次额度";
  if (account.usage.status === "error") return "查询失败";
  if (account.usage.status === "expired") return "登录已过期";
  if (account.usage.status === "unauthenticated") return "尚未登录";
  return "所需组件未安装";
}

function unknownAccountsSummary(accounts: readonly PanelProvider["accounts"][number][]): string {
  const count = accounts.length;
  if (accounts.every(account => Boolean(account.staleError))) return `${count} 个账号查询失败 · 沿用上次额度`;
  if (accounts.every(account => !account.staleError && account.usage.status === "error")) return `${count} 个账号查询失败`;
  if (accounts.every(account => !account.staleError && account.usage.status === "expired")) return `${count} 个账号登录已过期`;
  if (accounts.every(account => !account.staleError && account.usage.status === "unauthenticated")) return `${count} 个账号尚未登录`;
  if (accounts.every(account => !account.staleError && account.usage.status === "not_installed")) return `${count} 个账号所需组件未安装`;
  return `${count} 个账号未获取当前额度`;
}

function formatShortTimestamp(iso: string, now: number): string {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  const date = new Date(parsed);
  const current = new Date(now);
  const pad = (value: number) => String(value).padStart(2, "0");
  const mdhm = `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return date.getFullYear() === current.getFullYear() ? mdhm : `${date.getFullYear()}/${mdhm}`;
}

function UnknownAccounts({ accounts, now, mode, showFailures }: { showFailures: boolean; accounts: readonly PanelProvider["accounts"][number][]; now: number; mode: DisplayMode }) {
  const missing = accounts.filter(account => account.staleError || account.usage.status !== "ok" && (showFailures || account.lastKnown));
  if (!missing.length) return null;
  const hasHistory = missing.some(account => !account.staleError && Boolean(account.lastKnown?.usage.windows.length));
  return <details className="limits-unknown-accounts">
    <summary className="limits-unknown-summary">
      <span className="limits-unknown-chevron" aria-hidden="true">›</span>
      <span className="limits-unknown-summary-text">{unknownAccountsSummary(missing)}</span>
      <span className="limits-unknown-hint">{hasHistory ? "上次额度" : "详情"}</span>
    </summary>
    <div className="limits-unknown-list">
      {missing.map(account => {
        const updatedFull = account.lastKnown ? new Date(account.lastKnown.updatedAt).toLocaleString() : null;
        const updatedShort = account.lastKnown ? formatShortTimestamp(account.lastKnown.updatedAt, now) : null;
        return <div key={account.key} className="limits-unknown-item">
          <div className="limits-unknown-item-head">
            <span className="limits-unknown-account" title={account.label}>{account.label}</span>
            <span className="limits-unknown-status" title={account.staleError || undefined}>{accountFailureReason(account)}</span>
          </div>
          {account.staleError && updatedShort && <>
            <p className="limits-unknown-meta" title={updatedFull ?? undefined}>沿用 {updatedShort} 的额度，仍计入资源池（非实时额度）</p>
            {account.lastKnown && account.lastKnown.usage.windows.length > 0 && <ul className="limits-unknown-windows">
              {account.lastKnown.usage.windows.map(window => {
                const normalized = normalizeCliproxyWindow(window.label);
                const weekly = isWeeklyBudget(window.label);
                const percent = mode === "used" ? formatQuotaPercent(window.usedPercent, 1) : formatQuotaPercent(100 - window.usedPercent, 1);
                const metric = mode === "used" ? (weekly ? "周已用" : "已用") : (weekly ? "周剩余" : "剩余");
                const overdue = Boolean(window.resetsAt && Date.parse(window.resetsAt) <= now);
                return <li key={window.id ?? normalized.id} className="limits-unknown-window">
                  <span className="limits-unknown-window-label" title={normalized.label}>{normalized.label}</span>
                  <span className="limits-unknown-window-value">
                    {metric} {percent}%
                    {overdue && <span className="limits-unknown-overdue" title="已过重置时间，额度待更新"> · 已过重置，待更新</span>}
                  </span>
                </li>;
              })}
            </ul>}
          </>}
          {!account.staleError && account.lastKnown && <>
            <p className="limits-unknown-meta" title={updatedFull ?? undefined}>上次更新 {updatedShort}（非当前额度）</p>
            {account.lastKnown.usage.windows.length > 0 && <ul className="limits-unknown-windows">
              {account.lastKnown.usage.windows.map(window => {
                const normalized = normalizeCliproxyWindow(window.label);
                const weekly = isWeeklyBudget(window.label);
                const percent = mode === "used" ? formatQuotaPercent(window.usedPercent, 1) : formatQuotaPercent(100 - window.usedPercent, 1);
                const metric = mode === "used" ? (weekly ? "周已用" : "已用") : (weekly ? "周剩余" : "剩余");
                const overdue = Boolean(window.resetsAt && Date.parse(window.resetsAt) <= now);
                return <li key={window.id ?? normalized.id} className="limits-unknown-window">
                  <span className="limits-unknown-window-label" title={normalized.label}>{normalized.label}</span>
                  <span className="limits-unknown-window-value">
                    {metric} {percent}%
                    {overdue && <span className="limits-unknown-overdue" title="已过重置时间，额度待更新"> · 已过重置，待更新</span>}
                  </span>
                </li>;
              })}
            </ul>}
          </>}
        </div>;
      })}
    </div>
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
      className="limits-account" data-stale={account.staleError ? true : undefined}>
      <div className="limits-identity">
        <span className="limits-account-index" aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>
        <div className="limits-identity-text">
          <h3 className="limits-account-name" title={account.label}>{account.label}</h3>
          <div className="limits-account-meta">
            {account.usage.status === "ok" && account.usage.planLabel && account.usage.planLabel.trim() !== account.label.trim() && <span className="limits-plan">{account.usage.planLabel}</span>}
            {account.updatedAt !== undefined && <span>{updatedLabel(account.updatedAt)}</span>}
            {account.staleError && <span title={account.staleError}>查询失败 · 沿用上次额度</span>}
          </div>
        </div>
      </div>
      {account.usage.status === "ok"
        ? account.usage.windows.length === 0
          ? <p className="limits-message">未报告额度窗口。</p>
          : <QuotaWindows providerId={provider.id} windows={accountWindows(account, now, provider.updatedAt)} now={now} mode={mode} />
        : <Usage providerId={provider.id} usage={account.usage} now={now} mode={mode} />}
    </section>)}
  </div>;
}

function accountCountLabel(planLabel: string | null): string | null {
  const match = planLabel?.match(/(\d+\/\d+)\s+accounts$/u);
  return match?.[1] ?? planLabel;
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
          <h1 className="limits-title">账户额度</h1>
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
              {provider.usage.status === "ok" && accountCountLabel(provider.usage.planLabel) && <span className="limits-provider-count">{accountCountLabel(provider.usage.planLabel)}</span>}
            </div>
            <div className="limits-provider-actions">
              <span className="limits-updated">{updatedLabel(provider.updatedAt)}</span>
              <button type="button" aria-label={`刷新 ${machine.source === "account-pool" ? "Account Pooler " : ""}${provider.displayName} 额度`} title="刷新此服务" className="limits-button limits-refresh" onClick={() => void refreshProvider(provider.id, machine.source ?? "cliproxy", machine.id)} disabled={loading}>
                <PanelIcon name="refresh" spinning={loading} />
              </button>
            </div>
          </header>
          <div className="limits-provider-body"><PoolUsage view={view} showFailures={!hideFailures && view === "pool"} provider={provider} now={now} mode={mode} />
            {view === "accounts" && <section className="limits-account-details" aria-label="账号详情"><h3>账号详情</h3><AccountUsage provider={provider} now={now} mode={mode} hideFailures={hideFailures} /></section>}</div>
        </article>)}
      </section>)}
      </SourceGroup>)}
    </div>
  </main>;
}

function compactPriority(provider: PanelProvider) {
  const brand = providerBrand(provider.id, provider.displayName);
  if (brand === "claude") return 0;
  if (brand === "antigravity") return 1;
  return isCodexQuotaProvider(provider.id) ? 2 : 3;
}

function ServiceCard({ serviceKey, sortable, ...props }: ComponentPropsWithoutRef<"button"> & { serviceKey: string; sortable: boolean }) {
  const drag = useDraggable({ id: serviceKey, disabled: !sortable });
  const drop = useDroppable({ id: serviceKey });
  const offset = drag.transform;
  return <button type="button" {...props} {...drag.listeners} aria-describedby={sortable ? drag.attributes["aria-describedby"] : undefined}
    ref={node => { drag.setNodeRef(node); drop.setNodeRef(node); }}
    data-dragging={drag.isDragging || undefined} data-target={drop.isOver && !drag.isDragging ? true : undefined}
    style={offset ? { transform: `translate3d(${offset.x}px, ${offset.y}px, 0)` } : undefined} />;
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
  const [expandedError, setExpandedError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(timer); }, []);
  const { values: displaySettings } = useSettings();
  const hideFreeAccounts = displaySettings?.hideFreeAccounts === true;
  const snapshot = useMemo(() => visibleQuota(rawSnapshot, hideFailures, hideFreeAccounts), [rawSnapshot, hideFailures, hideFreeAccounts]);
  const services = useMemo(() => snapshot?.machines.flatMap(machine => machine.providers.flatMap(provider =>
    compactServiceTypes(provider).map(type => {
      const scopedProvider = { ...provider, accounts: [...type.accounts] };
      const allAccounts = providerAccounts(scopedProvider);
      const rawMetrics = compactServiceSummaries(scopedProvider, now);
      return {
        key: JSON.stringify([machine.source, machine.id, provider.id, type.id]), machine,
        provider: scopedProvider,
        accountCount: allAccounts.length,
        rawMetrics,
        tier: type.label?.replace(/^Google AI /iu, "") ?? null,
        service: provider.displayName.replace(/^Antigravity \(AGY\)$/u, "AGY").replace(" (SDK)", "").replace(/^Gemini · /u, ""),
        name: `${provider.displayName}${type.label ? ` · ${type.label.replace(/^Google AI /iu, "")}` : ""}`,
      };
    }))).sort((a, b) => compactPriority(a.provider) - compactPriority(b.provider)) ?? [], [snapshot, now]);
  const { entries, move } = useServiceOrder(services);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 300, tolerance: 8 } }),
  );
  const active = entries.find(entry => entry.key === selected) ?? entries.find(entry => providerAccounts(entry.provider).some(account => account.usage.status === "ok")) ?? entries[0];
  function reorder(from: string, to: string) {
    if (active) setSelected(active.key);
    move(from, to);
  }
  const sourceErrors = !hideFailures && snapshot?.machines.filter(machine => machine.providers.length === 0 && machine.error).map(machine => <p key={`${machine.source}:${machine.id}`} className="limits-alert">{machine.displayName}：{machine.error}</p>);
  const panes = useMemo(() => entries.map(entry => {
    const orderedAccounts = view === "accounts"
      ? orderAccountsByReset(entry.provider.accounts.filter(account => !hideFailures || account.usage.status === "ok" || Boolean(account.lastKnown)), now)
      : [];
    const errorExpanded = expandedError === entry.key;
    return {
      key: entry.key,
      content: <>
        {entry.machine.status === "disconnected" ? <>
          {entry.machine.error && <p role="alert" className="limits-alert">{entry.machine.error}</p>}
          <p className="limits-empty">此机器未连接，无法读取额度。</p>
        </> : <>
          <div className="limits-compact-context">
            <span title={`${sourceNames[entry.machine.source ?? "cliproxy"]} · ${entry.machine.displayName}`}>{sourceNames[entry.machine.source ?? "cliproxy"]}</span>
            {entry.machine.error && <button type="button" className="limits-compact-error-toggle" aria-expanded={errorExpanded}
              aria-label={`查看错误详情：${entry.machine.error}`} title={entry.machine.error}
              onClick={() => setExpandedError(current => current === entry.key ? null : entry.key)}>
              <span>{compactErrorSummary(entry.machine.error)}</span>
              <span className="limits-compact-error-chevron" aria-hidden="true">{errorExpanded ? "▴" : "▾"}</span>
            </button>}
          </div>
          {entry.machine.error && errorExpanded && <p role="alert" className="limits-alert">{entry.machine.error}</p>}
          <PoolUsage view={view} showFailures={!hideFailures && view === "pool"} provider={entry.provider} now={now} mode={mode} />
          {view === "accounts" && <section className="limits-account-details" aria-label="账号详情"><h3>账号详情</h3>{entry.provider.accounts.length ? orderedAccounts.map(account => <section key={account.key} className="limits-compact-account" data-stale={account.staleError ? true : undefined} aria-label={`${account.label} 的额度`}>
            <div className="limits-compact-identity"><h3 title={account.label}>{account.label}</h3>{account.usage.status === "ok" && account.usage.planLabel && <span title={account.usage.planLabel}>{account.usage.planLabel}</span>}</div>
            {account.staleError && <p className="limits-message" title={account.staleError}>查询失败 · 沿用上次额度</p>}
            {account.usage.status === "ok" ? account.usage.windows.length ? <QuotaWindows providerId={entry.provider.id} windows={accountWindows(account, now, entry.provider.updatedAt).map(window => ({ ...window, displayLabel: shortWindowLabel(window.label) === "周" ? "周额度" : undefined }))} now={now} mode={mode} /> : <p className="limits-message">未报告额度窗口。</p>
              : <Usage providerId={entry.provider.id} usage={account.usage} now={now} mode={mode} />}
          </section>) : <AccountUsage provider={entry.provider} now={now} mode={mode} hideFailures={hideFailures} />}</section>}
        </>}
      </>,
    };
  }), [entries, view, hideFailures, now, mode, expandedError]);
  return <section ref={panelRef} className="limits-panel limits-compact" data-multiple={entries.length > 1 || undefined} aria-label="账户额度精简版">
    <header className="limits-compact-head">
      <span className="limits-compact-brand"><QuotaMark /><strong>账户额度</strong></span>
      <button type="button" className="limits-compact-action" aria-label="刷新精简额度" title="刷新额度" disabled={loading} onClick={() => void refresh({ force: true })}><PanelIcon name="refresh" spinning={loading} /></button>
      <details className="limits-compact-settings">
        <summary aria-label="额度显示设置" title="显示设置"><PanelIcon name="settings" /></summary>
        <div className="limits-compact-options">
          <label><input type="checkbox" checked={hideFailures} onChange={event => setHideFailures(event.target.checked)} />隐藏失败</label>
          <ReminderCheckbox />
          {entries.length > 1 && <small>长按或用鼠标拖动卡片排序</small>}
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
    {entries.length > 0 && <DndContext sensors={sensors} collisionDetection={pointerWithin}
      accessibility={{
        screenReaderInstructions: { draggable: "按 Alt 加左右方向键调整额度卡片顺序" },
        announcements: {
          onDragStart: () => "开始调整额度卡片顺序",
          onDragOver: ({ over }) => over ? `移至第 ${entries.findIndex(entry => entry.key === over.id) + 1} 位` : undefined,
          onDragEnd: ({ over }) => over ? "已放下额度卡片" : "已取消排序",
          onDragCancel: () => "已取消排序",
        },
      }}
      onDragEnd={({ active, over }) => { if (over && over.id !== active.id) reorder(String(active.id), String(over.id)); }}>
      <div className="limits-compact-services" aria-label="额度服务">
        {entries.map((entry, index) => {
          const compactPrecision: 0 | 1 = entry.rawMetrics.length > 1 ? 0 : 1;
          const metrics = entry.rawMetrics.map(metric => {
            const value = metric.usedPercent === null ? null : quotaValue({ usedPercent: metric.usedPercent, partial: metric.partial, pace: metric.pace }, mode, compactPrecision);
            return { ...metric, icon: quotaIconName(metric.label), percent: value?.formatted ?? null, tone: value?.tone ?? "unknown", modeLabel: value?.modeLabel };
          });
          const stale = entry.provider.accounts.some(account => account.staleError);
          const metricValue = (metric: typeof metrics[number]) => {
            const value = metric.percent === null ? (metric.partial ? "未获取" : "—") : `${metric.percent}%`;
            if (metric.partial) return `${value}${metric.percent === null ? "" : "*"} · ${metric.reportingAccounts}/${metric.totalAccounts}`;
            return `${value}${stale && metric.percent !== null ? "*" : ""}`;
          };
          const summary = metrics.map(metric => `${metric.icon && metric.label.endsWith("周") ? metric.icon : metrics.length === 1 ? metric.fullLabel : metric.label}${metric.percent === null ? " —" : `${metric.modeLabel} ${metric.percent}%${metric.partial || stale ? "*" : ""}`}`).join("，");
          const detail = metrics.map(metric => {
            const advice = metric.pace ? weeklyPaceAdvice(metric.pace) : null;
            return `${metric.fullLabel}${advice ? ` · ${advice.label}${advice.prioritize ? `（${advice.reason}）` : ""}` : ""} · ${metric.detail}`;
          }).join("；");
          const overview = metrics.length > 2 || (metrics.length > 1 && metrics.some(metric => metric.partial));
          const count = entry.accountCount > 1 && !metrics.some(metric => metric.partial) ? `${entry.accountCount} 个账号` : null;
          const hasIcons = metrics.some(metric => metric.icon);
          return <ServiceCard key={entry.key} serviceKey={entry.key} sortable={entries.length > 1} className="limits-compact-service" data-overview={overview || undefined} data-stale={stale || undefined} data-tone={metrics.length === 1 ? metrics[0]!.tone : "normal"} aria-pressed={entry.key === active?.key}
            aria-label={entry.name} aria-description={[count, summary, stale ? "含查询失败账号，沿用上次额度" : ""].filter(Boolean).join("，")}
            title={`${entry.name} · ${entry.machine.displayName} · ${sourceNames[entry.machine.source ?? "cliproxy"]}${summary ? ` · ${summary}${entry.accountCount > 1 ? "（池汇总，各项分别统计）" : ""} · ${detail}` : ""}`}
            aria-keyshortcuts={entries.length > 1 ? "Alt+ArrowLeft Alt+ArrowRight" : undefined}
            onKeyDown={event => {
              if (entries.length < 2 || !event.altKey || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
              event.preventDefault();
              const target = entries[index + (event.key === "ArrowLeft" ? -1 : 1)];
              if (target) reorder(entry.key, target.key);
            }}
            onClick={() => setSelected(entry.key)}>
            <span className="limits-compact-service-heading">
              <ProviderMark id={entry.provider.id} name={entry.provider.displayName} />
              <span className="limits-compact-service-name">{entry.tier ?? entry.service}</span>
              {count && <span className="limits-compact-count" title={count}>{entry.accountCount}</span>}
            </span>
            {metrics.length > 1 || hasIcons ? <span className="limits-compact-service-metrics">
              {metrics.map(metric => <span key={metric.key} className="limits-compact-service-metric" data-tone={metric.tone}
                data-icon={metric.icon ?? undefined} title={metric.icon ?? undefined}>
                {metric.icon ? <QuotaIcon name={metric.icon} /> : <span>{metric.label}</span>}
                <strong className={metrics.length === 1 ? "limits-compact-service-value" : undefined}>{metricValue(metric)}</strong>
              </span>)}
            </span> : <span className="limits-compact-service-value">{metrics[0] ? metricValue(metrics[0]) : "—"}</span>}
          </ServiceCard>;
        })}
      </div>
    </DndContext>}
    <div className="limits-compact-body">
      {panes.map(pane => <div key={pane.key} className="limits-compact-pane" aria-hidden={pane.key !== active?.key}>
        {pane.content}
        {sourceErrors}
      </div>)}
      {!active && <div className="limits-compact-pane"><p className="limits-empty">{loading ? "正在读取额度…" : rawSnapshot?.machines.length ? "暂无可显示的额度，可关闭隐藏失败查看详情。" : "暂无已接入的额度来源。"}</p>{sourceErrors}</div>}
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
    {full ? "资源池提醒（已用 80% / 95%）" : "资源池提醒 80% / 95%"}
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
