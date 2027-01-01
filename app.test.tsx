import { withBrowser } from "./browser-fixture.js";
import { panelStyles } from "./panel-styles.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { act, useLayoutEffect, useState } from "react";
import { fireEvent, within } from "@testing-library/react";
import { installTestPluginRuntime, loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { accountLimitsReadInputSchema, type AccountLimitsPanelSnapshot } from "./contract.js";
import { createQuotaReader } from "./sources.js";
import { normalizeAntigravityUsage } from "./usage.js";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });

// Existing fixtures cover an upgraded browser with account details previously selected.
function resetLegacyPreferences() {
  dom.window.localStorage.clear();
  dom.window.localStorage.setItem("account-limits.view", "accounts");
}

function paintedPercent(meter: HTMLElement, pattern: "solid" | "striped" = "solid") {
  const painted = Array.from(meter.querySelectorAll<HTMLElement>(":scope > *")).filter(segment => {
    const style = dom.window.getComputedStyle(segment);
    const striped = style.backgroundImage.includes("repeating-linear-gradient");
    return pattern === "striped" ? striped : !striped && style.background !== "rgba(0, 0, 0, 0)";
  });
  return painted.reduce((sum, segment) => sum + parseFloat(segment.style.width), 0);
}

function setAccountDetails(root: Pick<ReturnType<typeof within>, "getByRole">, show: boolean) {
  const scope = "container" in root ? within(root.container as HTMLElement) : root;
  const checkbox = scope.getByRole("checkbox", { name: "显示账号详情" }) as HTMLInputElement;
  if (checkbox.checked !== show) checkbox.click();
}

test("Claude full and compact views share one estimated weekly pool and keep account detail", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  dom.window.localStorage.setItem("account-limits.view", "pool");
  const app = await loadPluginApp(() => import("./app.js"));
  const observed = Date.now();
  const reset = (i: number) => new Date(observed + (i === 4 ? 3 : 48) * 3_600_000).toISOString();
  const plans = ["Pro", "Max 5x", "Ultra", "Ultra", "Ultra", "Ultra", "Team 5x · team_tier_1", "Team 5x · team_tier_2"];
  const usage = [100, 40, 20, 80, 100, 100, 50, 30];
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "fictional-proxy", source: "cliproxy", displayName: "Proxy", status: "connected", error: null,
    providers: [{ id: "cliproxy-claude", displayName: "Claude", updatedAt: new Date().toISOString(), usage: { status: "ok", planLabel: null, windows: [] },
      accounts: plans.map((planLabel, i) => ({ key: `account-${i}`, label: `Fictional account ${i}`, weight: 1,
        usage: { status: "ok", planLabel, windows: [
          { label: "5-hour limit", usedPercent: 100, resetsAt: null },
          { label: "Weekly limit", usedPercent: usage[i]!, resetsAt: reset(i) },
          { label: "Weekly Fable limit", usedPercent: 90, resetsAt: reset(i) },
        ] } })),
    }],
  }] };
  const read = createQuotaReader([{ id: "cliproxy", displayName: "Proxy", read: async () => snapshot }]);
  const rpc = { readAccountLimits: () => read({}) };
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
  t.after(() => { full.lifecycle.unmount(); resetLegacyPreferences(); });
  await full.findByText("Claude");
  await act(async () => { setAccountDetails(full, false); });
  const meter = full.getByRole("progressbar", { name: "7d 剩余额度" });
  assert.ok(Math.abs(Number(meter.getAttribute("aria-valuenow")) - 1900 / 56) < 0.01);
  assert.ok(full.getByTitle(/Team 按账号报告倍率 ×5 估算/u));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const compact = renderSlot(footer, { dismiss() {} }, { rpc });
  t.after(() => compact.lifecycle.unmount());
  const card = await compact.findByRole("button", { name: "Claude" });
  assert.equal(compact.container.querySelectorAll(".limits-compact-service").length, 1);
  assert.equal(card.querySelector(".limits-compact-service-value")?.textContent, "33.9%");
  const checkFable = (label: string, value: string, start: string) => {
    for (const view of [full, compact]) {
      const root = within(view.container);
      const fable = root.getByRole("progressbar", { name: label });
      assert.equal(fable.getAttribute("aria-valuetext"), `约 ${value}%，覆盖 7/7`);
      assert.equal(Number(fable.getAttribute("aria-valuenow")).toFixed(1), value);
      assert.equal(paintedPercent(fable).toFixed(1), value);
      assert.ok(root.getByText(`≈${value}%`));
      const schedule = root.getByRole("group", { name: "预计恢复 Fable 周额度" });
      assert.match(schedule.textContent!, /后 \+18\.2%$/u);
      const brace = schedule.querySelector("svg")!.parentElement!;
      assert.equal(parseFloat(brace.style.width).toFixed(1), "18.2");
      assert.equal(parseFloat(brace.style.marginLeft).toFixed(1), start);
    }
  };
  checkFable("Fable 周剩余", "6.4", "6.4");
  await act(async () => { within(compact.container).getByRole("button", { name: "小窗：已用" }).click(); });
  checkFable("Fable 周已用", "93.6", "75.5");
  await act(async () => { within(full.container).getByRole("button", { name: "剩余" }).click(); });
  checkFable("Fable 周剩余", "6.4", "6.4");
  assert.ok(within(compact.container).getByRole("heading", { name: /含估算/u }).title.match(/Team 按账号报告倍率 ×5 估算/u));
  await act(async () => { setAccountDetails(compact, true); });
  assert.equal(compact.container.querySelectorAll(".limits-compact-account").length, 8);
  assert.equal(compact.container.querySelectorAll('[aria-label="5h 短期限制"]').length, 8);
  assert.equal(snapshot.machines[0]!.providers[0]!.accounts[0]!.weight, 1);
});

test("sources fold independently, persist across mounts and absent proxies add no empty section", async t => {
  installTestPluginRuntime();
  resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const snapshot: AccountLimitsPanelSnapshot = { machines: [
    { id: "proxy", source: "cliproxy", displayName: "proxy", status: "connected", providers: [], error: null },
    { id: "pool", source: "account-pool", displayName: "pool", status: "connected", providers: [], error: null },
  ] };
  const render = () => renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  let slot = render();
  t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
  const summary = await slot.findByLabelText("CLI Proxy 来源");
  assert.equal(summary.parentElement!.hasAttribute("open"), true);
  await act(async () => { summary.click(); await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.equal(summary.parentElement!.hasAttribute("open"), false);
  assert.equal(slot.getByLabelText("BB Account Pooler 来源").parentElement!.hasAttribute("open"), true);
  assert.equal(slot.inspection.rpcCalls.length, 1);
  slot.lifecycle.unmount();
  slot = render();
  assert.equal((await slot.findByLabelText("CLI Proxy 来源")).parentElement!.hasAttribute("open"), false);
  slot.lifecycle.unmount();
  snapshot.machines = snapshot.machines.filter(machine => machine.source === "account-pool");
  slot = render();
  await slot.findByLabelText("BB Account Pooler 来源");
  assert.equal(slot.queryByLabelText("CLI Proxy 来源"), null);
});

test("周额度建议覆盖两种来源和账号/池视图，模型上限与缺总周池不冒充总周建议", async t => {
  installTestPluginRuntime();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-10-15T00:00:00Z") });
  const app = await loadPluginApp(() => import("./app.js"));
  for (const source of ["cliproxy", "account-pool"] as const) {
    resetLegacyPreferences();
    const at = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
    const make = (key: string, remaining: number | null, hours: number) => ({ key, label: key, weight: 1, updatedAt: at(0),
      usage: { status: "ok" as const, planLabel: null, windows: [
        { label: "5-hour limit", usedPercent: 20, resetsAt: at(1) },
        ...(remaining === null ? [] : [{ ...(source === "account-pool" ? { id: "weekly-all" } : {}), label: "Weekly limit", usedPercent: 100 - remaining, resetsAt: at(hours) }]),
        { label: "Weekly scoped limit", usedPercent: 100, resetsAt: at(24) },
      ] } });
    const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: source, source, displayName: source, status: "connected", error: null,
      providers: [{ id: source === "cliproxy" ? "cliproxy-claude" : "account-pool:claude-code", displayName: "Claude", updatedAt: at(0),
        usage: { status: "ok", planLabel: null, windows: [] }, accounts: [
          make("宽裕", 50, 24), make("正常", 80, 144), make("紧张", 20, 144), make("缺总周", null, 24),
        ] }, { id: "cliproxy-codex", displayName: "Codex", updatedAt: at(0), accounts: [],
          usage: { status: "ok", planLabel: null, windows: [
            { accountLabel: "旧版账号", label: "旧版账号 · Weekly limit", usedPercent: 50, resetsAt: at(24) },
          ] } }],
    }] };
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
    t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
    await slot.findByText("Claude");
    for (const [name, advice] of [["宽裕", "可多用"], ["正常", "正常用"], ["紧张", "节约用"]]) {
      const account = within(slot.getByRole("region", { name: `${name} 的额度` }));
      assert.ok(account.getByRole("note", { name: new RegExp(`^周额度建议：${advice}`, "u") }));
      assert.equal(account.getAllByRole("note").length, 1);
    }
    assert.equal(within(slot.getByRole("region", { name: "缺总周 的额度" })).queryByRole("note"), null);
    assert.ok(within(slot.getByRole("region", { name: "旧版账号 的额度" })).getByRole("note", { name: /^周额度建议：可多用/u }));
    await act(async () => { setAccountDetails(slot, false); });
    const pool = within(slot.container.querySelector(".limits-pool")!);
    assert.ok(pool.getByRole("note", { name: /^周额度建议：数据不完整/u }));
    await act(async () => { slot.getByRole("button", { name: "已用（Used）" }).click(); });
    assert.ok(pool.getByRole("note", { name: /^周额度建议：数据不完整/u }));
    assert.equal(slot.inspection.rpcCalls.length, 1);
    slot.lifecycle.unmount();
  }
});

test("两种来源的池恢复分段直接显示时间和增量，切换模式或跨过重置时间不增加实际余量和请求", async t => {
  installTestPluginRuntime();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-10-15T00:00:00Z") });
  const app = await loadPluginApp(() => import("./app.js"));
  for (const source of ["cliproxy", "account-pool"] as const) {
    resetLegacyPreferences();
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const make = (key: string, weight: number, weekly: number | null, reset: string) => ({ key, label: key, weight,
      usage: { status: "ok" as const, planLabel: null, windows: [
        { ...(source === "account-pool" ? { id: "session" } : {}), label: "5-hour limit", usedPercent: 50, resetsAt: at(3_600_000) },
        ...(weekly === null ? [] : [{ ...(source === "account-pool" ? { id: "weekly-all" } : {}), label: "Weekly limit", usedPercent: weekly, resetsAt: reset }]),
        { ...(source === "account-pool" ? { id: "model-fable" } : {}), label: "Weekly scoped limit", usedPercent: 50, resetsAt: at(7_200_000) },
      ] } });
    const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: source, source, displayName: source, status: "connected", error: null,
      providers: [{ id: source === "cliproxy" ? "cliproxy-claude" : "account-pool:claude-code", displayName: "Claude", updatedAt: at(0),
        usage: { status: "ok", planLabel: null, windows: [] }, accounts: [
          make("soon", 2, 100, at(30_000)), make("later", 1, 40, at(10_800_000)),
        ] }],
    }] };
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
    t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
    await slot.findByText("Claude");
    assert.equal(slot.queryByRole("button", { name: /恢复计划/u }), null);
    await act(async () => { setAccountDetails(slot, false); });
    const group = within(slot.container.querySelector(".limits-pool")!);
    const weekly = () => group.getByRole("progressbar", { name: /^(7d) (剩余|已用)额度$/u });
    assert.equal(weekly().getAttribute("aria-valuenow"), "20");
    assert.equal(slot.queryByRole("button", { name: /恢复计划/u }), null);
    assert.equal(slot.queryByRole("dialog", { hidden: true }), null);
    assert.ok(group.getByTitle(/预计恢复 66.7 个百分点 · 预计剩余 86.7%/u));
    assert.ok(group.getByTitle(/预计恢复 13.3 个百分点 · 预计剩余 100%/u));
    // Forecast batches sit inside one shared surface, so scale them back to the whole track.
    const widths = () => Array.from(weekly().querySelectorAll<HTMLElement>("[title]"), segment => {
      const parent = segment.parentElement!;
      const share = parent === weekly() ? 1 : parseFloat(parent.style.width) / 100;
      return Number((parseFloat(segment.style.width) * share).toFixed(1));
    });
    assert.deepEqual(widths(), [20, 66.7, 13.3]);
    assert.equal(paintedPercent(weekly()), 20);
    assert.equal(paintedPercent(weekly(), "striped").toFixed(1), "80.0");
    const schedule = group.getByRole("group", { name: "预计恢复周额度" });
    assert.equal(schedule.textContent, "24h 内 +80%");
    const brace = schedule.querySelector("svg")!.parentElement!;
    assert.equal(brace.style.width, "80%");
    assert.equal(brace.style.marginLeft, "20%");
    assert.match(schedule.title, /soon \+66.7 个百分点/u);
    await act(async () => { slot.getByRole("button", { name: "已用（Used）" }).click(); });
    assert.equal(weekly().getAttribute("aria-valuenow"), "80");
    assert.deepEqual(widths(), [13.3, 66.7]);
    assert.equal(paintedPercent(weekly()).toFixed(1), "80.0");
    assert.match(weekly().lastElementChild!.getAttribute("title")!, /预计恢复 66.7 个百分点 · 预计剩余 86.7%/u);
    assert.equal(schedule.textContent, "24h 内 +80%");
    assert.equal(brace.style.marginLeft, "0%");
    await act(async () => { t.mock.timers.tick(60_000); });
    assert.equal(weekly().getAttribute("aria-valuenow"), "80");
    assert.ok(group.getByTitle("已到重置时间，待刷新 · 66.7 个百分点"));
    assert.match(weekly().lastElementChild!.getAttribute("title")!, /预计恢复 13.3 个百分点 · later/u);
    assert.equal(group.queryByTitle(/预计剩余/u), null);
    assert.equal(schedule.textContent, "2小时59分钟后 +13.3%");
    assert.equal(parseFloat(brace.style.width).toFixed(1), "13.3");
    await act(async () => { setAccountDetails(slot, true); });
    const account = within(slot.getByRole("region", { name: "later 的额度" }));
    assert.ok(account.getByText("还剩 2 小时 59 分钟重置"));
    assert.equal(slot.inspection.rpcCalls.length, 1);
    slot.lifecycle.unmount();
  }
});

test("概览统计账号记录、去掉重复身份标签，并保留多个模型各自的上限与重置时间", async t => {
  installTestPluginRuntime();
  resetLegacyPreferences();
  dom.window.localStorage.setItem("account-limits.hide-failures", "false");
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-15T00:00:00Z") });
  const app = await loadPluginApp(() => import("./app.js"));
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "local", source: "cliproxy", displayName: "本机", status: "connected", error: null,
    providers: [
      { id: "cliproxy-claude", displayName: "Claude", updatedAt: null, usage: { status: "ok", planLabel: null, windows: [] }, accounts: [
        { key: "work", label: "工作账号", weight: 1, usage: { status: "ok", planLabel: "工作账号", windows: [
          { label: "Weekly limit", usedPercent: 100, resetsAt: "2026-10-16T00:00:00Z" },
          { label: "Weekly scoped limit", usedPercent: 70, resetsAt: "2026-10-17T00:00:00Z" },
          { label: "Weekly Opus limit", usedPercent: 20, resetsAt: "2026-10-18T00:00:00Z" },
        ] } },
        { key: "other", label: "备用账号", weight: 1, usage: { status: "ok", planLabel: "Team Premium", windows: [] } },
        { key: "expired", label: "过期账号", weight: 1, usage: { status: "expired" } },
      ] },
      { id: "cliproxy-codex", displayName: "Codex", updatedAt: null, accounts: [], usage: { status: "ok", planLabel: null,
        windows: [{ accountLabel: "旧版账号", label: "Weekly limit", usedPercent: 25, resetsAt: null }] } },
    ] }] };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
  await slot.findByText("Claude");
  assert.ok(slot.getByRole("heading", { level: 1, name: "账户额度" }));
  const overview = within(slot.getByLabelText("额度记录概览"));
  assert.ok(overview.getByText("2"));
  assert.ok(overview.getByText("4"));
  const work = within(slot.getByRole("region", { name: "工作账号 的额度" }));
  assert.equal(work.getAllByText("工作账号").length, 1);
  assert.ok(slot.getAllByText("Team Premium").length > 0);
  assert.ok(slot.getByText("账号登录已过期。"));
  const caps = within(work.getByRole("group", { name: "模型周上限" }));
  assert.equal(caps.getByRole("progressbar", { name: "Weekly scoped limit 剩余额度" }).getAttribute("aria-valuenow"), "30");
  assert.equal(caps.getByRole("progressbar", { name: "Weekly Opus limit 剩余额度" }).getAttribute("aria-valuenow"), "80");
  assert.ok(caps.getByText("还剩 2 天 0 小时重置"));
  assert.ok(caps.getByText("还剩 3 天 0 小时重置"));
  assert.equal(slot.queryByText(/不可相加/), null);
  assert.ok(slot.getByRole("region", { name: "旧版账号 的额度" }));
});

test("初次读取有加载状态，空数据可刷新，刷新失败保留页面并恢复操作", async t => {
  installTestPluginRuntime();
  resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  let resolveInitial!: (snapshot: AccountLimitsPanelSnapshot) => void;
  const initial = new Promise<AccountLimitsPanelSnapshot>(resolve => { resolveInitial = resolve; });
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: (input: unknown) => {
    if ((input as { force?: boolean }).force) throw new Error("暂时无法刷新");
    return initial;
  } } });
  t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
  assert.ok(slot.getByRole("status").textContent?.includes("正在读取账户额度"));
  assert.equal((slot.getByRole("button", { name: "刷新全部" }) as HTMLButtonElement).disabled, true);
  await act(async () => { resolveInitial({ machines: [] }); });
  assert.ok(await slot.findByText("暂无已接入的额度来源。请在 BB 配置支持额度查询的账户，也可接入 Account Pooler 或 CLI Proxy。"));
  await act(async () => { slot.getByRole("button", { name: "刷新全部" }).click(); });
  assert.equal(slot.getByRole("alert").textContent, "暂时无法刷新");
  assert.ok(slot.getByText("暂无已接入的额度来源。请在 BB 配置支持额度查询的账户，也可接入 Account Pooler 或 CLI Proxy。"));
  assert.equal((slot.getByRole("button", { name: "刷新全部" }) as HTMLButtonElement).disabled, false);
  assert.deepEqual(slot.inspection.rpcCalls.map(call => call.input), [{}, { force: true }]);
});

test("Claude 将模型周上限置于总周额度之下，两种来源及账号和池视图都保持原始百分比", async t => {
  installTestPluginRuntime();
  const app = await loadPluginApp(() => import("./app.js"));
  for (const source of ["cliproxy", "account-pool"] as const) {
    resetLegacyPreferences();
    const windows = [
      { label: "5-hour limit", usedPercent: 0, resetsAt: null },
      { label: "Weekly limit", usedPercent: 100, resetsAt: "2026-10-20T00:00:00Z" },
      { label: source === "cliproxy" ? "Weekly Fable limit" : "Weekly · fable", usedPercent: 27, resetsAt: "2026-10-21T00:00:00Z" },
    ];
    const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: source, source, displayName: source,
      status: "connected", error: null, providers: [{
        id: source === "cliproxy" ? "cliproxy-claude" : "account-pool:claude-code", displayName: "Claude",
        updatedAt: null, usage: { status: "ok", planLabel: null, windows: [] },
        accounts: [
          { key: "regular", label: "总周已耗尽", weight: 1, usage: { status: "ok", planLabel: null, windows } },
          { key: "missing", label: "未报总周", weight: 1, usage: { status: "ok", planLabel: null, windows: windows.filter(w => w.label !== "Weekly limit") } },
        ],
      }],
    }] };
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
    t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
    await slot.findByText("Claude");
    const regular = within(slot.getByRole("region", { name: "总周已耗尽 的额度" }));
    const weekly = within(regular.getByRole("group", { name: "周额度" }));
    assert.ok(weekly.getByText("总周额度"));
    assert.ok(weekly.getByText("总周额度已用尽"));
    assert.equal(slot.queryByText(/不可相加/), null);
    assert.equal(weekly.getByRole("progressbar", { name: "Weekly limit 剩余额度" }).getAttribute("aria-valuenow"), "0");
    const scoped = within(weekly.getByRole("group", { name: "模型周上限" }));
    assert.ok(scoped.getByText("Fable 周上限"));
    assert.equal(scoped.getByRole("progressbar").getAttribute("aria-valuenow"), "73");
    assert.match(scoped.getByRole("progressbar").getAttribute("aria-valuetext")!, /以 Fable 自身周上限计算/);
    assert.ok(scoped.getByText(/重置/));
    const missing = within(slot.getByRole("region", { name: "未报总周 的额度" }));
    assert.ok(missing.getByText("总周额度未返回"));
    assert.equal(missing.getAllByRole("progressbar").length, 2);
    assert.ok(!missing.queryByText("总周额度已用尽"));
    await act(async () => { slot.getByRole("button", { name: "已用（Used）" }).click(); });
    assert.equal(scoped.getByRole("progressbar").getAttribute("aria-valuenow"), "27");
    assert.equal(weekly.getByRole("progressbar", { name: "Weekly limit 已用额度" }).getAttribute("aria-valuenow"), "100");
    await act(async () => { setAccountDetails(slot, false); });
    const regularPool = within(slot.container.querySelector(".limits-pool")!);
    const poolWeekly = within(regularPool.getByRole("group", { name: "周额度" }));
    assert.equal(slot.queryByText(/不可相加/), null);
    assert.equal(within(poolWeekly.getByRole("group", { name: "模型周上限" })).getByRole("progressbar").getAttribute("aria-valuenow"), "27");
    assert.ok(regularPool.getByText(/覆盖 1\/2 · 1 未返回/u));
    slot.lifecycle.unmount();
  }
});

test("Antigravity 面板显示实际套餐，周额度耗尽时不显示停用的 5h 余量", async t => {
  installTestPluginRuntime();
  resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const accounts = ["Ultra", "Pro"].map(tier => {
    const usage = normalizeAntigravityUsage({ groups: [
      { displayName: "Gemini Models", buckets: [{ window: "5h", remainingFraction: 1 }] },
      { displayName: "Claude and GPT models", buckets: [
        { window: "weekly", remainingFraction: tier === "Pro" ? 0 : 1 },
        { window: "5h", remainingFraction: 1, disabled: tier === "Pro" },
      ] },
    ] }, { provider: "antigravity", authIndex: tier }, `Google AI ${tier}`);
    assert.ok(usage.supported && usage.usage.status === "ok");
    return { key: tier, label: `${tier} account`, weight: 1,
      usage: { status: "ok" as const, planLabel: usage.usage.planLabel, windows: usage.usage.windows } };
  });
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{
    id: "test-host", source: "cliproxy", displayName: "本机", status: "connected", error: null,
    providers: [{ id: "cliproxy-antigravity", displayName: "Gemini · Antigravity", updatedAt: null,
      usage: { status: "ok", planLabel: null, windows: [] }, accounts }],
  }] };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
  await slot.findAllByText("Google AI Ultra");
  await slot.findAllByText("Google AI Pro");
  const pro = within(slot.getByRole("region", { name: "Pro account 的额度" }));
  assert.equal(pro.queryByRole("progressbar", { name: "Claude and GPT models: 5-hour limit 剩余额度" }), null);
  assert.equal(pro.getByRole("progressbar", { name: "Claude and GPT models: Weekly limit 剩余额度" }).getAttribute("aria-valuenow"), "0");
  const ultra = within(slot.getByRole("region", { name: "Ultra account 的额度" }));
  assert.equal(ultra.getByRole("progressbar", { name: "Claude and GPT models: 5-hour limit 剩余额度" }).getAttribute("aria-valuenow"), "100");
});

test("Claude 池视图把同来源账号合并在单一池中，未报总周的账号仅标注覆盖率而不拆池", async t => {
  installTestPluginRuntime();
  const app = await loadPluginApp(() => import("./app.js"));
  for (const source of ["cliproxy", "account-pool"] as const) {
    resetLegacyPreferences();
    const account = (key: string, percent: number, weekly: boolean, weight: number) => ({
      key, label: key, weight, usage: { status: "ok" as const, planLabel: null, windows: [
        { label: "5-hour limit", usedPercent: percent, resetsAt: null },
        ...(weekly ? [{ label: "Weekly limit", usedPercent: 50, resetsAt: null }] : []),
        { label: "Weekly scoped limit", usedPercent: percent, resetsAt: null },
      ] },
    });
    const snapshot: AccountLimitsPanelSnapshot = { machines: [{
      id: source, source, displayName: source, status: "connected", error: null,
      providers: [{ id: source === "cliproxy" ? "cliproxy-claude" : "account-pool:claude-code",
        displayName: "Claude", updatedAt: null,
        usage: { status: "ok", planLabel: null, windows: [] },
        accounts: [account("有周额度 A", 20, true, 2), account("有周额度 B", 80, true, 1),
          account("未报周额度 A", 0, false, 2), account("未报周额度 B", 30, false, 1)],
      }],
    }] };
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
    t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
    await slot.findByText("Claude");
    await act(async () => { setAccountDetails(slot, false); });
    assert.equal(slot.container.querySelectorAll(".limits-pool").length, 1);
    const pool = within(slot.container.querySelector(".limits-pool")!);
    assert.equal(pool.getByRole("progressbar", { name: "5h 剩余额度" }).getAttribute("aria-valuenow"), "75");
    assert.equal(pool.getByRole("progressbar", { name: "已获取账号的 7d 剩余额度" }).getAttribute("aria-valuenow"), "50");
    assert.equal(pool.getByRole("progressbar", { name: "scoped 剩余额度" }).getAttribute("aria-valuenow"), "75");
    assert.ok(pool.getAllByText(/4 个账号汇总/).length > 0);
    assert.ok(pool.getByText(/覆盖 2\/4 · 2 未返回/u));
    await act(async () => { setAccountDetails(slot, true); });
    assert.ok(slot.getByRole("region", { name: "未报周额度 A 的额度" }));
    slot.lifecycle.unmount();
  }
});

test("账户额度导航使用插件的额度图标", async () => {
  const app = await loadPluginApp(() => import("./app.js"));
  const panel = app.navPanels.find(panel => panel.path === "account-limits");
  const manifest = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"));
  assert.equal(panel?.icon, "account-limits/quota");
  assert.equal(manifest.bb.branding.experimental_icons.quota, manifest.bb.branding.icon);
});

test("账户额度页面注册为导航面板并显示独立 Cliproxy 数据", async () => {
  installTestPluginRuntime();
  const app = await loadPluginApp(() => import("./app.js"));
  assert.equal(app.navPanels.length, 1);
  assert.equal(app.navPanels[0]?.path, "account-limits");

  const snapshot: AccountLimitsPanelSnapshot = {
    machines: [{
      id: "host-local",
      displayName: "本机",
      status: "connected",
      error: null,
      providers: [{
        id: "cliproxy-claude",
        displayName: "Claude",
        updatedAt: "2026-09-09T01:30:22.000Z",
        usage: {
          status: "ok",
          planLabel: "Claude · Cliproxy · 2/2 accounts",
          windows: [
            { accountLabel: "Claude 工作账号", label: "Claude 工作账号 · Weekly limit", usedPercent: 25, resetsAt: "2026-09-15T01:30:22.000Z" },
            { accountLabel: "Claude 个人账号", label: "Claude 个人账号 · 5-hour limit", usedPercent: 50, resetsAt: "2026-09-10T01:30:22.000Z" },
          ],
        },
        accounts: [
          { key: "claude-work", label: "Claude 工作账号", weight: 1, usage: { status: "ok", planLabel: null, windows: [{ label: "Weekly limit", usedPercent: 25, resetsAt: "2026-09-15T01:30:22.000Z" }] } },
          { key: "claude-personal", label: "Claude 个人账号", weight: 1, usage: { status: "ok", planLabel: null, windows: [{ label: "5-hour limit", usedPercent: 50, resetsAt: "2026-09-10T01:30:22.000Z" }] } },
        ],
      }],
    }],
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
    rpc: { readAccountLimits: () => snapshot },
  });
  await slot.findByText("Claude");
  assert.ok(slot.getByText("2/2"));
  assert.ok(slot.getByRole("region", { name: "Claude 工作账号 的额度" }));
  assert.ok(slot.getByRole("region", { name: "Claude 个人账号 的额度" }));
  await act(async () => {
    slot.getByRole("button", { name: "刷新 Claude 额度" }).click();
    await new Promise(resolve => setImmediate(resolve));
  });
  assert.equal(slot.getByRole("progressbar", { name: "Weekly limit 剩余额度" }).getAttribute("aria-valuenow"), "75");
  assert.deepEqual(slot.inspection.rpcCalls, [
    { method: "readAccountLimits", input: {} },
    { method: "readAccountLimits", input: { source: "cliproxy", providerIds: ["cliproxy-claude"], force: true } },
  ]);
  await act(async () => { slot.getByRole("button", { name: "已用（Used）" }).click(); });
  const usedMeter = slot.getByRole("progressbar", { name: "Weekly limit 已用额度" });
  assert.equal(usedMeter.getAttribute("aria-valuenow"), "25");
  assert.equal((usedMeter.firstElementChild as HTMLElement).style.width, "25%");
  assert.ok(slot.getAllByText("25%").length > 0);
  assert.equal(slot.inspection.rpcCalls.length, 2);
  slot.lifecycle.unmount();

  const restored = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  await restored.findByText("Claude");
  assert.equal(restored.getByRole("button", { name: "已用（Used）" }).getAttribute("aria-pressed"), "true");
  assert.equal(restored.getByRole("progressbar", { name: "Weekly limit 已用额度" }).getAttribute("aria-valuenow"), "25");
  await act(async () => { restored.getByRole("button", { name: "剩余" }).click(); });
  assert.equal(restored.getByRole("progressbar", { name: "Weekly limit 剩余额度" }).getAttribute("aria-valuenow"), "75");
  restored.lifecycle.unmount();
  const remaining = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  await remaining.findByText("Claude");
  assert.equal(remaining.getByRole("button", { name: "剩余" }).getAttribute("aria-pressed"), "true");
  remaining.lifecycle.unmount();
  resetLegacyPreferences();
});

test("池视图把同供应商账号额度聚合成一池并记住选择", async () => {
  installTestPluginRuntime();
  const app = await loadPluginApp(() => import("./app.js"));
  const snapshot: AccountLimitsPanelSnapshot = {
    machines: [{
      id: "host-local",
      displayName: "本机",
      status: "connected",
      error: null,
      providers: [{
        id: "cliproxy-claude",
        displayName: "Claude",
        updatedAt: "2026-09-09T01:30:22.000Z",
        usage: { status: "ok", planLabel: "Claude · Cliproxy · 2/2 accounts", windows: [
          { accountLabel: "Claude 工作账号", label: "Claude 工作账号 · Weekly limit", usedPercent: 20, resetsAt: "2026-09-15T01:30:22.000Z" },
          { accountLabel: "Claude 个人账号", label: "Claude 个人账号 · Weekly limit", usedPercent: 60, resetsAt: "2026-09-12T01:30:22.000Z" },
        ] },
        accounts: [
          { key: "k1", label: "Claude 工作账号", weight: 3, usage: { status: "ok", planLabel: null, windows: [{ label: "Weekly limit", usedPercent: 20, resetsAt: "2026-09-15T01:30:22.000Z" }] } },
          { key: "k2", label: "Claude 个人账号", weight: 1, usage: { status: "ok", planLabel: null, windows: [{ label: "Weekly limit", usedPercent: 60, resetsAt: "2026-09-12T01:30:22.000Z" }] } },
        ],
      }],
    }],
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  await slot.findByText("Claude");
  assert.ok(slot.getByRole("region", { name: "Claude 工作账号 的额度" }));
  await act(async () => { setAccountDetails(slot, false); });
  // (3×20 + 1×60) / 4 = 30，剩余模式显示 70%；覆盖 2/2。
  const meter = slot.getByRole("progressbar", { name: "7d 剩余额度" });
  assert.equal(meter.getAttribute("aria-valuenow"), "70");
  assert.ok(slot.getByText(/2 个账号汇总/));
  assert.equal(slot.queryByRole("region", { name: "Claude 工作账号 的额度" }), null);
  slot.lifecycle.unmount();

  const restored = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  await restored.findByText("Claude");
  assert.equal((restored.getByRole("checkbox", { name: "显示账号详情" }) as HTMLInputElement).checked, false);
  assert.ok(restored.getByRole("progressbar", { name: "7d 剩余额度" }));
  restored.lifecycle.unmount();
  resetLegacyPreferences();
});

test("各账号额度直接显示重置倒计时，并随时间更新而不重新查询", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-09-27T00:00:00Z") });
  installTestPluginRuntime();
  const app = await loadPluginApp(() => import("./app.js"));
  const cases = [
    ["2026-09-29T03:40:00Z", "还剩 2 天 3 小时重置"],
    ["2026-09-27T03:17:00Z", "还剩 3 小时 17 分钟重置"],
    ["2026-09-27T00:02:00Z", "还剩 2 分钟重置"],
    ["2026-09-27T00:00:30Z", "不到 1 分钟重置"],
    ["2026-09-27T00:00:00Z", "已到重置时间，待刷新"],
    [null, "重置时间未知"],
  ] as const;
  const snapshot: AccountLimitsPanelSnapshot = {
    machines: [{ id: "local", displayName: "本机", status: "connected", error: null,
      providers: [{ id: "cliproxy-claude", displayName: "Claude", updatedAt: "2026-09-27T00:00:00Z",
        usage: { status: "ok", planLabel: null, windows: cases.map(([resetsAt], index) => ({
          accountLabel: `账号 ${index}`, label: "Weekly limit", usedPercent: 25, resetsAt,
        })) },
        accounts: cases.map(([resetsAt], index) => ({
          key: `account-${index}`, label: `账号 ${index}`, weight: 1,
          usage: { status: "ok" as const, planLabel: null, windows: [{ label: "Weekly limit", usedPercent: 25, resetsAt }] },
        })),
      }],
    }],
  };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => slot.lifecycle.unmount());
  await slot.findByText("Claude");
  for (const [index, [, expected]] of cases.entries()) {
    const account = slot.getByRole("region", { name: `账号 ${index} 的额度` });
    assert.ok(account.textContent?.includes(expected), `${expected} must be visible in the account row`);
    assert.ok(!account.textContent?.includes("2026-"));
  }
  await act(async () => { t.mock.timers.tick(60_000); });
  assert.ok(slot.getByText("还剩 1 分钟重置"));
  assert.ok(slot.getByText("还剩 3 小时 16 分钟重置"));
  assert.ok(slot.getByRole("region", { name: "账号 3 的额度" }).textContent?.includes("已到重置时间，待刷新"));
  assert.equal(slot.inspection.rpcCalls.length, 1);
});

test("统一页面同时显示两种来源，共用池与账号切换，刷新 Account Pooler 保留 Cliproxy 并移除旧账号", async t => {
  resetLegacyPreferences();
  dom.window.localStorage.setItem("account-limits.hide-failures", "false");
  installTestPluginRuntime();
  const app = await loadPluginApp(() => import("./app.js"));
  const account = (key: string, percent: number) => ({ key, label: key, weight: 1,
    usage: { status: "ok" as const, planLabel: "Pro", windows: [{ label: "Weekly limit", usedPercent: percent, resetsAt: null }] } });
  const provider = (id: string, accounts: ReturnType<typeof account>[]) => ({
    id, displayName: id.endsWith("codex") ? "Codex" : "Claude", updatedAt: "2026-10-05T10:00:00Z",
    accounts, usage: { status: "ok" as const, planLabel: null, windows: accounts.flatMap(a => a.usage.windows.map(w => ({ ...w, accountLabel: a.label }))) },
  });
  const cliproxy: AccountLimitsPanelSnapshot["machines"][number] = {
    id: "local", displayName: "本机", status: "connected", error: null,
    providers: [provider("cliproxy-codex", [account("Cliproxy 账号", 20)])],
  };
  const pool: AccountLimitsPanelSnapshot["machines"][number] = {
    id: "source:account-pool", source: "account-pool", displayName: "Account Pooler", status: "connected", error: null,
    providers: [provider("account-pool:codex", [account("Pool A", 20), account("Pool B", 60)]),
      provider("account-pool:claude-code", [account("将被移除的账号", 30)])],
  };
  pool.providers[0]!.accounts.push({ key: "failed", label: "Pool 失败账号", weight: 1, usage: { status: "expired" } });
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: (raw: unknown) => {
    const input = raw as { source?: string; force?: boolean };
    if (input.source === "account-pool") return { machines: [{ ...pool, providers: [provider("account-pool:codex", [account("Pool A", 80)])] }] };
    return { machines: [cliproxy, pool] };
  } } });
  t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
  await slot.findByRole("region", { name: "Account Pooler 的账户额度" });
  const poolSection = () => within(slot.getByRole("region", { name: "Account Pooler 的账户额度" }));
  const clipSection = () => within(slot.getByRole("region", { name: "本机 的账户额度" }));
  assert.ok(poolSection().getByRole("region", { name: "Pool A 的额度" }));
  assert.ok(poolSection().getByRole("region", { name: "Pool B 的额度" }));
  assert.equal(poolSection().queryByText("账号登录已过期。"), null);
  assert.equal(clipSection().queryByText("Cliproxy"), null);
  await act(async () => { setAccountDetails(slot, false); });
  assert.equal(poolSection().getAllByRole("progressbar")[0]!.getAttribute("aria-valuenow"), "60");
  assert.equal(clipSection().getByRole("progressbar").getAttribute("aria-valuenow"), "80");
  assert.ok(poolSection().getByText(/2 个账号汇总/));
  assert.equal(poolSection().queryByRole("region", { name: "Pool A 的额度" }), null);
  await act(async () => { slot.getByRole("button", { name: "已用（Used）" }).click(); });
  assert.equal(poolSection().getAllByRole("progressbar")[0]!.getAttribute("aria-valuenow"), "40");
  await act(async () => {
    slot.getByRole("button", { name: "刷新 Account Pooler Codex 额度" }).click();
    await new Promise(resolve => setImmediate(resolve));
  });
  assert.equal(poolSection().getByRole("progressbar").getAttribute("aria-valuenow"), "80");
  assert.equal(clipSection().getByRole("progressbar").getAttribute("aria-valuenow"), "20");
  assert.equal(poolSection().queryByRole("button", { name: "刷新 Account Pooler Claude 额度" }), null);
  assert.deepEqual(slot.inspection.rpcCalls, [
    { method: "readAccountLimits", input: {} },
    { method: "readAccountLimits", input: { source: "account-pool", providerIds: ["account-pool:codex"], force: true } },
  ]);
  await act(async () => { setAccountDetails(slot, true); });
  assert.ok(poolSection().getByRole("region", { name: "Pool A 的额度" }));
  assert.equal(poolSection().queryByRole("region", { name: "Pool B 的额度" }), null);
});

test("Gemini 缓存窗口在账号和池视图按周主、5h 次排列，并保留模型分组", async t => {
  resetLegacyPreferences();
  installTestPluginRuntime();
  const app = await loadPluginApp(() => import("./app.js"));
  const windows = [
    { label: "Gemini Models: Weekly limit", usedPercent: 21, resetsAt: null },
    { label: "Gemini Models: 5-hour limit", usedPercent: 16, resetsAt: null },
    { label: "Claude and GPT models: Weekly limit", usedPercent: 31, resetsAt: null },
    { label: "Claude and GPT models: 5-hour limit", usedPercent: 26, resetsAt: null },
  ];
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{
    id: "local", displayName: "本机", status: "connected", error: null,
    providers: [{ id: "cliproxy-antigravity", displayName: "Gemini", updatedAt: "2026-10-05T10:00:00Z",
      accounts: [{ key: "gem", label: "Gemini 账号", weight: 1, usage: { status: "ok", planLabel: null, windows } }],
      usage: { status: "ok", planLabel: null, windows: windows.map(window => ({ ...window, accountLabel: "Gemini 账号" })) },
    }],
  }] };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
  await slot.findByText("Gemini 账号");
  for (const name of ["Gemini 周额度", "Claude / GPT 周额度"]) assert.ok(slot.getByRole("img", { name }));
  assert.deepEqual(within(slot.getByRole("region", { name: "Gemini 账号 的额度" })).getAllByRole("progressbar").map(meter => meter.getAttribute("aria-label")), [
    "Gemini Models: Weekly limit 剩余额度", "Gemini Models: 5-hour limit 剩余额度",
    "Claude and GPT models: Weekly limit 剩余额度", "Claude and GPT models: 5-hour limit 剩余额度",
  ]);
  await act(async () => { setAccountDetails(slot, false); });
  assert.deepEqual(slot.getAllByRole("progressbar").map(meter => meter.getAttribute("aria-label")), [
    "Gem 7d 剩余额度", "Gem 5h 剩余额度", "C/G 7d 剩余额度", "C/G 5h 剩余额度",
  ]);
  assert.deepEqual(windows.map(window => window.usedPercent), [21, 16, 31, 26]);
  for (const name of ["Gemini 周额度", "Claude / GPT 周额度"]) assert.ok(slot.getByRole("img", { name }));
});

test("BB native accounts render without optional sources and targeted refresh preserves other sources", async t => {
  installTestPluginRuntime();
  resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const native: AccountLimitsPanelSnapshot["machines"][number] = { id: "bb:local", source: "bb-providers", displayName: "Local", status: "connected", error: null,
    providers: [{ id: "codex", displayName: "Native Codex", updatedAt: null,
      usage: { status: "ok", planLabel: "Pro", windows: [] }, accounts: [{ key: "codex", accountKey: "issuer:main", label: "demo@example.test", weight: 1,
        usage: { status: "ok", planLabel: "Pro", windows: [{ label: "Weekly limit", usedPercent: 40, resetsAt: null }] } }] }] };
  const second = structuredClone(native.providers[0]!); second.id = "codex-l"; second.displayName = "Codex L";
  second.accounts[0]!.key = "codex-l"; second.accounts[0]!.accountKey = "issuer:l";
  native.providers.push(second);
  const remote = structuredClone(native); remote.id = "bb:remote"; remote.displayName = "Remote";
  remote.providers[1]!.id = "codex-work";
  const pool: AccountLimitsPanelSnapshot["machines"][number] = { id: "pool", source: "account-pool", displayName: "Pool", status: "connected", error: null, providers: [] };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: (raw: unknown) => ({ machines: accountLimitsReadInputSchema.parse(raw).hostId ? [native] : [native, remote, pool] }) } });
  t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
  await slot.findByLabelText("BB 已有账户 来源");
  assert.ok(slot.getAllByText(/demo@example.test/u).length);
  assert.ok(slot.getAllByRole("progressbar").length > 0);
  assert.equal(slot.container.querySelectorAll(".limits-provider").length, 2);
  await act(async () => { slot.getAllByRole("button", { name: "刷新 Codex 资源池 额度" })[0]!.click(); });
  assert.ok(slot.getByLabelText("BB 已有账户 来源"));
  assert.ok(slot.getByLabelText("BB Account Pooler 来源"));
  assert.equal(slot.container.querySelectorAll(".limits-provider").length, 2);
  assert.deepEqual(slot.inspection.rpcCalls.at(-1)?.input, { source: "bb-providers", providerIds: ["codex:profiles"], hostId: "local", force: true });
});

test("failed accounts are hidden by default, can be restored, and the preference survives remount", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "local", source: "bb-providers", displayName: "Local", status: "connected", error: null,
    providers: [{ id: "claude-code", displayName: "Claude", updatedAt: null, usage: { status: "expired" },
      accounts: [{ key: "failed", label: "Failed account", weight: 1, usage: { status: "expired" } }] }] }] };
  const render = () => renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  let slot = render();
  t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
  await slot.findByText(/暂无可显示的额度/u);
  assert.equal((slot.getByRole("checkbox", { name: "隐藏获取失败" }) as HTMLInputElement).checked, true);
  assert.equal(slot.queryByText("Failed account"), null);
  await act(async () => { slot.getByRole("checkbox", { name: "隐藏获取失败" }).click(); });
  assert.ok(slot.getByText("Failed account"));
  assert.ok(slot.getByText("账号登录已过期。"));
  slot.lifecycle.unmount(); slot = render();
  assert.ok(await slot.findByText("Failed account"));
});

test("sidebar compact view shares data and preferences with full page and opens the full dashboard", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  assert.equal(footer.kind, "disclosure");
  if (footer.kind !== "disclosure") return;
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "local", source: "bb-providers", displayName: "Local", status: "connected", error: null,
    providers: [{ id: "codex", displayName: "Codex", updatedAt: null, usage: { status: "ok", planLabel: null, windows: [] }, accounts: [
      { key: "ok", label: "Healthy", weight: 1, usage: { status: "ok", planLabel: null, windows: [{ label: "Weekly limit", usedPercent: 96, resetsAt: null }] } },
      { key: "bad", label: "Failed", weight: 1, usage: { status: "error", message: "No quota" } },
    ] }] }] };
  let reads = 0; let dismissed = 0;
  const rpc = { readAccountLimits: () => { reads++; return snapshot; } };
  const compact = renderSlot(footer, { dismiss: () => { dismissed++; } }, { rpc });
  t.after(() => { compact.lifecycle.unmount(); resetLegacyPreferences(); });
  await compact.findByText("Healthy");
  assert.ok(compact.getByRole("button", { name: "Codex" }));
  assert.equal(compact.queryByText("Failed"), null);
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
  t.after(() => full.lifecycle.unmount());
  await within(full.container).findByText("Healthy");
  assert.equal(reads, 1);
  await act(async () => { within(full.container).getByRole("button", { name: "已用（Used）" }).click(); });
  assert.equal(within(compact.container).getByRole("progressbar", { name: "Weekly limit 已用额度" }).getAttribute("aria-valuenow"), "96");
  assert.ok(within(compact.container).getByRole("button", { name: "Codex" }));
  assert.equal(within(compact.container).queryByText("已用额度 · 池 · 账号详情"), null);
  await act(async () => { setAccountDetails(within(full.container), false); });
  assert.equal(within(compact.container).queryByText("已用额度 · 池"), null);
  assert.equal(within(compact.container).queryByText("Healthy"), null);
  await act(async () => { setAccountDetails(within(full.container), true); within(full.container).getByRole("button", { name: "剩余" }).click(); });
  assert.equal(within(compact.container).getByRole("progressbar", { name: "Weekly limit 剩余额度" }).getAttribute("aria-valuenow"), "4");
  assert.equal(reads, 1);
  await act(async () => { compact.getByLabelText("额度显示设置").click(); });
  await act(async () => { compact.getByRole("checkbox", { name: "隐藏失败" }).click(); });
  assert.ok(within(compact.container).getByText("Failed"));
  assert.ok(within(full.container).getByText("Failed"));
  const beforeOpenFull = dismissed;
  await act(async () => { compact.getByRole("button", { name: "完整页面" }).click(); });
  assert.equal(dismissed, beforeOpenFull + 1);
  assert.equal(compact.inspection.navigateCalls.length, 1);
});

test("collapsed footer monitoring checks thresholds without duplicate alerts and stops on unmount", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-10-17T00:00:00Z") });
  const { toast } = await import("sonner");
  const warnings: string[] = [];
  t.mock.method(toast, "warning", (message: unknown) => { warnings.push(String(message)); return 1; });
  const app = await loadPluginApp(() => import("./app.js"));
  let used = 85; let reads = 0;
  const overlay = renderSlot(app.appOverlays[0]!, {}, { settings: { reminders: true }, rpc: { readAccountLimits: () => {
    reads++;
    return { machines: [{ id: "local", source: "bb-providers", displayName: "Local", status: "connected", error: null,
      providers: [{ id: "codex", displayName: "Codex", updatedAt: null, usage: { status: "ok", planLabel: null, windows: [] }, accounts: [
        { key: "ok", label: "Healthy", weight: 1, usage: { status: "ok", planLabel: null, windows: [{ label: "Weekly limit", usedPercent: used, resetsAt: null }] } },
      ] }] }] };
  } } });
  t.after(() => { overlay.lifecycle.unmount(); resetLegacyPreferences(); });
  await act(async () => { await Promise.resolve(); });
  assert.equal(reads, 1); assert.equal(warnings.length, 0);
  used = 96;
  await act(async () => { t.mock.timers.tick(5 * 60_000); await Promise.resolve(); });
  assert.equal(reads, 2); assert.equal(warnings.length, 1);
  await act(async () => { t.mock.timers.tick(5 * 60_000); await Promise.resolve(); });
  assert.equal(reads, 3); assert.equal(warnings.length, 1);
  overlay.lifecycle.unmount();
  await act(async () => { t.mock.timers.tick(5 * 60_000); });
  assert.equal(reads, 3);
});

test("opening a page establishes a quiet baseline even when reminder history is absent", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-10-18T00:00:00Z") });
  const { toast } = await import("sonner");
  const warnings: string[] = [];
  t.mock.method(toast, "warning", (message: unknown) => { warnings.push(String(message)); return 1; });
  let used = 85; let resetsAt = "2026-10-24T00:00:00Z";
  let overlay: ReturnType<typeof renderSlot> | undefined;
  t.after(() => { overlay?.lifecycle.unmount(); resetLegacyPreferences(); });
  const reenter = async () => {
    overlay?.lifecycle.unmount();
    const app = await loadPluginApp(() => import("./app.js"));
    overlay = renderSlot(app.appOverlays[0]!, {}, { settings: { reminders: true }, rpc: { readAccountLimits: () => ({ machines: [{
      id: "local", source: "bb-providers", displayName: "Local", status: "connected", error: null,
      providers: [{ id: "codex", displayName: "Codex", updatedAt: null, usage: { status: "ok", planLabel: null, windows: [] }, accounts: [
        { key: "test", label: "Test account", weight: 1, usage: { status: "ok", planLabel: null, windows: [
          { id: "weekly", label: "Weekly limit", usedPercent: used, resetsAt },
        ] } },
      ] }],
    }] }) } });
    await act(async () => { await Promise.resolve(); });
  };
  await reenter(); assert.equal(warnings.length, 0);
  await reenter(); assert.equal(warnings.length, 0);
  dom.window.localStorage.removeItem("account-limits.alert-history.v1");
  await reenter(); assert.equal(warnings.length, 0);
  used = 96;
  await reenter(); assert.equal(warnings.length, 0);
  await reenter(); assert.equal(warnings.length, 0);
  used = 20;
  await reenter(); assert.equal(warnings.length, 0);
  used = 85;
  await reenter(); assert.equal(warnings.length, 0);
  resetsAt = "2026-10-31T00:00:00Z";
  await reenter(); assert.equal(warnings.length, 0);
  used = 96;
  await act(async () => { t.mock.timers.tick(5 * 60_000); await Promise.resolve(); });
  assert.equal(warnings.length, 1);
  await reenter(); assert.equal(warnings.length, 1);
});

test("legacy browser opt-in cannot enable reminders by default or open the disclosure", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  dom.window.localStorage.setItem("account-limits.reminders", "true");
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-10-17T00:00:00Z") });
  const { toast } = await import("sonner");
  const warnings: string[] = [];
  t.mock.method(toast, "warning", (message: unknown) => { warnings.push(String(message)); return 1; });
  const app = await loadPluginApp(() => import("./app.js"));
  let used = 85;
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: { readAccountLimits: () => ({ machines: [{ id: "local", source: "bb-providers", displayName: "Local", status: "connected", error: null,
    providers: [{ id: "codex", displayName: "Codex", updatedAt: null, usage: { status: "ok", planLabel: null, windows: [] }, accounts: [
      { key: "ok", label: "Healthy", weight: 1, usage: { status: "ok", planLabel: null, windows: [{ label: "Weekly limit", usedPercent: used, resetsAt: null }] } },
    ] }] }] }) } });
  t.after(() => { overlay.lifecycle.unmount(); resetLegacyPreferences(); });
  await act(async () => { await Promise.resolve(); });
  assert.equal(warnings.length, 0);
  assert.equal(app.experimentalSidebarFooterItems[0]!.runtime.getSnapshot().command, null);
  used = 96;
  await act(async () => { t.mock.timers.tick(5 * 60_000); await Promise.resolve(); });
  assert.equal(warnings.length, 0);
});

test("hidden windows pause periodic reads; visibility and focus resume once and are cleaned up", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-10-17T00:00:00Z") });
  let visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  t.after(() => { Reflect.deleteProperty(document, "visibilityState"); resetLegacyPreferences(); });
  const app = await loadPluginApp(() => import("./app.js"));
  let reads = 0;
  const overlay = renderSlot(app.appOverlays[0]!, {}, { rpc: { readAccountLimits: () => { reads++; return { machines: [] }; } } });
  t.after(() => overlay.lifecycle.unmount());
  await act(async () => { await Promise.resolve(); });
  assert.equal(reads, 1);
  visibility = "hidden";
  await act(async () => { t.mock.timers.tick(6 * 60_000); window.dispatchEvent(new window.Event("focus")); document.dispatchEvent(new window.Event("visibilitychange")); });
  assert.equal(reads, 1);
  visibility = "visible";
  await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); await Promise.resolve(); });
  assert.equal(reads, 2);
  await act(async () => { window.dispatchEvent(new window.Event("focus")); document.dispatchEvent(new window.Event("visibilitychange")); });
  assert.equal(reads, 2);
  await act(async () => { t.mock.timers.tick(5 * 60_000 - 1); });
  assert.equal(reads, 2);
  await act(async () => { t.mock.timers.tick(1); window.dispatchEvent(new window.Event("focus")); await Promise.resolve(); });
  assert.equal(reads, 3);
  overlay.lifecycle.unmount();
  await act(async () => { t.mock.timers.tick(6 * 60_000); window.dispatchEvent(new window.Event("focus")); document.dispatchEvent(new window.Event("visibilitychange")); });
  assert.equal(reads, 3);
});

test("compact service cards show the weighted pool week instead of the worst account", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  dom.window.localStorage.setItem("account-limits.view", "pool");
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  let reads = 0;
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "pool", source: "account-pool", displayName: "Pool", status: "connected", error: null,
    providers: [{ id: "account-pool:codex", displayName: "Codex", updatedAt: null, usage: { status: "ok", planLabel: null, windows: [] }, accounts: [
      { key: "empty", label: "Empty", weight: 1, usage: { status: "ok", planLabel: null, windows: [
        { id: "week", label: "Weekly limit", usedPercent: 100, resetsAt: null },
        { id: "session", label: "5-hour limit", usedPercent: 100, resetsAt: null },
      ] } },
      { key: "full", label: "Full", weight: 3, usage: { status: "ok", planLabel: null, windows: [
        { id: "week", label: "Weekly limit", usedPercent: 0, resetsAt: null },
        { id: "session", label: "5-hour limit", usedPercent: 100, resetsAt: null },
      ] } },
    ] }] }] };
  const rpc = { readAccountLimits: () => { reads++; return snapshot; } };
  const compact = renderSlot(footer, { dismiss() {} }, { rpc });
  t.after(() => { compact.lifecycle.unmount(); resetLegacyPreferences(); });
  const card = await compact.findByRole("button", { name: "Codex" });
  assert.equal(card.querySelector(".limits-compact-service-value")?.textContent, "75%");
  assert.match(card.title, /池.*周.*剩余 75%/u);
  assert.equal(card.getAttribute("data-tone"), "normal");
  assert.equal(within(compact.container).getByRole("progressbar", { name: "7d 剩余额度" }).getAttribute("aria-valuenow"), "75");
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
  t.after(() => full.lifecycle.unmount());
  await act(async () => { within(full.container).getByRole("button", { name: "已用（Used）" }).click(); });
  assert.equal(card.querySelector(".limits-compact-service-value")?.textContent, "25%");
  await act(async () => { setAccountDetails(within(full.container), true); });
  assert.equal(card.querySelector(".limits-compact-service-value")?.textContent, "25%");
  assert.equal(reads, 1);
});

test("Gemini generous pace is colored independently from Claude/GPT in compact cards and meters", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  dom.window.localStorage.setItem("account-limits.view", "pool");
  const now = Date.parse("2026-10-18T10:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const provider = { id: "cliproxy-antigravity", displayName: "Gemini", updatedAt: new Date(now).toISOString(),
    usage: { status: "ok" as const, planLabel: null, windows: [] }, accounts: [
      { key: "a", label: "Example", weight: 1, usage: { status: "ok" as const, planLabel: null, windows: [
        { label: "Gemini Models: Weekly limit", usedPercent: 50, resetsAt: new Date(now + 24 * 3600_000).toISOString() },
        { label: "Claude and GPT models: Weekly limit", usedPercent: 80, resetsAt: new Date(now + 144 * 3600_000).toISOString() },
        { label: "Gemini Models: 5-hour limit", usedPercent: 0, resetsAt: new Date(now + 3600_000).toISOString() },
        { label: "Claude and GPT models: 5-hour limit", usedPercent: 0, resetsAt: new Date(now + 3600_000).toISOString() },
      ] } },
    ] };
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "proxy", source: "cliproxy", displayName: "Proxy",
    status: "connected", error: null, providers: [provider] }] };
  const compact = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { compact.lifecycle.unmount(); resetLegacyPreferences(); });
  const card = await compact.findByRole("button", { name: "Gemini" });
  const metrics = card.querySelectorAll(".limits-compact-service-metric");
  assert.equal(metrics[0]!.getAttribute("data-tone"), "generous");
  assert.equal(metrics[1]!.getAttribute("data-tone"), "warning");
  assert.equal(within(card).getByTitle("Gemini 周额度").textContent, "50%");
  assert.equal(within(card).getByTitle("Claude / GPT 周额度").textContent, "20%");
  assert.deepEqual([...card.querySelectorAll(".limits-compact-service-metric img")].map(icon => icon.getAttribute("data-provider-brand")), ["gemini", "claude", "openai"]);
  assert.match(card.getAttribute("aria-description")!, /Gemini 周额度剩余 50%，Claude \/ GPT 周额度剩余 20%/u);
  assert.match(card.title, /Gem.*可多用/u);
  assert.match(card.title, /C\/G.*节约用/u);
  assert.ok(within(compact.container).getByRole("note", { name: /^周额度建议：快用临期额度/u }));
  assert.ok(compact.container.querySelector('.limits-meter[data-pace="generous"]'));
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => full.lifecycle.unmount());
  await act(async () => { within(full.container).getByRole("button", { name: "已用（Used）" }).click(); });
  assert.equal(metrics[0]!.getAttribute("data-tone"), "generous");
  provider.accounts[0]!.usage.windows[0]!.usedPercent = 80;
  provider.accounts[0]!.usage.windows[0]!.resetsAt = new Date(now + 3600_000).toISOString();
  await act(async () => { compact.getByRole("button", { name: "刷新精简额度" }).click(); });
  assert.equal(metrics[0]!.getAttribute("data-tone"), "generous");
  provider.accounts[0]!.usage.windows[2]!.usedPercent = 100;
  await act(async () => { compact.getByRole("button", { name: "刷新精简额度" }).click(); });
  assert.equal(metrics[0]!.getAttribute("data-tone"), "warning");
});

test("compact Claude card shows the measurable weighted week with an explicit partial-data marker", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const make = (key: string, weight: number, weekly: number | null) => ({ key, label: key, weight,
    usage: { status: "ok" as const, planLabel: null, windows: [
      ...(weekly === null ? [] : [{ label: "Weekly limit", usedPercent: weekly, resetsAt: null }]),
      { label: "5-hour limit", usedPercent: 100, resetsAt: null },
      { label: "Weekly scoped limit", usedPercent: 100, resetsAt: null },
    ] } });
  const provider = { id: "cliproxy-claude", displayName: "Claude", updatedAt: null,
    usage: { status: "ok" as const, planLabel: null, windows: [] },
    accounts: [make("Empty", 1, 100), make("Full", 3, 0), make("Team", 100, null)] };
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "proxy", source: "cliproxy", displayName: "Proxy",
    status: "connected", error: null, providers: [provider] }] };
  const compact = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { compact.lifecycle.unmount(); resetLegacyPreferences(); });
  const card = await compact.findByRole("button", { name: "Claude" });
  const value = () => card.querySelector(".limits-compact-service-value")?.textContent;
  assert.equal(value(), "75%* · 2/3");
  assert.match(card.title, /覆盖 2\/3/u);
  assert.match(compact.container.textContent!, /覆盖 2\/3 · 1 未返回/u);
  assert.match(card.title, /1 个账号未返回总周额度/u);
  assert.match(card.title, /\*.*仅统计已返回.*不代表全池/u);
  assert.equal(card.querySelector(".limits-compact-service-metrics"), null);
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => full.lifecycle.unmount());
  await act(async () => { within(full.container).getByRole("button", { name: "已用（Used）" }).click(); });
  assert.equal(value(), "25%* · 2/3");
  provider.accounts = provider.accounts.slice(0, 2);
  await act(async () => { compact.getByRole("button", { name: "刷新精简额度" }).click(); });
  assert.equal(value(), "25%");
  assert.equal(within(compact.container).queryByText(/总周额度按/u), null);
  provider.accounts = [make("Team", 100, null)];
  await act(async () => { compact.getByRole("button", { name: "刷新精简额度" }).click(); });
  assert.equal(value(), "—");
  assert.doesNotMatch(card.title, /\*/u);
});

test("Cursor shows subscription and on-demand budgets separately and follows the shared display mode", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "local", source: "bb-providers", displayName: "Local", status: "connected", error: null,
    providers: [{ id: "acp-cursor-sdk", displayName: "Cursor (SDK)", updatedAt: null, usage: { status: "ok", planLabel: "Team", windows: [] }, accounts: [
      { key: "cursor", label: "Cursor (SDK)", weight: 1, usage: { status: "ok", planLabel: "Team", windows: [
        { label: "Plan usage", usedPercent: 23, resetsAt: "2026-11-01T00:00:00Z" },
        { label: "On-demand spend", usedPercent: 81, resetsAt: "2026-11-02T00:00:00Z" },
      ] } },
    ] }] }] };
  const rpc = { readAccountLimits: () => snapshot };
  const compact = renderSlot(footer, { dismiss() {} }, { rpc });
  t.after(() => { compact.lifecycle.unmount(); resetLegacyPreferences(); });
  const cursor = await compact.findByRole("button", { name: "Cursor (SDK)" });
  assert.equal(cursor.querySelectorAll(".limits-compact-service-metric").length, 2);
  assert.equal(within(cursor).getByTitle("套餐额度").textContent, "77%");
  assert.equal(within(cursor).getByTitle("按量预算").textContent, "19%");
  assert.ok(within(cursor).getByRole("img", { name: "套餐额度" }));
  assert.ok(within(cursor).getByRole("img", { name: "按量预算" }));
  assert.match(cursor.title, /套餐剩余 77%，按量剩余 19%/u);
  const meters = compact.container.querySelectorAll(".limits-meter");
  assert.equal(meters[0]!.hasAttribute("data-warning"), false);
  assert.equal(meters[1]!.getAttribute("data-warning"), "true");
  assert.ok(within(compact.container).getAllByText("套餐额度").length > 0);
  assert.ok(within(compact.container).getAllByText("按量预算").length > 0);
  assert.equal(within(compact.container).getAllByRole("progressbar").length, 2);
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
  t.after(() => full.lifecycle.unmount());
  await act(async () => { within(full.container).getByRole("button", { name: "已用（Used）" }).click(); });
  assert.match(cursor.title, /套餐已用 23%，按量已用 81%/u);
  assert.equal(within(cursor).getByTitle("套餐额度").textContent, "23%");
  assert.equal(within(cursor).getByTitle("按量预算").textContent, "81%");
  assert.equal(within(compact.container).getByRole("progressbar", { name: "Plan usage 已用额度" }).getAttribute("aria-valuenow"), "23");
  assert.equal(within(compact.container).getByRole("progressbar", { name: "On-demand spend 已用额度" }).getAttribute("aria-valuenow"), "81");
  assert.ok(within(full.container).getAllByText("套餐额度").length > 0);
  assert.ok(within(full.container).getAllByText("按量预算").length > 0);
  for (const root of [compact, full]) {
    const scope = within(root.container);
    assert.equal(scope.queryByText("资源池"), null);
    assert.equal(scope.getAllByRole("progressbar").length, 2);
  }
  await act(async () => { setAccountDetails(compact, false); });
  for (const root of [compact, full]) {
    const scope = within(root.container);
    assert.equal(scope.queryByText("1 个账号汇总"), null);
    assert.equal(scope.queryByRole("region", { name: "账号详情" }), null);
    assert.equal(scope.getAllByRole("progressbar").length, 2);
  }
});

test("池把整池节奏和最近账号余量分开显示，两种来源及百分比模式均不额外请求", async t => {
  installTestPluginRuntime();
  const now = new Date("2026-10-17T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  const app = await loadPluginApp(() => import("./app.js"));
  const at = (hours: number) => new Date(now.getTime() + hours * 3_600_000).toISOString();
  for (const source of ["cliproxy", "account-pool"] as const) {
    resetLegacyPreferences();
    dom.window.localStorage.setItem("account-limits.view", "pool");
    const weeklyId = source === "account-pool" ? "weekly-all" : "7d";
    const make = (key: string, remaining: number, hours: number) => ({ key, label: key, weight: 1, updatedAt: at(0),
      usage: { status: "ok" as const, planLabel: null, windows: [
        { id: weeklyId, label: "Weekly limit", usedPercent: 100 - remaining, resetsAt: at(hours) },
        { label: "5-hour limit", usedPercent: 20, resetsAt: at(1) },
        { label: "Weekly scoped limit", usedPercent: 50, resetsAt: at(0.5) },
      ] } });
    const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: source, source, displayName: source, status: "connected", error: null,
      providers: [{ id: source === "cliproxy" ? "cliproxy-claude" : "account-pool:claude-code", displayName: "Claude", updatedAt: at(0),
        usage: { status: "ok", planLabel: null, windows: [] }, accounts: [make("最近账号", 60, 7.5), make("B", 0, 144), make("C", 0, 144), make("D", 30, 144), make("E", 65, 144)] }],
    }] };
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
    t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
    await slot.findByText("Claude");
    const weekly = within(slot.getByRole("group", { name: "周额度" }));
    const opportunity = weekly.getByRole("note", { name: /^周额度建议：快用临期额度/u });
    assert.equal(opportunity.textContent, "快用临期额度");
    assert.match(opportunity.title, /最近账号.*占当前池 12 个百分点.*整池长期节奏为节约用/u);
    assert.equal(weekly.queryByRole("note", { name: /^周额度建议：节约用/u }), null);
    const next = () => weekly.getByRole("note", { name: /^最近重置账号/u });
    assert.match(next().textContent!, /最近重置：7小时30分钟.*1 个账号.*周剩 60%.*建议先用/u);
    assert.match(next().getAttribute("title")!, /最近账号：周剩 60%/u);
    assert.ok(weekly.getByText(/全池 2 账号已耗尽/u));
    await act(async () => { slot.getByRole("button", { name: "已用（Used）" }).click(); });
    assert.match(next().textContent!, /周剩 60%/u);
    assert.equal(slot.queryByRole("button", { name: /恢复计划/u }), null);
    assert.equal(slot.queryByRole("dialog", { hidden: true }), null);
    await act(async () => { setAccountDetails(slot, true); });
    assert.equal(slot.queryByText("整池节奏"), null);
    assert.ok(within(slot.container.querySelector(".limits-pools")!).getByRole("note", { name: /^周额度建议：快用临期额度/u }));
    assert.ok(within(slot.container.querySelector(".limits-pools")!).getByRole("note", { name: /^最近重置账号/u }));
    assert.equal(slot.inspection.rpcCalls.length, 1);
    slot.lifecycle.unmount();
  }
});

test("7分钟后重置且剩39%时，完整面板与小窗以快用临期额度为主建议", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  dom.window.localStorage.setItem("account-limits.view", "pool");
  const now = Date.parse("2026-10-26T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const accounts = [39, 43, 43, 43, 43, 45].map((remaining, index) => ({ key: `example-${index}`, label: `Example ${index + 1}`, weight: 1,
    updatedAt: at(0), usage: { status: "ok" as const, planLabel: null, windows: [
      { label: "Weekly limit", usedPercent: 100 - remaining, resetsAt: at(index === 0 ? 7 / 60 : 84) },
      { label: "5-hour limit", usedPercent: 0, resetsAt: at(2) },
    ] } }));
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "proxy", source: "cliproxy", displayName: "proxy", status: "connected", error: null,
    providers: [{ id: "cliproxy-claude", displayName: "Claude", updatedAt: at(0), usage: { status: "ok", planLabel: null, windows: [] }, accounts }] }] };
  const rpc = { readAccountLimits: () => snapshot };
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
  const compact = renderSlot(footer, { dismiss() {} }, { rpc });
  t.after(() => { full.lifecycle.unmount(); compact.lifecycle.unmount(); resetLegacyPreferences(); });
  await within(full.container).findByText("Claude");
  await within(compact.container).findByRole("button", { name: "Claude" });
  const check = () => {
    for (const slot of [full, compact]) {
      const view = within(slot.container);
      const opportunity = view.getByRole("note", { name: /^周额度建议：快用临期额度/u });
      assert.equal(opportunity.textContent, "快用临期额度");
      assert.match(opportunity.title, /Example 1.*占当前池 6.5 个百分点.*整池长期节奏为正常用/u);
      assert.equal(view.queryByRole("note", { name: /^周额度建议：正常用/u }), null);
      assert.match(view.getByRole("note", { name: /^最近重置账号/u }).textContent!, /7分钟.*周剩 39%.*建议先用/u);
      assert.equal(opportunity.closest(".limits-meter")!.getAttribute("data-pace"), "normal");
      assert.equal(opportunity.closest(".limits-meter")!.getAttribute("data-tone"), "generous");
    }
    const card = within(compact.container).getByRole("button", { name: "Claude" });
    assert.match(card.title, /快用临期额度/u);
    assert.equal(card.getAttribute("data-tone"), "generous");
  };
  check();
  await act(async () => { within(full.container).getByRole("button", { name: "已用（Used）" }).click(); });
  check();
  assert.equal(full.inspection.rpcCalls.length + compact.inspection.rpcCalls.length, 1);
  await act(async () => { t.mock.timers.tick(8 * 60_000); });
  for (const slot of [full, compact]) {
    assert.equal(within(slot.container).queryByRole("note", { name: /^周额度建议：快用临期额度/u }), null);
    assert.match(within(slot.container).getByRole("note", { name: /^最近重置账号/u }).textContent!, /待确认/u);
  }
  assert.equal(full.inspection.rpcCalls.length + compact.inspection.rpcCalls.length, 1);
});

test("最近重置摘要显示同批账号状态，越过重置时等待确认并保留缓存值", async t => {
  installTestPluginRuntime();
  const now = new Date("2026-10-17T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  resetLegacyPreferences();
  dom.window.localStorage.setItem("account-limits.view", "pool");
  const app = await loadPluginApp(() => import("./app.js"));
  const at = (hours: number) => new Date(now.getTime() + hours * 3_600_000).toISOString();
  const make = (key: string, remaining: number, hours = 0.5) => ({ key, label: key, weight: 1, updatedAt: at(0), usage: { status: "ok" as const, planLabel: null,
    windows: [{ label: "Weekly limit", usedPercent: 100 - remaining, resetsAt: at(hours) }] } });
  const blocked = make("有余量但受限", 42);
  blocked.usage.windows.push({ label: "5-hour limit", usedPercent: 100, resetsAt: at(0.25) });
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "proxy", source: "cliproxy", displayName: "proxy", status: "connected", error: null,
    providers: [{ id: "cliproxy-codex", displayName: "Codex", updatedAt: at(0), usage: { status: "ok", planLabel: null, windows: [] },
      accounts: [make("零余量", 0), blocked, make("少量", 0.01), make("晚重置", 80, 4)] }],
  }] };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
  await slot.findByText("Codex");
  const next = () => slot.getByRole("note", { name: /^最近重置账号/u });
  assert.match(next().textContent!, /3 个账号.*1 有余量、1 已耗尽、1 5h 暂受限/u);
  assert.match(next().getAttribute("title")!, /零余量：周额已用尽/u);
  assert.match(next().getAttribute("title")!, /有余量但受限：周剩 42%，5h 暂受限/u);
  assert.match(next().getAttribute("title")!, /少量：周剩 <0.1%/u);
  assert.equal(slot.queryByText("建议先用"), null);
  const opportunity = slot.getByRole("note", { name: /^周额度建议：快用临期额度/u });
  assert.match(opportunity.title, /晚重置/u);
  assert.doesNotMatch(opportunity.title, /有余量但受限|零余量|少量/u);
  const bar = slot.getByRole("progressbar", { name: "7d 剩余额度" });
  const observed = bar.getAttribute("aria-valuenow");
  await act(async () => { t.mock.timers.tick(31 * 60_000); });
  assert.match(next().textContent!, /已到重置时间，待刷新.*3 个账号.*3 待确认/u);
  assert.equal(bar.getAttribute("aria-valuenow"), observed);
  assert.equal(slot.inspection.rpcCalls.length, 1);
});

test("部分重置时间未知时只称最近已知，旧测量与全部未知时不显示可用余量", async t => {
  installTestPluginRuntime();
  const now = new Date("2026-10-17T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  resetLegacyPreferences();
  dom.window.localStorage.setItem("account-limits.view", "pool");
  const app = await loadPluginApp(() => import("./app.js"));
  const at = (hours: number) => new Date(now.getTime() + hours * 3_600_000).toISOString();
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "proxy", source: "cliproxy", displayName: "proxy", status: "connected", error: null,
    providers: [{ id: "cliproxy-codex", displayName: "Codex", updatedAt: at(0), usage: { status: "ok", planLabel: null, windows: [] }, accounts: [
      { key: "known", label: "已知", weight: 1, updatedAt: at(0), usage: { status: "ok", planLabel: null, windows: [{ label: "Weekly limit", usedPercent: 58, resetsAt: at(7.5) }] } },
      { key: "unknown", label: "未知时间", weight: 1, updatedAt: at(0), usage: { status: "ok", planLabel: null, windows: [{ label: "Weekly limit", usedPercent: 50, resetsAt: null }] } },
    ] }],
  }] };
  const render = () => renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  let slot = render();
  t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
  await slot.findByText("Codex");
  const next = () => slot.getByRole("note", { name: /^最近已知重置账号/u });
  assert.match(next().textContent!, /最近已知重置.*周剩 42%.*建议先用/u);
  assert.equal(slot.queryByRole("note", { name: /^周额度建议：快用临期额度/u }), null);
  assert.match(next().getAttribute("title")!, /另有 1 个账号的周窗口或重置时间未知/u);
  await act(async () => { t.mock.timers.tick(61 * 60_000); });
  assert.match(next().textContent!, /余量待确认/u);
  assert.doesNotMatch(next().textContent!, /周剩 42%/u);
  assert.equal(slot.queryByText("建议先用"), null);
  assert.equal(slot.inspection.rpcCalls.length, 1);
  slot.lifecycle.unmount();
  const account = snapshot.machines[0]!.providers[0]!.accounts[0]!;
  if (account.usage.status === "ok") account.usage.windows[0]!.resetsAt = null;
  slot = render();
  await slot.findByText("Codex");
  assert.ok(slot.getByText("最近重置时间未知"));
  assert.equal(slot.queryByRole("note", { name: /^最近.*重置账号/u }), null);
});

test("small Gemini pool usage stays visible instead of rounding to an empty quota bar", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  dom.window.localStorage.setItem("account-limits.view", "pool");
  dom.window.localStorage.setItem("account-limits.display-mode", "used");
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const accounts = [0, 0, 0, 1.31474].map((usedPercent, i) => ({ key: `account-${i}`, label: `Example ${i}`, weight: 1,
    usage: { status: "ok" as const, planLabel: null, windows: [
      { label: "Gemini Models: Weekly limit", usedPercent, resetsAt: null },
      { label: "Gemini Models: 5-hour limit", usedPercent: 0, resetsAt: null },
    ] } }));
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "proxy", source: "cliproxy", displayName: "Proxy", status: "connected", error: null,
    providers: [{ id: "cliproxy-antigravity", displayName: "Gemini", updatedAt: null, usage: { status: "ok", planLabel: null, windows: [] }, accounts }] }] };
  const rpc = { readAccountLimits: () => snapshot };
  const compact = renderSlot(footer, { dismiss() {} }, { rpc });
  t.after(() => { compact.lifecycle.unmount(); resetLegacyPreferences(); });
  const card = await compact.findByRole("button", { name: "Gemini" });
  const value = () => card.querySelector('.limits-compact-service-value')?.textContent;
  assert.equal(value(), "0.3%");
  const bar = within(compact.container).getByRole("progressbar", { name: "Gem 7d 已用额度" });
  assert.ok(Number(bar.getAttribute("aria-valuenow")) > 0.32);
  assert.equal(bar.closest('.limits-meter')!.querySelector('.limits-meter-number')!.textContent, "0.3%");
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
  t.after(() => full.lifecycle.unmount());
  await act(async () => { within(full.container).getByRole("button", { name: "剩余" }).click(); });
  assert.equal(value(), "99.7%");
  accounts[3]!.usage.windows[0]!.usedPercent = 0.01;
  await act(async () => { compact.getByRole("button", { name: "刷新精简额度" }).click(); });
  assert.equal(value(), ">99.9%");
  await act(async () => { within(full.container).getByRole("button", { name: "已用（Used）" }).click(); });
  assert.equal(value(), "<0.1%");
  accounts[3]!.usage.windows[0]!.usedPercent = 0;
  await act(async () => { compact.getByRole("button", { name: "刷新精简额度" }).click(); });
  assert.equal(value(), "0%");
});

test("same-service Ultra and Pro accounts merge into one pool and one compact card", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  dom.window.localStorage.setItem("account-limits.view", "pool");
  const now = Date.parse("2026-10-22T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const at = (hours: number) => new Date(now + hours * 3600_000).toISOString();
  const make = (key: string, planLabel: string, used: number, hours: number, weight = 1) => ({ key, label: key, weight,
    usage: { status: "ok" as const, planLabel, windows: [
      { label: "Gemini Models: Weekly limit", usedPercent: used, resetsAt: at(hours) },
      { label: "Claude and GPT models: Weekly limit", usedPercent: 20, resetsAt: at(120) },
    ] } });
  const accounts = [make("Ultra one", "Google AI Ultra", 90, 120), make("Ultra two", "Google AI Ultra", 90, 120), make("Pro one", "Google AI Pro", 30, 12, 1)];
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "proxy", source: "cliproxy", displayName: "Proxy", status: "connected", error: null,
    providers: [{ id: "cliproxy-antigravity", displayName: "Gemini", updatedAt: at(0), usage: { status: "ok", planLabel: null, windows: [] }, accounts }] }] };
  const app = await loadPluginApp(() => import("./app.js"));
  const rpc = { readAccountLimits: () => snapshot };
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
  t.after(() => { full.lifecycle.unmount(); resetLegacyPreferences(); });
  await full.findByText("Gemini");
  assert.equal(full.container.querySelectorAll(".limits-pool").length, 1);
  const pool = within(full.container.querySelector(".limits-pool")!);
  assert.equal(pool.getByRole("progressbar", { name: "Gem 7d 剩余额度" }).getAttribute("aria-valuenow"), "30");
  assert.ok(pool.getByRole("note", { name: /^周额度建议：快用临期额度/u }));
  assert.match(pool.getAllByRole("note", { name: /^最近重置账号/u })[0]!.getAttribute("title")!, /Pro one/u);
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const compact = renderSlot(footer, { dismiss() {} }, { rpc }); t.after(() => compact.lifecycle.unmount());
  const card = await compact.findByRole("button", { name: "Gemini" });
  assert.equal(compact.container.querySelectorAll(".limits-compact-service").length, 1);
  assert.equal(card.querySelectorAll("strong")[0]!.textContent, "30%");
  const logo = card.querySelector('img[data-provider-brand="antigravity"]')!;
  assert.ok(logo);
  assert.equal(logo.getAttribute("alt"), "");
  assert.equal(logo.getAttribute("draggable"), "false");
  assert.match(logo.getAttribute("src")!, /^data:image\/svg\+xml;base64,/u);
  assert.equal(card.querySelector(".limits-compact-service-name")!.textContent, "Gemini");
  assert.equal(within(card).getByTitle("3 个账号").textContent, "3");
  assert.match(card.title, /覆盖 3\/3/u);
  assert.doesNotMatch(card.title, /\*/u);
  await act(async () => { within(full.container).getByRole("button", { name: "已用（Used）" }).click(); });
  assert.equal(card.querySelectorAll("strong")[0]!.textContent, "70%");
});

test("compact disclosure closes on outside activation without swallowing clicks", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact disclosure");
  const outside = document.createElement("input");
  document.body.append(outside);
  let dismissed = 0; let activated = 0;
  outside.addEventListener("click", () => { activated++; });
  const slot = renderSlot(footer, { dismiss: () => { dismissed++; } }, { rpc: { readAccountLimits: () => ({ machines: [] }) } });
  t.after(() => { slot.lifecycle.unmount(); outside.remove(); resetLegacyPreferences(); });
  await slot.findByLabelText("额度显示设置");
  await act(async () => { slot.getByLabelText("额度显示设置").click(); });
  await act(async () => { slot.getByRole("checkbox", { name: "隐藏失败" }).click(); });
  assert.equal(dismissed, 0, "Settings and other internal controls keep the disclosure open");
  await act(async () => {
    for (const type of ["touchstart", "touchmove", "touchend", "pointercancel"]) {
      outside.dispatchEvent(new dom.window.Event(type, { bubbles: true }));
    }
  });
  assert.equal(dismissed, 0, "Scrolling does not activate outside dismissal");
  await act(async () => { outside.focus(); outside.click(); });
  assert.equal(dismissed, 1);
  assert.equal(activated, 1, "The outside input still receives its click");
  assert.equal(document.activeElement, outside, "The outside input remains focused");
});

test("outside dismissal waits for the native footer toggle and does not consume the opening click", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact disclosure");
  const trigger = document.createElement("button"); document.body.append(trigger);
  let opened = false; let dismissed = 0;
  let slot: ReturnType<typeof renderSlot> | undefined;
  trigger.addEventListener("click", () => {
    opened = !opened;
    if (opened && !slot) slot = renderSlot(footer, { dismiss: () => { opened = false; dismissed++; } }, { rpc: { readAccountLimits: () => ({ machines: [] }) } });
  });
  t.after(() => { slot?.lifecycle.unmount(); trigger.remove(); resetLegacyPreferences(); });
  await act(async () => { trigger.click(); });
  assert.equal(opened, true); assert.equal(dismissed, 0);
  await act(async () => { trigger.click(); });
  assert.equal(opened, false, "The host toggle must not reopen after outside dismissal");
  assert.equal(dismissed, 1);
});

test("outside dismissal removes listeners and abandons queued work on compact unmount", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact disclosure");
  const outside = document.createElement("button"); document.body.append(outside);
  let dismissed = 0;
  const render = () => renderSlot(footer, { dismiss: () => { dismissed++; } }, { rpc: { readAccountLimits: () => ({ machines: [] }) } });
  let slot = render();
  t.after(() => { slot.lifecycle.unmount(); outside.remove(); resetLegacyPreferences(); });
  await act(async () => { outside.click(); slot.lifecycle.unmount(); });
  assert.equal(dismissed, 0);
  await act(async () => { outside.click(); });
  assert.equal(dismissed, 0);
  slot = render();
  await act(async () => { outside.click(); });
  assert.equal(dismissed, 1, "Remounting must install only one live listener");
});

test("outside activation keeps input focus after the host closes and restores its trigger", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact disclosure");
  const Component = footer.component;
  const input = document.createElement("input"), trigger = document.createElement("button");
  document.body.append(input, trigger);
  const slot = renderSlot({ ...footer, component: function Host() {
    const [open, setOpen] = useState(true);
    useLayoutEffect(() => { if (!open) trigger.focus(); }, [open]);
    return open ? <Component dismiss={() => setOpen(false)} /> : null;
  } }, { dismiss() {} }, { rpc: { readAccountLimits: () => ({ machines: [] }) } });
  t.after(() => { slot.lifecycle.unmount(); input.remove(); trigger.remove(); resetLegacyPreferences(); });
  await act(async () => { input.focus(); input.click(); });
  assert.equal(slot.queryByLabelText("账户额度精简版"), null);
  assert.equal(document.activeElement, input);
});

test("weekly budgets lead every source, with matched 5h windows as secondary status", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const sources = ["cliproxy", "account-pool", "bb-providers"] as const;
  const snapshot: AccountLimitsPanelSnapshot = { machines: sources.map(source => ({
    id: source, source, displayName: source, status: "connected" as const, error: null,
    providers: ["codex", "claude", "antigravity"].map(kind => {
      const id = source === "account-pool" ? `account-pool:${kind === "claude" ? "claude-code" : kind}` : source === "cliproxy" ? `cliproxy-${kind}` : kind;
      const windows = kind === "antigravity" ? [
        { label: "Gemini Models: 5-hour limit", usedPercent: 12, resetsAt: null },
        { label: "Gemini Models: Weekly limit", usedPercent: 34, resetsAt: null },
        { label: "Claude and GPT models: 5-hour limit", usedPercent: 56, resetsAt: null },
        { label: "Claude and GPT models: Weekly limit", usedPercent: 78, resetsAt: null },
      ] : [
        { label: "5-hour limit", usedPercent: 100, resetsAt: null },
        { label: "Weekly limit", usedPercent: 19, resetsAt: null },
        ...(kind === "claude" ? [{ label: "Weekly scoped limit", usedPercent: 40, resetsAt: null }] : []),
      ];
      return { id, displayName: kind, updatedAt: null, usage: { status: "ok" as const, planLabel: null, windows: [] },
        accounts: [{ accountKey: `issuer:${kind}`, key: kind, label: `${source}-${kind}`, weight: 1, usage: { status: "ok" as const, planLabel: null, windows } }] };
    }),
  })) };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
  for (const source of sources) for (const kind of ["codex", "claude", "antigravity"]) {
    if (source === "bb-providers" && kind === "codex") continue; // Usable Account Pooler Codex replaces the native duplicate.
    const account = await slot.findByRole("region", { name: `${source}-${kind} 的额度` });
    const meters = within(account).getAllByRole("progressbar");
    for (const short of meters.filter(meter => /5-hour/u.test(meter.getAttribute("aria-label")!))) {
      assert.equal(short.closest("li")!.querySelector(".limits-meter-track"), null, "5h is a status, not a competing main bar");
      const budget = short.closest('[role="group"]')!;
      assert.ok(within(budget as HTMLElement).getAllByRole("progressbar")[0]!.getAttribute("aria-label")!.includes("Weekly"));
    }
    if (kind === "antigravity") {
      const gem = meters.find(meter => meter.getAttribute("aria-label")!.startsWith("Gemini Models: Weekly"))!;
      const cg = meters.find(meter => meter.getAttribute("aria-label")!.startsWith("Claude and GPT models: Weekly"))!;
      assert.deepEqual(within(gem.closest('[role="group"]') as HTMLElement).getAllByRole("progressbar").map(m => m.getAttribute("aria-valuenow")), ["66", "88"]);
      assert.deepEqual(within(cg.closest('[role="group"]') as HTMLElement).getAllByRole("progressbar").map(m => m.getAttribute("aria-valuenow")), ["22", "44"]);
    } else assert.ok(within(account).getByText("暂受限"));
  }
  await act(async () => { setAccountDetails(slot, false); });
  assert.equal(slot.container.querySelectorAll(".limits-session").length, 11);
  await act(async () => { slot.getByRole("button", { name: "已用（Used）" }).click(); });
  const claude = within(slot.getByRole("article", { name: "claude · Cliproxy" }));
  assert.equal(claude.getByRole("progressbar", { name: "5h 已用额度" }).getAttribute("aria-valuenow"), "100");
  assert.equal(claude.getByRole("progressbar", { name: "7d 已用额度" }).getAttribute("aria-valuenow"), "19");
});

test("pool percentages use the whole pool, show decimal precision and count reporting accounts", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  dom.window.localStorage.setItem("account-limits.view", "pool");
  const app = await loadPluginApp(() => import("./app.js"));
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "pool", source: "account-pool", displayName: "Pool", status: "connected", error: null,
    providers: [{ id: "account-pool:codex", displayName: "Codex", updatedAt: null, usage: { status: "ok", planLabel: null, windows: [] },
      accounts: [1, 18, 0].map((usedPercent, index) => ({ key: String(index), label: `Account ${index + 1}`, weight: 1,
        usage: { status: "ok", planLabel: "Pro", windows: [{ label: "Weekly limit", usedPercent, resetsAt: null }] } })),
    }],
  }] };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
  await slot.findByText("Codex");
  await act(async () => { setAccountDetails(slot, false); slot.getByRole("button", { name: "已用（Used）" }).click(); });
  assert.ok(slot.getByText("6.3%"));
  assert.ok(slot.getByText(/3 个账号汇总/u));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact disclosure");
  const compact = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => compact.lifecycle.unmount());
  assert.equal((await compact.findByRole("button", { name: "Codex" })).querySelector(".limits-compact-service-value")!.textContent, "6.3%");
  await act(async () => { slot.getByRole("button", { name: "剩余" }).click(); });
  assert.ok(within(slot.container).getByText("93.7%"));
  assert.equal(compact.getByRole("button", { name: "Codex" }).querySelector(".limits-compact-service-value")!.textContent, "93.7%");
});

test("5h-only observations stay secondary and explicitly leave weekly quota unknown", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "native", source: "bb-providers", displayName: "Native", status: "connected", error: null,
    providers: [{ id: "codex", displayName: "Codex", updatedAt: null, accounts: [], usage: { status: "ok", planLabel: null,
      windows: [{ accountLabel: "Legacy", label: "Legacy · 5-hour limit", usedPercent: 20, resetsAt: null }] } }],
  }] };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
  await slot.findByText("Legacy");
  const detail = within(slot.getByRole("region", { name: "Legacy 的额度" }));
  assert.ok(detail.getByText("周额度未返回"));
  assert.equal(slot.getAllByRole("progressbar").length, 1);
  assert.equal(detail.getByRole("progressbar").getAttribute("aria-valuenow"), "80");
  assert.equal(slot.container.querySelectorAll(".limits-meter-track").length, 0);
});

test("native Codex model sessions stay attached to their own weekly quota", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "native", source: "bb-providers", displayName: "Native", status: "connected", error: null,
    providers: [{ id: "codex", displayName: "Codex", updatedAt: null, usage: { status: "ok", planLabel: null, windows: [] },
      accounts: [{ key: "native", label: "Native", weight: 1, usage: { status: "ok", planLabel: "Pro", windows: [
        { label: "Weekly limit · demo-a", usedPercent: 20, resetsAt: null },
        { label: "5-hour limit · demo-a", usedPercent: 80, resetsAt: null },
        { label: "5-hour limit · demo-b", usedPercent: 30, resetsAt: null },
      ] } }],
    }],
  }] };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
  await slot.findByRole("region", { name: "Native 的额度" });
  const detail = within(slot.getByRole("region", { name: "Native 的额度" }));
  const a = within(detail.getByRole("group", { name: "demo-a 周额度" }));
  assert.deepEqual(a.getAllByRole("progressbar").map(bar => bar.getAttribute("aria-valuenow")), ["80", "20"]);
  const b = within(detail.getByRole("group", { name: "demo-b 周额度" }));
  assert.ok(b.getByText("demo-b 周额度未返回"));
  assert.equal(b.getByRole("progressbar").getAttribute("aria-valuenow"), "70");
  assert.equal(slot.container.querySelectorAll(".limits-meter-track").length, 1);
});

test("quota monitor notifies the resource pool independent of account/pool and display mode", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-10-26T00:00:00Z") });
  const { toast } = await import("sonner"); const warnings: string[] = [];
  t.mock.method(toast, "warning", (message: unknown) => { warnings.push(String(message)); return 1; });
  const app = await loadPluginApp(() => import("./app.js"));
  let percentages = [0, 0, 0]; let reads = 0;
  const rpc = { readAccountLimits: () => {
    reads++;
    return { machines: [{ id: "local", source: "bb-providers", displayName: "Local", status: "connected", error: null,
      providers: [{ id: "codex", displayName: "Codex", updatedAt: null, usage: { status: "ok", planLabel: null, windows: [] },
        accounts: percentages.map((usedPercent, index) => ({ key: String(index), label: `Account ${index}`, weight: 1,
          usage: { status: "ok", planLabel: "Pro", windows: [{ id: "weekly", label: "Weekly limit", usedPercent, resetsAt: null }] } })),
      }],
    }] };
  } };
  const monitor = renderSlot(app.appOverlays[0]!, {}, { rpc, settings: { reminders: true } });
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
  t.after(() => { monitor.lifecycle.unmount(); full.lifecycle.unmount(); resetLegacyPreferences(); });
  await full.findByText("Codex");
  percentages = [100, 0, 0];
  await act(async () => { t.mock.timers.tick(5 * 60_000); await Promise.resolve(); });
  assert.equal(warnings.length, 0);
  percentages = [100, 100, 40];
  await act(async () => { t.mock.timers.tick(5 * 60_000); await Promise.resolve(); });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /资源池.*已用 80%.*3 个账号汇总/u);
  assert.doesNotMatch(warnings[0]!, /Account [0-9]/u);
  const before = reads;
  await act(async () => { setAccountDetails(full, false); full.getByRole("button", { name: "已用（Used）" }).click(); });
  assert.equal(warnings.length, 1); assert.equal(reads, before);
  await act(async () => { t.mock.timers.tick(5 * 60_000); await Promise.resolve(); });
  assert.equal(warnings.length, 1);
});

test("小窗可直接切换模式与视图，保持服务选择、偏好共享且无需展开说明", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  const now = Date.parse("2026-10-26T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const at = (hours: number) => new Date(now + hours * 3600000).toISOString();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  let reads = 0;
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "proxy", source: "cliproxy", displayName: "Demo", status: "connected", error: null,
    providers: [{ id: "cliproxy-codex", displayName: "Codex", updatedAt: at(0), usage: { status: "ok", planLabel: null, windows: [] }, accounts: [
      { key: "one", label: "Example one", weight: 1, updatedAt: at(0), usage: { status: "ok", planLabel: "Pro", windows: [
        { label: "Weekly limit", usedPercent: 81, resetsAt: at(1) }, { label: "5-hour limit", usedPercent: 25, resetsAt: at(2) },
      ] } },
    ] }] }] };
  const rpc = { readAccountLimits: () => { reads++; return snapshot; } };
  let dismisses = 0;
  const compact = renderSlot(footer, { dismiss: () => { dismisses++; } }, { rpc });
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
  t.after(() => { compact.lifecycle.unmount(); full.lifecycle.unmount(); resetLegacyPreferences(); });
  const c = within(compact.container), f = within(full.container);
  const card = await c.findByRole("button", { name: "Codex" });
  await act(async () => { setAccountDetails(c, false); c.getByRole("button", { name: "小窗：已用" }).click(); });
  assert.equal(card.getAttribute("aria-pressed"), "true");
  assert.equal(card.getAttribute("data-tone"), "generous");
  assert.equal(card.querySelector(".limits-compact-service-value")!.textContent, "81%");
  assert.equal(f.getByRole("button", { name: "已用（Used）" }).getAttribute("aria-pressed"), "true");
  assert.equal((f.getByRole("checkbox", { name: "显示账号详情" }) as HTMLInputElement).checked, false);
  for (const root of [c, f]) {
    const meter = root.getByRole("progressbar", { name: "7d 已用额度" }).closest(".limits-meter")!;
    assert.equal(meter.getAttribute("data-tone"), "generous");
  }
  const pace = c.getByRole("note", { name: /^周额度建议：可多用/u });
  assert.equal(pace.closest("details"), null);
  assert.match(pace.title, /均匀使用基准/u);
  const next = c.getByRole("note", { name: /^最近重置账号/u });
  assert.equal(next.closest("details"), null);
  assert.match(next.title, /Example one：周剩 19%/u);
  await act(async () => { c.getByRole("button", { name: "小窗：剩余" }).click(); setAccountDetails(c, true); });
  assert.equal(card.querySelector(".limits-compact-service-value")!.textContent, "19%");
  assert.equal(f.getByRole("button", { name: "剩余" }).getAttribute("aria-pressed"), "true");
  assert.ok(c.getByRole("region", { name: "Example one 的额度" }));
  assert.equal(reads, 1);
  assert.equal(dismisses, 0);
  assert.equal(dom.window.localStorage.getItem("account-limits.display-mode"), "remaining");
  assert.equal(dom.window.localStorage.getItem("account-limits.view"), "accounts");
});


test("account views show the nearest weekly reset first in both panels and every source, including legacy windows", async t => {
  installTestPluginRuntime();
  const now = Date.parse("2026-10-28T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  t.after(() => dom.window.localStorage.clear());
  const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  for (const source of ["cliproxy", "account-pool", "bb-providers"] as const) {
    for (const legacy of [false, true]) {
      resetLegacyPreferences();
      const app = await loadPluginApp(() => import("./app.js"));
      const footer = app.experimentalSidebarFooterItems[0]!;
      if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
      const accounts = [
        { key: "later", label: "Later", weight: 1, usage: { status: "ok" as const, planLabel: "Pro", windows: [
          { label: "Weekly limit", usedPercent: 50, resetsAt: at(48) },
          { label: "5-hour limit", usedPercent: 10, resetsAt: at(0.1) },
        ] } },
        { key: "unknown", label: "Unknown", weight: 1, usage: { status: "ok" as const, planLabel: "Pro", windows: [
          { label: "Weekly limit", usedPercent: 20, resetsAt: null },
        ] } },
        { key: "sooner", label: "Sooner", weight: 1, usage: { status: "ok" as const, planLabel: "Pro", windows: [
          { label: "Weekly limit", usedPercent: 80, resetsAt: at(2) },
          { label: "Weekly scoped limit", usedPercent: 30, resetsAt: at(24) },
        ] } },
      ];
      const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: source, source, displayName: "Demo", status: "connected", error: null,
        providers: [{ id: source === "cliproxy" ? "cliproxy-claude" : source === "account-pool" ? "account-pool:claude-code" : "claude-code",
          displayName: "Claude", updatedAt: at(0), accounts: legacy ? [] : accounts,
          usage: { status: "ok", planLabel: "Pro", windows: legacy ? accounts.flatMap(account => account.usage.windows.map(window =>
            ({ ...window, accountLabel: account.label, label: `${account.label} · ${window.label}` }))) : [] },
        }] }] };
      const before = structuredClone(snapshot);
      let reads = 0;
      const rpc = { readAccountLimits: () => { reads++; return snapshot; } };
      const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
      const compact = renderSlot(footer, { dismiss() {} }, { rpc });
      try {
        await within(full.container).findByText("Sooner");
        await within(compact.container).findByText("Sooner");
        const order = (container: HTMLElement) => [...container.querySelectorAll('section[aria-label$=" 的额度"]')]
          .map(section => section.getAttribute("aria-label"));
        const expected = ["Sooner 的额度", "Later 的额度", "Unknown 的额度"];
        assert.deepEqual(order(full.container), expected, `${source}/${legacy}: full`);
        assert.deepEqual(order(compact.container), expected, `${source}/${legacy}: compact`);
        if (!legacy) assert.deepEqual([...full.container.querySelectorAll(".limits-account-index")].map(node => node.textContent), ["01", "02", "03"]);
        await act(async () => { within(full.container).getByRole("button", { name: "已用（Used）" }).click(); });
        assert.deepEqual(order(full.container), expected);
        assert.deepEqual(order(compact.container), expected);
        assert.deepEqual(snapshot, before, "Display sorting preserves source observations and pool inputs");
        assert.equal(reads, 1, "Sorting and switching display mode do not fetch quotas");
      } finally { compact.lifecycle.unmount(); full.lifecycle.unmount(); }
    }
  }
});

test("partial Claude pool keeps failed capacity, marks unknown data and never advises conserving the whole pool", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  const now = Date.now();
  const make = (key: string, planLabel: string, usedPercent: number) => ({ key, label: key, weight: 1,
    usage: { status: "ok" as const, planLabel, windows: [{ label: "Weekly limit", usedPercent,
      resetsAt: new Date(now + 48 * 3600_000).toISOString() }] } });
  const failed = make("Account B", "Ultra", 10);
  const historical = { usage: failed.usage, updatedAt: new Date(now - 2 * 3600_000).toISOString() };
  const provider = { id: "cliproxy-claude", displayName: "Claude", updatedAt: new Date(now).toISOString(),
    usage: { status: "ok" as const, planLabel: "1/2 accounts", windows: [] },
    accounts: [make("Account A", "Max 5x", 95), { ...failed, usage: { status: "error" as const, message: "temporary query failure" }, lastKnown: historical }] };
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "proxy", displayName: "Proxy", source: "cliproxy",
    status: "connected", error: null, providers: [provider] }] };
  const app = await loadPluginApp(() => import("./app.js"));
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { full.lifecycle.unmount(); resetLegacyPreferences(); });
  await full.findByText("Claude");
  await act(async () => { setAccountDetails(full, false); });
  const meter = full.getByRole("progressbar", { name: "已获取账号的 7d 剩余额度" });
  assert.equal(meter.getAttribute("aria-valuenow"), "5");
  assert.match(full.container.textContent!, /覆盖 1\/2/u);
  assert.equal(full.queryByText("节约用"), null);
  assert.equal(meter.closest("li")?.getAttribute("data-tone"), "unknown");
  const width = full.container.querySelector<HTMLElement>(".limits-meter-known")!.style.width;
  assert.ok(Math.abs(parseFloat(width) - 100 / 3) < 0.01, "failed Ultra retains twice Max 5x weekly capacity");
  const details = full.container.querySelector<HTMLDetailsElement>("details.limits-unknown-accounts")!;
  assert.equal(details.open, false);
  assert.ok(meter.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING, "failed-account disclosure appears below the pool meter");
  assert.match(details.querySelector("summary")!.textContent!, /1 个账号查询失败.*上次额度/u);
  assert.match(details.textContent!, /非当前额度/u);
  assert.match(details.textContent!, /7d.*周剩余 90%/u);
  assert.equal(full.container.querySelectorAll(".limits-pool").length, 1);
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing footer");
  const compact = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => compact.lifecycle.unmount());
  const card = await compact.findByRole("button", { name: "Claude" });
  assert.equal(card.querySelector(".limits-compact-service-value")?.textContent, "5%* · 1/2");
  historical.usage.windows[0]!.resetsAt = new Date(now - 3600_000).toISOString();
  await act(async () => { full.getByRole("button", { name: "刷新全部" }).click(); });
  assert.match(details.textContent!, /已过重置，待更新/u);
  assert.equal(details.querySelector(".limits-unknown-overdue")?.getAttribute("title"), "已过重置时间，额度待更新");
  assert.match(details.textContent!, /7d.*周剩余 90%/u);
});

test("pool summary is the default and account details expand below it across both panels without quota requests", async t => {
  installTestPluginRuntime(); dom.window.localStorage.clear();
  const app = await loadPluginApp(() => import("./app.js"));
  let reads = 0;
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "demo", displayName: "Proxy", source: "cliproxy", status: "connected", error: null,
    providers: [{ id: "cliproxy-codex", displayName: "Codex", updatedAt: null,
      usage: { status: "ok", planLabel: null, windows: [] }, accounts: [{ key: "a", label: "Example account", weight: 1,
        usage: { status: "ok", planLabel: "Pro", windows: [{ label: "Weekly limit", usedPercent: 30, resetsAt: null }] } },
        { key: "b", label: "Second account", weight: 1, usage: { status: "ok", planLabel: "Pro", windows: [{ label: "Weekly limit", usedPercent: 50, resetsAt: null }] } }] }] }] };
  const rpc = { readAccountLimits: () => { reads++; return snapshot; } };
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
  t.after(() => { full.lifecycle.unmount(); dom.window.localStorage.clear(); });
  await full.findByText("Codex");
  const f = within(full.container);
  assert.equal((f.getByRole("checkbox", { name: "显示账号详情" }) as HTMLInputElement).checked, false);
  assert.ok(full.container.querySelector(".limits-pools"));
  assert.equal(f.queryByRole("region", { name: "Example account 的额度" }), null);
  assert.equal(f.queryByRole("button", { name: "池" }), null);
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing disclosure");
  const compact = renderSlot(footer, { dismiss() {} }, { rpc });
  t.after(() => compact.lifecycle.unmount());
  const c = within(compact.container);
  const card = await c.findByRole("button", { name: "Codex" });
  const value = card.textContent;
  await act(async () => { setAccountDetails(c, true); });
  for (const root of [full, compact]) {
    const scope = within(root.container);
    assert.ok(root.container.querySelector(".limits-pools"));
    assert.ok(scope.getByRole("region", { name: "Example account 的额度" }));
    assert.ok(root.container.querySelector(".limits-pools")!.compareDocumentPosition(root.container.querySelector(".limits-account-details")!) & Node.DOCUMENT_POSITION_FOLLOWING);
  }
  assert.equal(card.textContent, value);
  assert.equal(reads, 1);
  await act(async () => { setAccountDetails(f, false); });
  for (const root of [full, compact]) {
    assert.ok(root.container.querySelector(".limits-pools"));
    assert.equal(within(root.container).queryByRole("region", { name: "Example account 的额度" }), null);
  }
  assert.equal(reads, 1);
});

test("a partially failed Codex pool keeps all accounts in one card with explicit partial coverage", async t => {
  installTestPluginRuntime(); dom.window.localStorage.clear();
  const app = await loadPluginApp(() => import("./app.js"));
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "proxy", displayName: "Proxy", source: "cliproxy", status: "connected", error: null,
    providers: [{ id: "cliproxy-codex", displayName: "Codex", updatedAt: null, usage: { status: "ok", planLabel: null, windows: [] }, accounts: [
      { key: "bad", label: "Failed tier", weight: 1, usage: { status: "error", message: "lookup unavailable" }, lastKnown: { updatedAt: "2026-11-10T00:00:00Z",
        usage: { status: "ok", planLabel: "Pro", windows: [{ label: "Weekly limit", usedPercent: 40, resetsAt: null }] } } },
      { key: "good", label: "Healthy tier", weight: 1, usage: { status: "ok", planLabel: "Team", windows: [{ label: "Weekly limit", usedPercent: 30, resetsAt: null }] } },
    ] }] }] };
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing disclosure");
  const slot = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { slot.lifecycle.unmount(); dom.window.localStorage.clear(); });
  const card = await slot.findByRole("button", { name: "Codex" });
  assert.match(card.textContent!, /70%\* · 1\/2/u);
  assert.equal(card.getAttribute("aria-pressed"), "true");
  assert.ok(slot.container.querySelector(".limits-pools"));
});

test("historical model-family quota stays labeled and missing healthy windows stay distinct from query failures", async t => {
  installTestPluginRuntime(); dom.window.localStorage.clear(); dom.window.localStorage.setItem("account-limits.hide-failures", "true");
  const app = await loadPluginApp(() => import("./app.js"));
  const gem = { label: "Gemini Models: Weekly limit", usedPercent: 20, resetsAt: null };
  const cg = { label: "Claude and GPT models: Weekly limit", usedPercent: 80, resetsAt: null };
  const good = (key: string, windows: typeof gem[]) => ({ key, label: key, weight: 1, usage: { status: "ok" as const, planLabel: "Google AI Ultra", windows } });
  const provider = { id: "cliproxy-antigravity", displayName: "Gemini", updatedAt: null, usage: { status: "ok" as const, planLabel: null, windows: [] },
    accounts: [good("Full", [gem, cg]), good("Gem only", [gem]), { key: "history", label: "History", weight: 1,
      usage: { status: "error" as const, message: "unavailable" }, lastKnown: { updatedAt: "2026-11-10T00:00:00Z",
        usage: { status: "ok" as const, planLabel: "Google AI Pro", windows: [gem, cg, { label: "Gemini Models: 5-hour limit", usedPercent: 25, resetsAt: null }] } } }] };
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "proxy", displayName: "Proxy", source: "cliproxy", status: "connected", error: null, providers: [provider] }] };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { slot.lifecycle.unmount(); dom.window.localStorage.clear(); });
  await slot.findByText("Gemini");
  const history = slot.container.querySelector<HTMLDetailsElement>("details.limits-unknown-accounts")!;
  assert.equal(history.open, false);
  assert.match(history.textContent!, /Gem 7d.*周剩余 80%/u);
  assert.match(history.textContent!, /C\/G 7d.*周剩余 20%/u);
  assert.match(history.textContent!, /Gem 5h.*剩余 75%/u);
  const pool = slot.container.querySelector(".limits-pool")!;
  assert.match(pool.textContent!, /1 查询失败 · 1 未返回/u);
});

test("expired and unauthenticated accounts keep their own reasons instead of query-failure usability advice", async t => {
  installTestPluginRuntime(); dom.window.localStorage.clear(); dom.window.localStorage.setItem("account-limits.hide-failures", "false");
  const app = await loadPluginApp(() => import("./app.js"));
  const accounts: AccountLimitsPanelSnapshot["machines"][number]["providers"][number]["accounts"] = [
    { key: "good", label: "Healthy", weight: 1, usage: { status: "ok", planLabel: null, windows: [{ label: "Weekly limit", usedPercent: 30, resetsAt: null }] } },
    ...(["expired", "unauthenticated", "not_installed"] as const).map(status => ({ key: status, label: status, weight: 1, usage: { status } })),
  ];
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "native", displayName: "Native", source: "bb-providers", status: "connected", error: null,
    providers: [{ id: "codex", displayName: "Codex", updatedAt: null, usage: { status: "ok", planLabel: null, windows: [] }, accounts }] }] };
  const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { slot.lifecycle.unmount(); dom.window.localStorage.clear(); });
  await slot.findByText("Codex");
  assert.match(slot.container.textContent!, /登录已过期/u);
  assert.match(slot.container.textContent!, /尚未登录/u);
  assert.match(slot.container.textContent!, /所需组件未安装/u);
  assert.match(slot.container.textContent!, /3 不可用/u);
  assert.doesNotMatch(slot.container.textContent!, /查询失败|不能使用/u);
});

test("legacy flattened success beats an earlier failed-only card as the compact default", async t => {
  installTestPluginRuntime(); dom.window.localStorage.clear(); dom.window.localStorage.setItem("account-limits.hide-failures", "false");
  const app = await loadPluginApp(() => import("./app.js"));
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "native", displayName: "Native", source: "bb-providers", status: "connected", error: null,
    providers: [
      { id: "claude-code", displayName: "Claude", updatedAt: null, usage: { status: "error", message: "lookup unavailable" },
        accounts: [{ key: "failed", label: "Failed", weight: 1, usage: { status: "error", message: "lookup unavailable" } }] },
      { id: "codex", displayName: "Codex", updatedAt: null, accounts: [], usage: { status: "ok", planLabel: null,
        windows: [{ accountLabel: "Legacy", label: "Legacy · Weekly limit", usedPercent: 20, resetsAt: null }] } },
    ] }] };
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing disclosure");
  const slot = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { slot.lifecycle.unmount(); dom.window.localStorage.clear(); });
  const card = await slot.findByRole("button", { name: "Codex" });
  assert.equal(card.getAttribute("aria-pressed"), "true");
  assert.equal(slot.getByRole("button", { name: "Claude" }).getAttribute("aria-pressed"), "false");
  assert.equal(slot.getByRole("progressbar", { name: "7d 剩余额度" }).getAttribute("aria-valuenow"), "80");
});

test("Codex compact selector keeps all accounts in one card and supports hideFreeAccounts", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "pool", source: "account-pool", displayName: "Account Pooler", status: "connected", error: null,
    providers: [{ id: "account-pool:codex", displayName: "Codex", updatedAt: null, usage: { status: "ok", planLabel: null, windows: [] }, accounts: [
      { key: "unknown", label: "Fictional unknown", weight: 1, usage: { status: "error", message: "Offline fixture failure" } },
      { key: "free", label: "Fictional free", weight: 1, usage: { status: "ok", planLabel: "Free", windows: [{ label: "30 day limit", usedPercent: 100, resetsAt: null }] } },
      { key: "pro", label: "Fictional pro", weight: 1, usage: { status: "ok", planLabel: "Pro", windows: [{ label: "Weekly limit", usedPercent: 19, resetsAt: null }] } },
    ] }],
  }] };
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const slot = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
  const card = await slot.findByRole("button", { name: "Codex" });
  assert.equal(slot.container.querySelectorAll(".limits-compact-service").length, 1);
  assert.doesNotMatch(card.textContent!, /3 个账号/u);
  assert.equal(card.querySelector(".limits-compact-service-value")?.textContent, "81%* · 1/3");
  await act(async () => { slot.getByRole("button", { name: "小窗：已用" }).click(); });
  assert.equal(card.querySelector(".limits-compact-service-value")?.textContent, "19%* · 1/3");
  await act(async () => { setAccountDetails(slot, true); });
  assert.equal(slot.container.querySelectorAll(".limits-compact-account").length, 2);
  await act(async () => { slot.getByRole("checkbox", { name: "隐藏失败" }).click(); });
  assert.equal(slot.container.querySelectorAll(".limits-compact-account").length, 3);
  if (snapshot.machines[0]!.providers[0]!.usage.status === "ok") snapshot.machines[0]!.providers[0]!.usage.planLabel = "2/3 accounts";
  const filtered = renderSlot(footer, { dismiss() {} }, { settings: { hideFreeAccounts: true }, rpc: { readAccountLimits: () => snapshot } });
  t.after(() => filtered.lifecycle.unmount());
  const paidCard = await within(filtered.container).findByRole("button", { name: "Codex" });
  assert.match(paidCard.textContent!, /1\/2/u);
  assert.ok(!filtered.container.textContent?.includes("Fictional free"));
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { settings: { hideFreeAccounts: true }, rpc: { readAccountLimits: () => snapshot } });
  t.after(() => full.lifecycle.unmount());
  await within(full.container).findByText("Codex");
  assert.ok(!full.container.textContent?.includes("Fictional free"));
  assert.equal(full.container.querySelector(".limits-provider-count")?.textContent, "1/2");
  assert.equal(snapshot.machines[0]!.providers[0]!.accounts.length, 3);
});

test("compact service cards only span full width when their metrics need overview space", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const snapshot: AccountLimitsPanelSnapshot = { machines: [
    { id: "local", source: "bb-providers", displayName: "Local", status: "connected", error: null, providers: [
      { id: "codex", displayName: "Codex", updatedAt: null, usage: { status: "ok", planLabel: "Pro", windows: [{ accountLabel: null, label: "Weekly limit", usedPercent: 75, resetsAt: null }] }, accounts: [] },
      { id: "codex-l", displayName: "Codex · L", updatedAt: null, usage: { status: "ok", planLabel: "Pro", windows: [{ accountLabel: null, label: "Weekly limit", usedPercent: 0, resetsAt: null }] }, accounts: [] },
    ] },
    { id: "pool", source: "cliproxy", displayName: "Proxy", status: "connected", error: null, providers: [
      { id: "cliproxy-antigravity", displayName: "Gemini Pool", updatedAt: null, usage: { status: "ok", planLabel: null, windows: [] }, accounts: [
        { key: "a1", label: "A1", weight: 1, usage: { status: "ok", planLabel: "Google AI Ultra", windows: [
          { label: "Gemini Models: Weekly limit", usedPercent: 20, resetsAt: null },
          { label: "Claude and GPT models: Weekly limit", usedPercent: 40, resetsAt: null },
        ] } },
        { key: "a2", label: "A2", weight: 1, usage: { status: "ok", planLabel: "Google AI Pro", windows: [
          { label: "Gemini Models: Weekly limit", usedPercent: 60, resetsAt: null },
        ] } },
      ] },
    ] },
  ] };
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const slot = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { slot.lifecycle.unmount(); resetLegacyPreferences(); });
  const multiMetric = await slot.findByRole("button", { name: "Gemini Pool" });
  assert.equal(multiMetric.hasAttribute("data-overview"), true);
  slot.lifecycle.unmount();

  const singleHomeSnapshot: AccountLimitsPanelSnapshot = { machines: [snapshot.machines[0]!] };
  const singleSlot = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => singleHomeSnapshot } });
  t.after(() => singleSlot.lifecycle.unmount());
  const codexCard = await within(singleSlot.container).findByRole("button", { name: "Codex" });
  const codexLCard = within(singleSlot.container).getByRole("button", { name: "Codex · L" });
  assert.equal(codexCard.hasAttribute("data-overview"), false);
  assert.equal(codexLCard.hasAttribute("data-overview"), false);
  singleSlot.lifecycle.unmount();

  const agySnapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "local", source: "bb-providers", displayName: "Local", status: "connected", error: null, providers: [
    { id: "acp-agy", displayName: "Antigravity (AGY)", updatedAt: null, usage: { status: "ok", planLabel: null, windows: [{ accountLabel: null, label: "Weekly limit", usedPercent: 17, resetsAt: null }] }, accounts: [] },
  ] }] };
  const agySlot = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => agySnapshot } });
  t.after(() => agySlot.lifecycle.unmount());
  const agyCard = await within(agySlot.container).findByRole("button", { name: "Antigravity (AGY)" });
  assert.ok(agyCard.querySelector('img[data-provider-brand="antigravity"]'));
});

test("panel stylesheet is injected once in document head across full and compact mounts", async t => {
  installTestPluginRuntime(); resetLegacyPreferences();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const rpc = { readAccountLimits: () => ({ machines: [] }) };
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
  const compact = renderSlot(footer, { dismiss() {} }, { rpc });
  t.after(() => { full.lifecycle.unmount(); compact.lifecycle.unmount(); resetLegacyPreferences(); });
  await within(full.container).findByText(/暂无已接入的额度来源/u);
  assert.equal(dom.window.document.head.querySelectorAll("style[data-account-limits-styles]").length, 1);
  assert.equal(full.container.querySelectorAll("style").length, 0);
  assert.equal(compact.container.querySelectorAll("style").length, 0);
});

test("an unidentified failed Claude account does not split a second pool or compact card, while retaining failure history", async t => {
  installTestPluginRuntime(); dom.window.localStorage.clear();
  const app = await loadPluginApp(() => import("./app.js"));
  const okAccount = (key: string, planLabel: string, usedPercent: number) => ({
    key, label: key, weight: 1,
    usage: { status: "ok" as const, planLabel, windows: [{ label: "Weekly limit", usedPercent, resetsAt: null }] },
  });
  const failedUnknown = {
    key: "bad-unknown", label: "failed@example.test", weight: 1,
    usage: { status: "error" as const, message: "Cliproxy could not read Claude quota (401)." },
    lastKnown: {
      updatedAt: "2026-12-09T10:00:00.000Z",
      usage: { status: "ok" as const, planLabel: "failed@example.test (cached)", windows: [{ label: "Weekly limit", usedPercent: 50, resetsAt: null }] },
    },
  };
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{
    id: "proxy", source: "cliproxy", displayName: "Proxy", status: "connected", error: null,
    providers: [{
      id: "cliproxy-claude", displayName: "Claude", updatedAt: "2026-12-09T14:30:00.000Z",
      usage: { status: "ok", planLabel: "3/4 accounts", windows: [] },
      accounts: [okAccount("u1", "Ultra", 20), okAccount("m1", "Max 5x", 40), okAccount("t1", "Team 5x · team_tier_1", 60), failedUnknown],
    }],
  }] };
  const rpc = { readAccountLimits: () => snapshot };
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const compact = renderSlot(footer, { dismiss() {} }, { rpc });
  t.after(() => { full.lifecycle.unmount(); compact.lifecycle.unmount(); dom.window.localStorage.clear(); });

  await within(full.container).findByText("Claude");
  assert.equal(full.container.querySelectorAll(".limits-pool").length, 1);
  assert.equal(within(full.container).queryByText("套餐未识别"), null);
  assert.match(full.container.textContent!, /覆盖 3\/4/u);
  const fullUnknown = full.container.querySelector<HTMLDetailsElement>("details.limits-unknown-accounts")!;
  assert.equal(fullUnknown.open, false);
  assert.match(fullUnknown.querySelector("summary")!.textContent!, /1 个账号查询失败/u);
  assert.match(fullUnknown.textContent!, /failed@example\.test.*查询失败/u);

  const cards = compact.container.querySelectorAll(".limits-compact-service");
  assert.equal(cards.length, 1);
  assert.equal(within(compact.container).queryByRole("button", { name: /未标套餐|套餐未识别/u }), null);
  assert.match(cards[0]!.textContent!, /\* · 3\/4/u);
  const compactUnknown = compact.container.querySelector<HTMLDetailsElement>("details.limits-unknown-accounts")!;
  assert.equal(compactUnknown.open, false);
  assert.match(compactUnknown.textContent!, /failed@example\.test.*查询失败/u);
  await act(async () => { setAccountDetails(within(compact.container), true); });
  assert.equal(compact.container.querySelectorAll(".limits-compact-account").length, 4);
});

test("an ok Claude account with cached email fallback plan stays merged in the single Claude card and pool", async t => {
  installTestPluginRuntime(); dom.window.localStorage.clear();
  const app = await loadPluginApp(() => import("./app.js"));
  const okAccount = (key: string, planLabel: string, usedPercent: number) => ({
    key, label: key, weight: 1,
    usage: { status: "ok" as const, planLabel, windows: [{ label: "Weekly limit", usedPercent, resetsAt: null }] },
  });
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{
    id: "proxy", source: "cliproxy", displayName: "Proxy", status: "connected", error: null,
    providers: [{
      id: "cliproxy-claude", displayName: "Claude", updatedAt: "2026-12-10T12:00:00.000Z",
      usage: { status: "ok", planLabel: "4/4 accounts", windows: [] },
      accounts: [
        okAccount("u1", "Ultra", 20),
        okAccount("m1", "Max 5x", 40),
        okAccount("t1", "Team 5x · team_tier_1", 0),
        okAccount("cached@example.test", "cached@example.test (cached)", 100),
      ],
    }],
  }] };
  const rpc = { readAccountLimits: () => snapshot };
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const compact = renderSlot(footer, { dismiss() {} }, { rpc });
  t.after(() => { full.lifecycle.unmount(); compact.lifecycle.unmount(); dom.window.localStorage.clear(); });

  await within(full.container).findByText("Claude");
  assert.equal(full.container.querySelectorAll(".limits-pool").length, 1);
  assert.equal(within(full.container).queryByRole("heading", { name: /未标套餐|套餐未识别/u }), null);
  assert.match(full.container.textContent!, /4 个账号汇总/u);
  assert.ok(within(full.container).getByTitle(/另有 1 个账号套餐未识别，按基础权重 ×1 估算/u));
  assert.ok(within(full.container).getByText("含估算"));

  const cards = compact.container.querySelectorAll(".limits-compact-service");
  assert.equal(cards.length, 1);
  assert.equal(cards[0]!.getAttribute("aria-label"), "Claude");
  assert.equal(within(compact.container).queryByRole("button", { name: /未标套餐|套餐未识别/u }), null);
  assert.equal(within(compact.container).getByTitle("4 个账号").textContent, "4");
});

test("只有一批在未来 24 小时内恢复时，括号标注该批倒计时和增量", async t => {
  installTestPluginRuntime(); dom.window.localStorage.clear();
  const now = Date.parse("2026-10-15T21:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const accounts = [5, 27, 73, 95].map((hours, i) => ({
    key: String(i), label: `Demo ${i}`, weight: 1,
    usage: { status: "ok" as const, planLabel: i < 2 ? "Ultra" : "Max 5x", windows: [
      { label: "Weekly limit", usedPercent: 90, resetsAt: new Date(now + hours * 3_600_000).toISOString() },
    ] },
  }));
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "test", source: "cliproxy", displayName: "Demo", status: "connected", error: null,
    providers: [{ id: "cliproxy-claude", displayName: "Claude", updatedAt: new Date(now).toISOString(),
      usage: { status: "ok", planLabel: null, windows: [] }, accounts }] }] };
  const compact = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { compact.lifecycle.unmount(); dom.window.localStorage.clear(); });
  const schedule = await compact.findByRole("group", { name: "预计恢复周额度" });
  const weekly = within(compact.container).getByRole("progressbar", { name: "7d 剩余额度" });
  assert.equal(paintedPercent(weekly), 10);
  assert.equal(paintedPercent(weekly, "striped"), 30);
  assert.equal(schedule.textContent, "5小时后 +30%");
  assert.match(schedule.title, /Demo 1 .*30 个百分点/u);
  assert.equal(schedule.querySelector("svg")!.parentElement!.style.width, "30%");
});

test("小窗跨来源优先排列 Claude、AGY、Codex，其余服务保留原顺序", async t => {
  installTestPluginRuntime(); dom.window.localStorage.clear();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const provider = (id: string, displayName: string) => ({ id, displayName, updatedAt: null, accounts: [],
    usage: { status: "ok" as const, planLabel: null, windows: [{ accountLabel: null, label: "Weekly limit", usedPercent: 10, resetsAt: null }] } });
  const snapshot: AccountLimitsPanelSnapshot = { machines: [
    { id: "local", source: "bb-providers", displayName: "Local", status: "connected", error: null,
      providers: [provider("cursor", "Cursor"), provider("acp-agy", "AGY")] },
    { id: "proxy", source: "cliproxy", displayName: "Proxy", status: "connected", error: null,
      providers: [provider("cliproxy-grok", "Grok"), provider("cliproxy-claude", "Claude")] },
    { id: "pool", source: "account-pool", displayName: "Pool", status: "connected", error: null,
      providers: [provider("account-pool:codex", "Codex")] },
  ] };
  const slot = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => slot.lifecycle.unmount());
  const claude = await slot.findByRole("button", { name: "Claude" });
  assert.equal(claude.getAttribute("aria-pressed"), "true");
  assert.deepEqual(within(slot.getByLabelText("额度服务")).getAllByRole("button").map(button => button.getAttribute("aria-label")),
    ["Claude", "AGY", "Codex", "Cursor", "Grok"]);
});

test("dragging service cards keeps the current details and remembers positions across hidden services and reloads", async t => {
  installTestPluginRuntime();
  dom.window.localStorage.clear();
  dom.window.localStorage.setItem("account-limits.service-order", "invalid");
  t.after(() => dom.window.localStorage.clear());
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const mount = async (names: string[]) => {
    const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "demo", source: "bb-providers", displayName: "Demo",
      status: "connected", error: null, providers: names.map(displayName => ({
        id: displayName.toLowerCase(), displayName, accounts: [], updatedAt: null,
        usage: { status: "ok", planLabel: null, windows: [{ accountLabel: null, label: "Weekly limit", usedPercent: 10, resetsAt: null }] },
      })) }] };
    const slot = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
    const grid = within(await slot.findByLabelText("额度服务"));
    const cards = () => grid.getAllByRole("button").map(button => button.getAttribute("aria-label"));
    return { grid, cards, close: () => slot.lifecycle.unmount() };
  };
  const first = await mount(["Claude", "Codex", "Cursor"]);
  try {
    assert.deepEqual(first.cards(), ["Claude", "Codex", "Cursor"]);
    first.grid.getAllByRole("button").forEach((card, index) => {
      card.getBoundingClientRect = () => new dom.window.DOMRect(index * 100, 0, 100, 64);
    });
    const cursor = first.grid.getByRole("button", { name: "Cursor" });
    await act(async () => { fireEvent.mouseDown(cursor, { clientX: 250, clientY: 30 }); });
    await act(async () => { fireEvent.mouseMove(document, { clientX: 230, clientY: 30 }); });
    await act(async () => { fireEvent.mouseMove(document, { clientX: 50, clientY: 30 }); });
    await act(async () => { fireEvent.mouseUp(document, { clientX: 50, clientY: 30 }); });
    assert.deepEqual(first.cards(), ["Cursor", "Claude", "Codex"]);
    assert.equal(first.grid.getByRole("button", { pressed: true }).getAttribute("aria-label"), "Claude");
  } finally { first.close(); }
  const filtered = await mount(["Codex", "Cursor"]);
  try {
    assert.deepEqual(filtered.cards(), ["Cursor", "Codex"]);
    await act(async () => { fireEvent.keyDown(filtered.grid.getByRole("button", { name: "Codex" }), { key: "ArrowLeft", altKey: true }); });
    assert.deepEqual(filtered.cards(), ["Codex", "Cursor"]);
  } finally { filtered.close(); }
  const reopened = await mount(["Claude", "Cursor", "Codex", "Grok"]);
  try { assert.deepEqual(reopened.cards(), ["Codex", "Claude", "Cursor", "Grok"]); }
  finally { reopened.close(); }
});

test("small recoveries keep their label without a pinched brace or gaps in the fill", { skip: !process.env.CHROME_BIN, timeout: 30_000 }, async t => {
  installTestPluginRuntime();
  dom.window.localStorage.clear();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing disclosure");
  const now = Date.now();
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "demo", displayName: "Demo", source: "cliproxy", status: "connected", error: null,
    providers: [{ id: "cliproxy-codex", displayName: "Codex", updatedAt: new Date(now).toISOString(),
      usage: { status: "ok", planLabel: null, windows: [] },
      accounts: [1, 1].map((usedPercent, index) => ({
        key: String(index), label: `Demo ${index}`, weight: 1,
        usage: { status: "ok", planLabel: "Pro", windows: [
          { label: "Weekly limit", usedPercent, resetsAt: new Date(now + (5 + index) * 86_400_000).toISOString() },
        ] },
      })),
    }] }] };
  const compact = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { compact.lifecycle.unmount(); resetLegacyPreferences(); });
  const rows: string[] = [];
  for (const mode of ["剩余", "已用"]) {
    await act(async () => { compact.getByRole("button", { name: `小窗：${mode}` }).click(); });
    const bar = await compact.findByRole("progressbar", { name: `7d ${mode}额度` });
    const forecast = compact.getByRole("group", { name: "预计恢复周额度" });
    assert.equal(bar.getAttribute("aria-valuenow"), mode === "剩余" ? "99" : "1");
    rows.push(`<section class="limits-panel" style="width:300px;height:auto">${bar.outerHTML}${forecast.outerHTML}</section>`);
  }
  await withBrowser(`<style>${panelStyles}</style>${rows.join("")}`, async ({ evaluate }) => {
    const result = await evaluate(`[...document.querySelectorAll("section")].map(row => {
      const bar = row.querySelector('[role="progressbar"]');
      const group = row.querySelector('[role="group"]');
      const gap = group.querySelector("span").getBoundingClientRect().top - bar.getBoundingClientRect().bottom;
      return {
        text: group.innerText.includes("+0.5%"),
        compact: gap >= 0 && gap < 6 && group.querySelector("svg").getClientRects().length === 0,
        noDividers: [...bar.children].every(part => getComputedStyle(part).boxShadow === "none" &&
          getComputedStyle(part, "::after").content === "none"),
      };
    })`);
    assert.deepEqual(result, rows.map(() => ({ text: true, compact: true, noDividers: true })));
  });
});

test("pool tracks distinguish current quota, forecast and empty space across themes and modes", { skip: !process.env.CHROME_BIN, timeout: 30_000 }, async t => {
  installTestPluginRuntime();
  dom.window.localStorage.clear();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing disclosure");
  const now = Date.now();
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "demo", displayName: "Demo", source: "cliproxy", status: "connected", error: null,
    providers: [{ id: "cliproxy-codex", displayName: "Codex", updatedAt: new Date(now).toISOString(),
      usage: { status: "ok", planLabel: null, windows: [] },
      accounts: [30, 28].map((usedPercent, index) => ({
        key: String(index), label: `Demo ${index}`, weight: 1,
        usage: { status: "ok", planLabel: "Pro", windows: [
          { label: "Weekly limit", usedPercent, resetsAt: new Date(now + (5 + index) * 86_400_000).toISOString() },
        ] },
      })),
    }] }] };
  const rpc = { readAccountLimits: () => snapshot };
  const full = renderSlot(app.navPanels[0]!, { subPath: "" }, { rpc });
  const compact = renderSlot(footer, { dismiss() {} }, { rpc });
  t.after(() => { compact.lifecycle.unmount(); full.lifecycle.unmount(); resetLegacyPreferences(); });
  const rows: string[] = [];
  for (const mode of ["剩余", "已用"]) {
    await act(async () => { within(compact.container).getByRole("button", { name: `小窗：${mode}` }).click(); });
    for (const view of [full, compact]) {
      const scope = within(view.container);
      const bar = await scope.findByRole("progressbar", { name: `7d ${mode}额度` });
      const brace = scope.getByRole("group", { name: "预计恢复周额度" });
      assert.equal(bar.getAttribute("aria-valuenow"), mode === "剩余" ? "71" : "29");
      for (const [surface, ink] of [["#eeece5", "#2e312c"], ["#242424", "#ebdbb2"], ["#f7f2de", "#496e67"]]) {
        rows.push(`<section class="${bar.closest(".limits-panel")!.className}" data-mode="${mode}"
          style="--foreground:${ink};--primary:${ink};--background:${surface};--sidebar:${surface};--muted:${surface};--card:${surface}">
          ${bar.outerHTML}${brace.outerHTML}</section>`);
      }
    }
  }
  const html = `<style>${panelStyles} body {margin:0} section.limits-panel {width:420px;height:30px;padding:5px 10px;overflow:hidden;box-sizing:border-box}</style>${rows.join("")}`;
  await withBrowser(html, async ({ evaluate, screenshot }) => {
    const png = await screenshot();
    const result = await evaluate(`(async () => {
      const img = new Image();
      img.src = "data:image/png;base64,${png}";
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0);
      return [...document.querySelectorAll("section")].map(row => {
        const bar = row.querySelector('[role="progressbar"]').getBoundingClientRect();
        const brace = row.querySelector('svg').getBoundingClientRect();
        const sample = x => ctx.getImageData(x, bar.top + bar.height / 2, 1, 1).data;
        const distance = (a,b) => Math.max(...a.map((v,i) => Math.abs(v - b[i])));
        const at = fraction => sample(bar.left + bar.width * fraction);
        const remaining = row.dataset.mode === "剩余";
        const empty = at(.95);
        const solid = at(remaining ? .4 : .2);
        const shades = Array.from({length: 24}, (_, i) => distance(sample(brace.left + 3 + i), empty));
        return {
          aligned: Math.abs(brace.width / bar.width - .15) < .001 &&
            Math.abs((brace.left - bar.left) / bar.width - (remaining ? .71 : .14)) < .001,
          visible: distance(empty, sample(bar.left - 4)) > 10 && distance(solid, empty) > 50,
          distinct: remaining ? Math.max(...shades) - Math.min(...shades) > 15 :
            distance(at(.07), solid) > 20 && distance(at(.07), empty) > 10,
        };
      });
    })()`);
    assert.deepEqual(result, rows.map(() => ({ aligned: true, visible: true, distinct: true })));
  });
});

test("切换侧栏服务时按钮位置和小窗高度稳定，长账号列表仅在选中时撑开滚动区域", { skip: !process.env.CHROME_BIN, timeout: 30_000 }, async t => {
  installTestPluginRuntime();
  dom.window.localStorage.clear();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const now = Date.now();
  const windowAt = (label: string, hours: number) => ({ label, usedPercent: 30, resetsAt: new Date(now + hours * 3_600_000).toISOString() });
  const provider = (id: string, displayName: string, count: number, windows: ReturnType<typeof windowAt>[]) => ({
    id, displayName, updatedAt: new Date(now).toISOString(), usage: { status: "ok" as const, planLabel: null, windows: [] },
    accounts: Array.from({ length: count }, (_, i) => ({ key: String(i), label: `Demo ${i}`, weight: 1,
      usage: { status: "ok" as const, planLabel: null, windows } })),
  });
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "local", displayName: "Demo", source: "bb-providers", status: "connected", error: null,
    providers: [
      provider("claude-code", "Claude", 8, [windowAt("Weekly limit", 73)]),
      provider("acp-agy", "AGY", 1, [windowAt("Gemini Models: Weekly limit", 110), windowAt("Gemini Models: 5-hour limit", 2),
        windowAt("Claude and GPT models: Weekly limit", 95), windowAt("Claude and GPT models: 5-hour limit", 3)]),
      provider("codex", "Codex", 1, [windowAt("Weekly limit", 87)]),
    ] }] };
  const compact = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { compact.lifecycle.unmount(); dom.window.localStorage.clear(); });
  const root = within(compact.container);
  await root.findByRole("button", { name: "Claude" });
  const panels: string[] = [];
  for (const details of [false, true]) {
    await act(async () => { setAccountDetails(root, details); });
    for (const name of ["Claude", "AGY", "Codex"]) {
      await act(async () => { root.getByRole("button", { name }).click(); });
      if (!details) assert.equal(root.getAllByRole("progressbar").length, name === "AGY" ? 4 : 1);
      panels.push(compact.container.innerHTML);
    }
  }
  assert.equal(compact.inspection.rpcCalls.length, 1);
  const frames = ["20rem", "50svh"].flatMap(cap => panels.map(panel => {
    const html = `<style>body{margin:0}#host{display:flex;flex-direction:column;max-height:${cap};overflow:auto}${panelStyles}</style><div id="host">${panel}</div>`;
    return `<iframe width="312" height="1240" srcdoc="${html.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`;
  }));
  await withBrowser(frames.join(""), async ({ evaluate }) => {
    const rows = await evaluate(`[...document.querySelectorAll("iframe")].map(frame => {
      const host = frame.contentDocument.getElementById("host");
      const button = host.querySelector('button[aria-label="AGY"]');
      return [host.clientHeight, Math.round(host.getBoundingClientRect().bottom - button.getBoundingClientRect().top), host.scrollHeight];
    })`) as number[][];
    for (const index of [0, 3, 6, 9]) {
      const positions = rows.slice(index, index + 3).map(row => row.slice(0, 2));
      assert.deepEqual(positions, Array(3).fill(positions[0]), JSON.stringify(rows));
    }
    assert.ok(rows[9]![2]! > rows[9]![0]!);
    assert.equal(rows[11]![2], rows[11]![0]);
  });
});

test("精简小窗将来源刷新错误折叠为上下文行提示并可展开，且内建 Antigravity 去重自定义 AGY 并配对 Five Hour Limit", async t => {
  installTestPluginRuntime();
  dom.window.localStorage.clear();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const now = Date.now();
  const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  const snapshot: AccountLimitsPanelSnapshot = { machines: [
    { id: "proxy", source: "cliproxy", displayName: "Proxy", status: "connected",
      error: "刷新失败，正在显示缓存：cliproxy-credential-query-403", providers: [{
        id: "cliproxy-claude", displayName: "Claude", updatedAt: new Date(now).toISOString(),
        usage: { status: "ok", planLabel: null, windows: [] },
        accounts: [{ key: "a", label: "Demo", weight: 1, usage: { status: "ok", planLabel: "Pro", windows: [{ label: "Weekly limit", usedPercent: 40, resetsAt: at(72) }] } }],
      }] },
    { id: "bb:local", source: "bb-providers", displayName: "Local", status: "connected", error: null, providers: [
      { id: "acp-antigravity", displayName: "Antigravity", updatedAt: new Date(now).toISOString(),
        usage: { status: "ok", planLabel: null, windows: [] },
        accounts: [{ key: "acp-antigravity", label: "Antigravity", weight: 1, usage: { status: "ok", planLabel: null, windows: [
          { label: "Gemini Models: Weekly Limit", usedPercent: 34.98, resetsAt: at(100) },
          { label: "Gemini Models: Five Hour Limit", usedPercent: 32, resetsAt: at(2) },
          { label: "Claude and GPT models: Weekly Limit", usedPercent: 87.61, resetsAt: at(90) },
          { label: "Claude and GPT models: Five Hour Limit", usedPercent: 8, resetsAt: at(3) },
        ] } }] },
      { id: "acp-agy", displayName: "Antigravity (AGY)", updatedAt: new Date(now).toISOString(),
        usage: { status: "ok", planLabel: null, windows: [] },
        accounts: [{ key: "acp-agy", label: "Antigravity (AGY)", weight: 1, usage: { status: "ok", planLabel: null, windows: [
          { label: "Gemini Models: Weekly limit", usedPercent: 36, resetsAt: at(100) },
          { label: "Gemini Models: 5-hour limit", usedPercent: 32, resetsAt: at(2) },
        ] } }] },
    ] },
  ] };
  const compact = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { compact.lifecycle.unmount(); dom.window.localStorage.clear(); });
  const root = within(compact.container);
  await root.findByRole("button", { name: "Claude" });
  assert.ok(root.getByRole("button", { name: "Antigravity" }));
  assert.equal(root.queryByRole("button", { name: "Antigravity (AGY)" }), null);

  // Machine error stays collapsed into the context row until toggled.
  assert.equal(root.queryByRole("alert"), null);
  const toggle = root.getByRole("button", { name: "查看错误详情：刷新失败，正在显示缓存：cliproxy-credential-query-403" });
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(toggle.getAttribute("title"), "刷新失败，正在显示缓存：cliproxy-credential-query-403");
  await act(async () => { toggle.click(); });
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(root.getByRole("alert").textContent, "刷新失败，正在显示缓存：cliproxy-credential-query-403");
  await act(async () => { toggle.click(); });
  assert.equal(root.queryByRole("alert"), null);
  assert.equal(compact.inspection.rpcCalls.length, 1);

  // Multi-metric compact cards round to whole percentages so both icons fit horizontally.
  const antigravityCard = root.getByRole("button", { name: "Antigravity" });
  assert.equal(within(antigravityCard).getByTitle("Gemini 周额度").textContent, "65%");
  assert.equal(within(antigravityCard).getByTitle("Claude / GPT 周额度").textContent, "12%");

  // First-party Antigravity pairs Five Hour Limit beneath the two weekly bars instead of falling into otherWindows.
  await act(async () => { antigravityCard.click(); });
  const activePane = compact.container.querySelector('.limits-compact-pane[aria-hidden="false"]') as HTMLElement;
  assert.equal(activePane.querySelectorAll(".limits-meter-track").length, 2);
  assert.equal(activePane.querySelectorAll(".limits-other-windows").length, 0);
  assert.ok(within(activePane).getByRole("list", { name: "Gem 5h 短期限制" }));
  assert.ok(within(activePane).getByRole("list", { name: "C/G 5h 短期限制" }));
});

test("小窗双指标 Antigravity 卡片在常见侧栏宽度下保持单行横向展示", { skip: !process.env.CHROME_BIN, timeout: 30_000 }, async t => {
  installTestPluginRuntime();
  dom.window.localStorage.clear();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const now = Date.now();
  const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  const single = (id: string, displayName: string, usedPercent: number) => ({
    id, displayName, updatedAt: new Date(now).toISOString(), usage: { status: "ok" as const, planLabel: null, windows: [] },
    accounts: [{ key: id, label: displayName, weight: 1, usage: { status: "ok" as const, planLabel: null, windows: [{ label: "Weekly limit", usedPercent, resetsAt: at(72) }] } }],
  });
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "bb:local", source: "bb-providers", displayName: "Local", status: "connected", error: null, providers: [
    single("claude-code", "Claude", 78.9),
    { id: "acp-antigravity", displayName: "Antigravity", updatedAt: new Date(now).toISOString(), usage: { status: "ok", planLabel: null, windows: [] },
      accounts: [{ key: "acp-antigravity", label: "Antigravity", weight: 1, usage: { status: "ok", planLabel: null, windows: [
        { label: "Gemini Models: Weekly Limit", usedPercent: 34.98, resetsAt: at(100) },
        { label: "Claude and GPT models: Weekly Limit", usedPercent: 87.61, resetsAt: at(90) },
      ] } }] },
    single("codex", "Codex", 100),
    single("acp-grok", "Grok", 12),
  ] }] };
  const compact = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { compact.lifecycle.unmount(); dom.window.localStorage.clear(); });
  const root = within(compact.container);
  await root.findByRole("button", { name: "Antigravity" });
  await act(async () => { root.getByRole("button", { name: "小窗：已用" }).click(); });
  const html = `<style>body{margin:0;font-family:system-ui,sans-serif}${panelStyles}</style>${compact.container.innerHTML}`;
  const frames = [280, 312, 390, 412, 444, 460].map(width =>
    `<iframe width="${width}" height="400" srcdoc="${html.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`,
  ).join("");
  await withBrowser(frames, async ({ evaluate }) => {
    const rows = await evaluate(`[...document.querySelectorAll("iframe")].map(frame => {
      const card = frame.contentDocument.querySelector('button[aria-label="Antigravity"]');
      const metrics = [...card.querySelectorAll(".limits-compact-service-metric")].map(el => el.getBoundingClientRect());
      return { width: Number(frame.width), cardWidth: Math.round(card.getBoundingClientRect().width), sameRow: Math.abs(metrics[0].top - metrics[1].top) <= 1 };
    })`) as Array<{ width: number; cardWidth: number; sameRow: boolean }>;
    for (const row of rows) assert.equal(row.sameRow, true, JSON.stringify(row));
  });
});

test("精简小窗将失败账号的历史提示折叠在主进度条下方，默认单行且展开后逐窗紧凑排版", { skip: !process.env.CHROME_BIN, timeout: 30_000 }, async t => {
  installTestPluginRuntime();
  dom.window.localStorage.clear();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing compact panel");
  const now = Date.now();
  const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  const okAccount = (key: string, used: number) => ({
    key, label: key, weight: 1,
    usage: { status: "ok" as const, planLabel: "Max 5x", windows: [{ label: "Weekly limit", usedPercent: used, resetsAt: at(72) }] },
  });
  const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "proxy", source: "cliproxy", displayName: "Proxy", status: "connected", error: null, providers: [{
    id: "cliproxy-claude", displayName: "Claude", updatedAt: new Date(now).toISOString(),
    usage: { status: "ok", planLabel: "5/6 accounts", windows: [] },
    accounts: [
      okAccount("ok-1@example.test", 30), okAccount("ok-2@example.test", 30), okAccount("ok-3@example.test", 30),
      okAccount("ok-4@example.test", 31), okAccount("ok-5@example.test", 30.5),
      {
        key: "failed-account", label: "demo.failed@example.test", weight: 1,
        usage: { status: "error", message: "Cliproxy could not read Claude quota (401)." },
        lastKnown: {
          updatedAt: at(-24),
          usage: {
            status: "ok", planLabel: "Max 5x",
            windows: [
              { label: "5-hour limit", usedPercent: 31, resetsAt: at(-12) },
              { label: "Weekly limit", usedPercent: 11, resetsAt: at(48) },
              { label: "Opus 7d", usedPercent: 2, resetsAt: at(-2) },
            ],
          },
        },
      },
    ],
  }] }] };
  const compact = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
  t.after(() => { compact.lifecycle.unmount(); dom.window.localStorage.clear(); });
  const root = within(compact.container);
  await root.findByRole("button", { name: "Claude" });
  await act(async () => { root.getByRole("button", { name: "小窗：已用" }).click(); });
  const details = compact.container.querySelector<HTMLDetailsElement>("details.limits-unknown-accounts")!;
  assert.equal(details.open, false);
  assert.match(details.textContent!, /5h.*已用 31%.*已过重置，待更新/u);
  assert.match(details.textContent!, /7d.*周已用 11%/u);
  assert.match(details.textContent!, /Opus 7d.*已用 2%.*已过重置，待更新/u);

  const html = `<style>body{margin:0;font-family:system-ui,sans-serif}${panelStyles}</style>${compact.container.innerHTML}`;
  const frames = [280, 360].map(width =>
    `<iframe width="${width}" height="520" srcdoc="${html.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`,
  ).join("");
  await withBrowser(frames, async ({ evaluate }) => {
    const rows = await evaluate(`[...document.querySelectorAll("iframe")].map(frame => {
      const doc = frame.contentDocument;
      const meter = doc.querySelector(".limits-meter");
      const unknown = doc.querySelector("details.limits-unknown-accounts");
      const collapsedRect = unknown.getBoundingClientRect();
      const belowMeter = meter.getBoundingClientRect().bottom <= collapsedRect.top + 1;
      unknown.open = true;
      const windowRows = [...unknown.querySelectorAll(".limits-unknown-window")].map(el => ({
        height: Math.round(el.getBoundingClientRect().height),
        overflow: el.scrollWidth > el.clientWidth + 1,
      }));
      return { width: Number(frame.width), belowMeter, collapsedHeight: Math.round(collapsedRect.height), windowRows };
    })`) as Array<{ width: number; belowMeter: boolean; collapsedHeight: number; windowRows: Array<{ height: number; overflow: boolean }> }>;
    for (const row of rows) {
      assert.equal(row.belowMeter, true, JSON.stringify(row));
      assert.ok(row.collapsedHeight <= 34, `collapsed disclosure should be one compact row: ${JSON.stringify(row)}`);
      assert.equal(row.windowRows.length, 3);
      for (const item of row.windowRows) {
        assert.ok(item.height <= 22, `window row should stay single-line: ${JSON.stringify(row)}`);
        assert.equal(item.overflow, false, JSON.stringify(row));
      }
    }
  });
});
