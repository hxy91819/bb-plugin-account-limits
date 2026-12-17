import assert from "node:assert/strict";
import { test } from "node:test";
import { createQuotaAlertTracker, createQuotaUiStore, visibleQuota, compactPoolSummaries, compactServiceSummaries, formatQuotaPercent, quotaWindowPeriod, quotaAlerts, quotaTone, weeklyPaceAdvice, orderAccountsByReset } from "./quota-presentation.js";
import type { AccountLimitsPanelSnapshot, QuotaAccount } from "./contract.js";
import type { WeeklyPace } from "./weekly-pace.js";

const snapshot = (usedPercent = 85, includeFailure = false): AccountLimitsPanelSnapshot => ({ machines: [{ id: "local", source: "bb-providers", displayName: "Local", status: "connected", error: null,
  providers: [{ id: "codex", displayName: "Codex", updatedAt: null, usage: { status: "ok", planLabel: null, windows: [] }, accounts: [
    { key: "healthy", label: "Healthy", weight: 1, updatedAt: null, usage: { status: "ok", planLabel: null, windows: [{ id: "weekly", label: "Weekly limit", usedPercent, resetsAt: null }] } },
    ...(includeFailure ? [{ key: "failed", label: "Failed", weight: 1, usage: { status: "expired" as const } }] : []),
  ] }] }] });

test("failure hiding retains pool membership while hiding failed providers and machines", () => {
  const data = snapshot(85, true);
  data.machines.push({ id: "bad", displayName: "Bad", status: "error", error: "offline", providers: [] });
  const filtered = visibleQuota(data, true)!;
  assert.equal(filtered.machines.length, 1);
  assert.equal(filtered.machines[0]!.providers[0]!.accounts.length, 2);
  assert.equal(data.machines[0]!.providers[0]!.accounts.length, 2);
  assert.equal(visibleQuota(data, false), data);
});

test("shared quota store deduplicates concurrent loads and recovers after synchronous RPC failure", async () => {
  const store = createQuotaUiStore();
  let finish!: (value: AccountLimitsPanelSnapshot) => void;
  let reads = 0;
  const read = () => { reads++; return new Promise<AccountLimitsPanelSnapshot>(resolve => { finish = resolve; }); };
  const a = store.refresh(read);
  const b = store.refresh(read);
  assert.equal(a, b);
  await Promise.resolve();
  assert.equal(reads, 1);
  finish(snapshot());
  await a;
  await store.refresh(() => { throw new Error("offline"); });
  assert.equal(store.getSnapshot().error, "offline");
  assert.equal(store.getSnapshot().snapshot!.machines.length, 1);
  await store.refresh(async () => ({ machines: [] }));
  assert.equal(store.getSnapshot().error, null);
  assert.equal(store.getSnapshot().loading, false);
});

test("quota reminders fire once per crossed threshold, re-arm after recovery, and ignore errors and overdue windows", () => {
  const track = createQuotaAlertTracker();
  assert.equal(track(snapshot(79)).length, 0);
  assert.equal(track(snapshot(80))[0]!.level, 1);
  assert.equal(track(snapshot(90)).length, 0);
  assert.equal(track(snapshot(95))[0]!.level, 2);
  assert.equal(track(snapshot(100)).length, 0);
  assert.equal(track(snapshot(20)).length, 0);
  assert.equal(track(snapshot(85))[0]!.level, 1);
  const cached = snapshot(99); cached.machines[0]!.error = "Showing cache";
  assert.equal(track(cached).length, 0);
  const expired = snapshot(100);
  const usage = expired.machines[0]!.providers[0]!.accounts[0]!.usage;
  if (usage.status === "ok") usage.windows[0]!.resetsAt = "2000-01-01T00:00:00Z";
  assert.equal(track(expired).length, 0);
});

test("Cursor budget summaries and threshold reminders retain independent identities and omit absent metrics", () => {
  const data = snapshot();
  const provider = data.machines[0]!.providers[0]!;
  provider.id = "acp-cursor-sdk";
  provider.displayName = "Cursor (SDK)";
  provider.accounts = [{ key: "cursor", label: "Cursor (SDK)", weight: 1, usage: { status: "ok", planLabel: "Team", windows: [
    { label: "Plan usage", usedPercent: 23, resetsAt: null },
    { label: "On-demand spend", usedPercent: 81, resetsAt: null },
  ] } }];
  assert.deepEqual(compactPoolSummaries(provider, Date.now()).map(metric => [metric.label, metric.usedPercent]), [["套餐", 23], ["按量", 81]]);
  const track = createQuotaAlertTracker();
  const baseline = structuredClone(data);
  if (baseline.machines[0]!.providers[0]!.accounts[0]!.usage.status === "ok") baseline.machines[0]!.providers[0]!.accounts[0]!.usage.windows[1]!.usedPercent = 79;
  assert.equal(track(baseline).length, 0);
  const alerts = track(data);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0]!.title, /按量预算 已用 81%/u);
  assert.doesNotMatch(alerts[0]!.title, /套餐额度/u);
  const usage = provider.accounts[0]!.usage;
  if (usage.status !== "ok") throw new Error("fixture failed");
  usage.windows[0]!.usedPercent = 95;
  const planAlerts = track(data);
  assert.equal(planAlerts.length, 1);
  assert.match(planAlerts[0]!.title, /套餐额度 已用 95%/u);
  usage.windows.pop();
  assert.deepEqual(compactPoolSummaries(provider, Date.now()).map(metric => metric.label), ["套餐"]);
});

const withCodexPool = () => {
  const data = snapshot();
  data.machines[0]!.providers[0]!.accounts[0]!.accountKey = "openai:chatgpt:shared";
  const pool = structuredClone(data.machines[0]!);
  pool.id = "pool"; pool.source = "account-pool";
  pool.providers[0]!.id = "account-pool:codex";
  data.machines.push(pool);
  const cursor = structuredClone(data.machines[0]!.providers[0]!);
  cursor.id = "acp-cursor-sdk"; cursor.displayName = "Cursor (SDK)";
  data.machines[0]!.providers.push(cursor);
  return data;
};

test("usable Codex pool replaces native Codex in both display modes and reminders while retaining Cursor and raw data", () => {
  const data = withCodexPool();
  const raw = structuredClone(data);
  for (const hideFailures of [true, false]) {
    const visible = visibleQuota(data, hideFailures)!;
    assert.deepEqual(visible.machines.flatMap(machine => machine.providers.map(provider => provider.id)), ["acp-cursor-sdk", "account-pool:codex"]);
  }
  const track = createQuotaAlertTracker();
  const low = structuredClone(data);
  for (const machine of low.machines) for (const provider of machine.providers) for (const account of provider.accounts) {
    if (account.usage.status === "ok") for (const window of account.usage.windows) window.usedPercent = 79;
  }
  track(low);
  const alerts = track(data);
  assert.equal(alerts.length, 2);
  assert.deepEqual(data, raw);
});

test("native Codex remains a fallback for unavailable, cached, empty or non-Codex pools", () => {
  for (const kind of ["offline", "cached", "empty", "failed", "claude"] as const) {
    const data = withCodexPool();
    const pool = data.machines[1]!;
    if (kind === "offline") pool.status = "disconnected";
    if (kind === "cached") pool.error = "Showing cached usage";
    if (kind === "empty") pool.providers = [];
    if (kind === "failed") pool.providers[0]!.accounts = [];
    if (kind === "claude") pool.providers[0]!.id = "account-pool:claude-code";
    for (const hideFailures of [true, false]) assert(visibleQuota(data, hideFailures)!.machines[0]!.providers.some(provider => provider.id === "codex"), kind);
  }
});


test("compact Claude pools keep unknown weeks and model caps outside the measured all-model week", () => {
  const data = snapshot(); const provider = data.machines[0]!.providers[0]!;
  provider.id = "cliproxy-claude";
  const make = (key: string, weight: number, weekly: number | null) => ({ key, label: key, weight,
    usage: { status: "ok" as const, planLabel: null, windows: [
      ...(weekly === null ? [] : [{ label: "Weekly limit", usedPercent: weekly, resetsAt: null }]),
      { label: "5-hour limit", usedPercent: 100, resetsAt: null },
      { label: "Weekly scoped limit", usedPercent: 100, resetsAt: null },
    ] } });
  provider.accounts = [make("empty", 1, 100), make("full", 3, 0), make("unknown-team", 100, null)];
  const raw = structuredClone(provider);
  const summaries = compactPoolSummaries(provider, Date.now());
  assert.deepEqual(summaries.map(metric => [metric.label, metric.usedPercent]), [["周", 25]]);
  assert.equal(summaries[0]!.partial, true);
  assert.match(summaries[0]!.detail, /覆盖 2\/3/u);
  assert.match(summaries[0]!.detail, /1 个账号未返回总周额度/u);
  assert.deepEqual(provider, raw);
  for (const id of ["claude", "claude-code", "cliproxy-claude", "account-pool:claude-code"]) {
    provider.id = id;
    assert.deepEqual(compactPoolSummaries(provider, Date.now()).map(metric => [metric.usedPercent, metric.partial]), [[25, true]]);
  }
  provider.accounts = [make("full", 3, 0), { key: "failed", label: "Failed", weight: 100,
    usage: { status: "error", message: "Unavailable" } }];
  assert.deepEqual(compactPoolSummaries(provider, Date.now()).map(metric => [metric.usedPercent, metric.partial]), [[0, true]]);
  provider.accounts = [make("only-unknown", 1, null)];
  assert.deepEqual(compactPoolSummaries(provider, Date.now()).map(metric => [metric.usedPercent, metric.partial]), [[null, false]]);
});

test("compact model-family weeks and Cursor budgets use independent weighted pool denominators", () => {
  const provider = snapshot().machines[0]!.providers[0]!;
  provider.id = "cliproxy-antigravity";
  const make = (key: string, weight: number, gem: number, partner: number) => ({ key, label: key, weight,
    usage: { status: "ok" as const, planLabel: null, windows: [
      { label: "Gemini Models: Weekly limit", usedPercent: gem, resetsAt: null },
      { label: "Claude and GPT models: Weekly limit", usedPercent: partner, resetsAt: null },
      { label: "Gemini Models: 5-hour limit", usedPercent: 100, resetsAt: null },
    ] } });
  provider.accounts = [make("a", 1, 100, 10), make("b", 3, 0, 90)];
  assert.deepEqual(compactPoolSummaries(provider, Date.now()).map(metric => [metric.label, metric.usedPercent]), [["Gem周", 25], ["C/G周", 70]]);
  provider.id = "acp-cursor-sdk";
  for (const account of provider.accounts) if (account.usage.status === "ok") {
    account.usage.windows[0]!.label = "Plan usage";
    account.usage.windows[1]!.label = "On-demand spend";
    account.usage.windows.pop();
  }
  assert.deepEqual(compactPoolSummaries(provider, Date.now()).map(metric => [metric.label, metric.usedPercent]), [["套餐", 25], ["按量", 70]]);
});

test("compact pools preserve legacy accounts and never substitute 5h for an unknown week", () => {
  const provider = snapshot().machines[0]!.providers[0]!;
  provider.accounts = [];
  provider.usage = { status: "ok", planLabel: null, windows: [
    { accountLabel: "A", label: "A · Weekly limit", usedPercent: 100, resetsAt: null },
    { accountLabel: "B", label: "B · Weekly limit", usedPercent: 0, resetsAt: null },
  ] };
  assert.deepEqual(compactPoolSummaries(provider, Date.now()).map(metric => metric.usedPercent), [50]);
  provider.usage.windows = provider.usage.windows.map(window => ({ ...window, label: window.label.replace("Weekly limit", "5-hour limit") }));
  const short = compactPoolSummaries(provider, Date.now());
  assert.equal(short[0]!.usedPercent, null);
  assert.equal(short[0]!.fullLabel, "周额度未返回");
  provider.usage = { status: "error", message: "Unavailable" };
  assert.deepEqual(compactPoolSummaries(provider, Date.now()), []);
});


test("persistent reminders use stable window identities and known reset cycles across tracker instances", () => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
  const data = snapshot(85); const usage = data.machines[0]!.providers[0]!.accounts[0]!.usage;
  if (usage.status !== "ok") throw new Error("Invalid fixture");
  usage.windows.push({ id: "session", label: "5-hour limit", usedPercent: 85, resetsAt: null });
  const existingPage = createQuotaAlertTracker(storage);
  const secondPage = createQuotaAlertTracker(storage);
  assert.equal(existingPage(data).length, 0);
  usage.windows.reverse();
  assert.equal(secondPage(data).length, 0);
  const week = usage.windows.find(window => window.id === "weekly")!;
  const reset = new Date(Date.now() + 7 * 86_400_000).toISOString();
  week.resetsAt = reset;
  assert.equal(existingPage(data).length, 0);
  week.resetsAt = reset.replace("Z", "+00:00");
  assert.equal(existingPage(data).length, 0);
  week.resetsAt = new Date(Date.parse(reset) + 7 * 86_400_000).toISOString();
  assert.equal(existingPage(data).length, 1);
  usage.windows.push({ ...week, usedPercent: 0 });
  assert.equal(existingPage(data).length, 0);
  assert.equal(existingPage(data).length, 0);
});

test("invalid or unavailable reminder storage preserves per-page deduplication without crashing", () => {
  for (const initial of ["broken JSON", JSON.stringify([["fake", { level: 9, resetsAt: null }]])]) {
    let value = initial;
    const storage = { getItem: () => value, setItem: (_key: string, next: string) => { value = next; } };
    const track = createQuotaAlertTracker(storage);
    assert.equal(track(snapshot()).length, 0);
    assert.equal(track(snapshot(96)).length, 1);
    assert.equal(track(snapshot(96)).length, 0);
    assert.equal(createQuotaAlertTracker(storage)(snapshot(96)).length, 0);
  }
  const unavailable = { getItem: (): string | null => { throw new Error("Storage blocked"); }, setItem: () => { throw new Error("Storage full"); } };
  const track = createQuotaAlertTracker(unavailable);
  assert.equal(track(snapshot()).length, 0);
  assert.equal(track(snapshot(96)).length, 1);
  assert.equal(track(snapshot(96)).length, 0);
});

test("failed and empty startup observations do not turn the first available quota into a new alert", () => {
  const track = createQuotaAlertTracker();
  assert.equal(track({ machines: [] }).length, 0);
  const failed = snapshot(96); failed.machines[0]!.error = "Cached quota";
  assert.equal(track(failed).length, 0);
  assert.equal(track(snapshot(85)).length, 0);
  assert.equal(track(snapshot(96)).length, 1);
  assert.equal(track(snapshot(96)).length, 0);
});

test("a quota window discovered after startup is seeded quietly before later threshold crossings", () => {
  const track = createQuotaAlertTracker();
  const data = snapshot(20);
  assert.equal(track(data).length, 0);
  const usage = data.machines[0]!.providers[0]!.accounts[0]!.usage;
  if (usage.status !== "ok") throw new Error("Invalid fixture");
  usage.windows.push({ id: "new-session", label: "5-hour limit", usedPercent: 85, resetsAt: null });
  assert.equal(track(data).length, 0);
  usage.windows[1]!.usedPercent = 96;
  assert.equal(track(data).length, 1);
});

test("quota percentages distinguish small values from exact zero and full capacity", () => {
  for (const [value, expected] of [[0, "0"], [0.001, "<0.1"], [0.1, "0.1"], [0.328685, "0.3"], [1, "1"], [25.3, "25"], [99.671315, "99.7"], [99.99, ">99.9"], [100, "100"]] as const) {
    assert.equal(formatQuotaPercent(value), expected);
  }
});

test("missing Claude weeks are marked inside the single provider pool", () => {
  const provider = snapshot().machines[0]!.providers[0]!; provider.id = "cliproxy-claude";
  const make = (key: string, planLabel: string, weekly: boolean) => ({ key, label: key, weight: 1,
    usage: { status: "ok" as const, planLabel, windows: [{ label: weekly ? "Weekly limit" : "Weekly scoped limit", usedPercent: 30, resetsAt: null }] } });
  provider.accounts = [make("pro-weekly", "Pro", true), make("pro-scoped", "Pro", false), make("team-scoped", "Team", false)];
  const metrics = compactPoolSummaries(provider, Date.now());
  assert.equal(metrics.length, 1);
  assert.equal(metrics[0]!.usedPercent, 30); assert.equal(metrics[0]!.partial, true);
  assert.match(metrics[0]!.detail, /覆盖 1\/3/u); assert.match(metrics[0]!.detail, /2 个账号未返回/u);
});

test("pool formatting retains one decimal without changing account display or raw values", () => {
  assert.equal(formatQuotaPercent(19 / 3, 1), "6.3");
  assert.equal(formatQuotaPercent(100 - 19 / 3, 1), "93.7");
  assert.equal(formatQuotaPercent(19 / 3), "6");
  for (const [value, expected] of [[0, "0"], [100, "100"], [0.01, "<0.1"], [99.99, ">99.9"], [20, "20"]] as const) {
    assert.equal(formatQuotaPercent(value, 1), expected);
  }
});

test("session presentation pairs raw, pooled and model-qualified labels without crossing families", () => {
  for (const label of ["5-hour limit", "Five-hour limit", "5h", "session"]) assert.deepEqual(quotaWindowPeriod(label), { family: "", period: "5h" });
  assert.deepEqual(quotaWindowPeriod("Gemini Models: Weekly limit"), { family: "Gem", period: "7d" });
  assert.deepEqual(quotaWindowPeriod("Gem 5h"), { family: "Gem", period: "5h" });
  assert.deepEqual(quotaWindowPeriod("C/G 7d"), { family: "C/G", period: "7d" });
  assert.deepEqual(quotaWindowPeriod("5-hour limit · demo-model"), { family: "demo-model", period: "5h" });
  assert.deepEqual(quotaWindowPeriod("Weekly limit · demo-model"), { family: "demo-model", period: "7d" });
  assert.equal(quotaWindowPeriod("Weekly scoped limit"), null);
  const provider = snapshot().machines[0]!.providers[0]!;
  provider.accounts = provider.accounts.slice(0, 1);
  if (provider.accounts[0]!.usage.status !== "ok") throw new Error("Fixture");
  provider.accounts[0]!.usage.windows = [{ label: "5-hour limit · demo-model", usedPercent: 80, resetsAt: null }];
  assert.equal(compactPoolSummaries(provider, Date.now())[0]!.usedPercent, null);
});

const poolAlertSnapshot = (used: number[], options: { weights?: number[]; plans?: string[]; resets?: Array<string | null> } = {}) => {
  const data = snapshot();
  data.machines[0]!.providers[0]!.accounts = used.map((usedPercent, i) => ({ key: `account-${i}`, label: `Private account ${i}`, weight: options.weights?.[i] ?? 1,
    usage: { status: "ok", planLabel: options.plans?.[i] ?? null, windows: [{ id: "weekly", label: "Weekly limit", usedPercent, resetsAt: options.resets?.[i] ?? null }] } }));
  return data;
};

test("pool reminders use capacity weights and emit once per pool threshold, never per account", () => {
  const track = createQuotaAlertTracker();
  assert.equal(track(poolAlertSnapshot([0, 0, 0])).length, 0);
  assert.equal(track(poolAlertSnapshot([100, 0, 0])).length, 0, "One exhausted account does not make the pool low");
  const crossed = track(poolAlertSnapshot([100, 100, 40]));
  assert.equal(crossed.length, 1); assert.equal(crossed[0]!.level, 1);
  assert.match(crossed[0]!.title, /资源池.*已用 80%.*3 个账号汇总/u);
  assert.doesNotMatch(crossed[0]!.title, /Private account/u);
  assert.equal(track(poolAlertSnapshot([100, 100, 40])).length, 0);
  assert.equal(track(poolAlertSnapshot([100, 100, 85]))[0]!.level, 2);
  assert.equal(track(poolAlertSnapshot([100, 100, 100])).length, 0);
  const weighted = createQuotaAlertTracker();
  weighted(poolAlertSnapshot([0, 0], { weights: [1, 3] }));
  assert.equal(weighted(poolAlertSnapshot([100, 0], { weights: [1, 3] })).length, 0);
  assert.match(weighted(poolAlertSnapshot([100, 74], { weights: [1, 3] }))[0]!.title, /80.5%/u);
});

test("pool notification identities isolate model families and sources within one provider pool", () => {
  const data = poolAlertSnapshot([79, 79, 79], { plans: ["Google AI Ultra", "Google AI Ultra", "Google AI Pro"] });
  const provider = data.machines[0]!.providers[0]!;
  provider.id = "cliproxy-antigravity"; provider.displayName = "Gemini";
  for (const account of provider.accounts) if (account.usage.status === "ok") account.usage.windows = [
    { label: "Gemini Models: Weekly limit", usedPercent: 79, resetsAt: null },
    { label: "Claude and GPT models: Weekly limit", usedPercent: 79, resetsAt: null },
  ];
  const track = createQuotaAlertTracker(); track(data);
  const first = provider.accounts[0]!.usage, second = provider.accounts[1]!.usage, pro = provider.accounts[2]!.usage;
  if (first.status !== "ok" || second.status !== "ok" || pro.status !== "ok") throw new Error("Fixture");
  first.windows[0]!.usedPercent = 82; second.windows[0]!.usedPercent = 82; pro.windows[0]!.usedPercent = 82;
  first.windows[1]!.usedPercent = 96; second.windows[1]!.usedPercent = 96; pro.windows[1]!.usedPercent = 96;
  const alerts = track(data);
  assert.equal(alerts.length, 2);
  assert.ok(alerts.some(a => /Gem.*82%.*3 个账号汇总/u.test(a.title)));
  assert.ok(alerts.some(a => /C\/G.*96%.*3 个账号汇总/u.test(a.title)));
  const other = structuredClone(data.machines[0]!); other.source = "cliproxy"; other.id = "other";
  data.machines.push(other); track(data); // A newly seen resource pool seeds quietly.
  other.providers[0]!.accounts.forEach(a => { if (a.usage.status === "ok") a.usage.windows.forEach(w => { w.usedPercent = 100; }); });
  const independent = track(data);
  assert.equal(independent.length, 1);
  assert.ok(independent.every(a => JSON.parse(a.key).includes("other")));
});

test("staggered account resets do not re-notify an unchanged pool level; shared resets can re-arm", () => {
  const now = Date.now();
  const at = (h: number) => new Date(now + h * 3_600_000).toISOString();
  const options = { resets: [at(1), at(3), at(6)] };
  const track = createQuotaAlertTracker(); track(poolAlertSnapshot([79, 79, 79], options));
  assert.equal(track(poolAlertSnapshot([85, 85, 85], options)).length, 1);
  assert.equal(track(poolAlertSnapshot([85, 85, 85], { resets: [at(7), options.resets[1]!, options.resets[2]!] })).length, 0);
  assert.equal(track(poolAlertSnapshot([20, 20, 20], options)).length, 0);
  assert.equal(track(poolAlertSnapshot([85, 85, 85], options)).length, 1);
  const shared = createQuotaAlertTracker();
  shared(poolAlertSnapshot([79, 79], { resets: [at(1), at(1)] }));
  assert.equal(shared(poolAlertSnapshot([85, 85], { resets: [at(1), at(1)] })).length, 1);
  assert.equal(shared(poolAlertSnapshot([85, 85], { resets: [at(5), at(5)] })).length, 1);
});

test("incomplete or overdue pool windows never fall back to individual account notifications", () => {
  const failed = poolAlertSnapshot([100, 0]); failed.machines[0]!.providers[0]!.accounts[1]!.usage = { status: "expired" };
  assert.equal(quotaAlerts(failed).length, 0);
  const missing = poolAlertSnapshot([100, 0]);
  const usage = missing.machines[0]!.providers[0]!.accounts[1]!.usage;
  if (usage.status === "ok") usage.windows = [];
  assert.equal(quotaAlerts(missing).length, 0);
  const overdue = poolAlertSnapshot([100, 100], { resets: ["2000-01-01T00:00:00Z", null] });
  assert.equal(quotaAlerts(overdue).length, 0);
});

test("legacy flattened records aggregate by their account labels for reminders", () => {
  const data = poolAlertSnapshot([0]); const provider = data.machines[0]!.providers[0]!;
  provider.accounts = [];
  const flattened = (values: number[]) => ({ status: "ok" as const, planLabel: null, windows: values.map((usedPercent, i) => ({
    accountLabel: `Legacy ${i}`, label: `Legacy ${i} · Weekly limit`, usedPercent, resetsAt: null,
  })) });
  provider.usage = flattened([0, 0, 0]);
  const track = createQuotaAlertTracker(); track(data);
  provider.usage = flattened([100, 0, 0]); assert.equal(track(data).length, 0);
  provider.usage = flattened([100, 100, 40]);
  const alerts = track(data); assert.equal(alerts.length, 1); assert.match(alerts[0]!.title, /80%.*3 个账号汇总/u);
});

test("pool history migrates quietly from account alerts and deduplicates across pages", () => {
  const values = new Map<string, string>([["account-limits.alert-history.v1", JSON.stringify([
    [JSON.stringify(["bb-providers", "local", "codex", "account-0", "weekly"]), { level: 2, resetsAt: null }],
  ])]]);
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
  const page = createQuotaAlertTracker(storage);
  assert.equal(page(poolAlertSnapshot([79, 79])).length, 0);
  assert.equal(page(poolAlertSnapshot([85, 85])).length, 1);
  const secondPage = createQuotaAlertTracker(storage);
  assert.equal(secondPage(poolAlertSnapshot([85, 85])).length, 0);
  assert.equal(page(poolAlertSnapshot([96, 96])).length, 1);
  assert.equal(secondPage(poolAlertSnapshot([96, 96])).length, 0);
});

test("partial Claude pool windows with missing total-week accounts do not emit incomplete pool alerts", () => {
  const data = poolAlertSnapshot([79, 79]); const provider = data.machines[0]!.providers[0]!;
  provider.id = "cliproxy-claude"; provider.displayName = "Claude";
  const cap = { label: "Weekly scoped limit", usedPercent: 79, resetsAt: null };
  const missing = { key: "team", label: "Team account", weight: 100, usage: { status: "ok" as const, planLabel: null, windows: [cap] } };
  provider.accounts.push(missing);
  const track = createQuotaAlertTracker(); track(data);
  for (const account of provider.accounts.slice(0, 2)) if (account.usage.status === "ok") account.usage.windows[0]!.usedPercent = 85;
  cap.usedPercent = 96;
  assert.equal(track(data).length, 0);
});

test("a typed account losing quota cannot shrink its old pool into an individual alert", () => {
  const valid = poolAlertSnapshot([100, 0], { plans: ["Pro", "Pro"] });
  const track = createQuotaAlertTracker(); track(valid);
  const failed = structuredClone(valid);
  failed.machines[0]!.providers[0]!.accounts[1]!.usage = { status: "error", message: "Quota read failed" };
  assert.equal(track(failed).length, 0);
  assert.equal(quotaAlerts(failed).length, 0);
  assert.equal(track(valid).length, 0);
  assert.equal(track(failed).length, 0);
  const recovered = poolAlertSnapshot([100, 70], { plans: ["Pro", "Pro"] });
  assert.equal(track(recovered).length, 1, "Failure must not overwrite the previous complete pool level");
});

test("empty Claude observations suppress the combined weekly pool until coverage recovers", () => {
  const valid = poolAlertSnapshot([100, 0, 79], { plans: ["Pro", "Pro", "Ultra"] });
  const provider = valid.machines[0]!.providers[0]!; provider.id = "cliproxy-claude";
  const track = createQuotaAlertTracker(); track(valid);
  const empty = structuredClone(valid); const accounts = empty.machines[0]!.providers[0]!.accounts;
  if (accounts[1]!.usage.status !== "ok" || accounts[2]!.usage.status !== "ok") throw new Error("Fixture");
  accounts[1]!.usage.windows = [];
  accounts[2]!.usage.windows[0]!.usedPercent = 85;
  const alerts = track(empty);
  assert.equal(alerts.length, 0);
  assert.equal(track(valid).length, 0);
  const recovered = structuredClone(valid); const low = recovered.machines[0]!.providers[0]!.accounts[1]!.usage;
  if (low.status !== "ok") throw new Error("Fixture"); low.windows[0]!.usedPercent = 70;
  assert.equal(track(recovered).length, 1, "Recovering full coverage retains the combined pool's threshold history");
});

const fakePace = (level: WeeklyPace["level"]): WeeklyPace => ({
  level,
  label: level,
  reason: "mock",
  expiringAccounts: [],
  expiringRemainingPercent: 0,
});

test("当前使用建议优先消耗临期额度，保留长期评级及耗尽、受限、未知状态", () => {
  for (const level of ["normal", "conserve", "generous"] as const) {
    const pace = { ...fakePace(level), expiringAccounts: ["Example"], expiringRemainingPercent: 6.5 };
    const before = structuredClone(pace);
    const advice = weeklyPaceAdvice(pace);
    assert.equal(advice.label, "快用临期额度");
    assert.equal(advice.prioritize, true);
    assert.match(advice.reason, /Example.*6.5 个百分点.*整池长期节奏/u);
    assert.deepEqual(pace, before);
    assert.equal(quotaTone(73.5, pace), "generous");
    assert.equal(quotaTone(95, pace), "critical");
  }
  for (const level of ["blocked", "exhausted", "unknown"] as const) {
    const advice = weeklyPaceAdvice({ ...fakePace(level), expiringAccounts: ["Example"], expiringRemainingPercent: 6.5 });
    assert.equal(advice.level, level);
    assert.equal(advice.prioritize, false);
  }
  assert.equal(weeklyPaceAdvice(fakePace("normal")).label, "normal");
});

test("quotaTone evaluates priority boundaries across thresholds and pace signals", () => {
  // 未知：null 或 NaN 返回 unknown
  assert.equal(quotaTone(null), "unknown");
  assert.equal(quotaTone(null, fakePace("generous")), "unknown");
  assert.equal(quotaTone(null, fakePace("blocked")), "unknown");
  assert.equal(quotaTone(NaN), "unknown");

  // <=10% 危险优先：usedPercent >= 90 时，即使 pace 宽裕或受限，也必须返回 critical
  assert.equal(quotaTone(90), "critical");
  assert.equal(quotaTone(90, fakePace("generous")), "critical");
  assert.equal(quotaTone(90, fakePace("blocked")), "critical");
  assert.equal(quotaTone(95), "critical");
  assert.equal(quotaTone(100), "critical");

  // 受限警告：pace.level 为 blocked 或 conserve 时返回 warning（在 usedPercent < 90 时）
  assert.equal(quotaTone(50, fakePace("blocked")), "warning");
  assert.equal(quotaTone(50, fakePace("conserve")), "warning");
  assert.equal(quotaTone(0, fakePace("blocked")), "warning");

  // 宽裕 19% 余量优先绿色（usedPercent = 81，余量 19%）：
  // 在 usedPercent >= 80 的情况下，若 pace 为 generous，优先返回 generous
  assert.equal(quotaTone(81, fakePace("generous")), "generous");
  assert.equal(quotaTone(89.9, fakePace("generous")), "generous");
  assert.equal(quotaTone(50, fakePace("generous")), "generous");

  // 颜色边界 80：
  // 当 usedPercent >= 80 且 pace 非 generous 且非 blocked/conserve 时，返回 warning
  assert.equal(quotaTone(81), "warning");
  assert.equal(quotaTone(81, fakePace("normal")), "warning");
  assert.equal(quotaTone(80), "warning");
  assert.equal(quotaTone(80, fakePace("normal")), "warning");

  // 正常范围：usedPercent < 80 且 pace 为 normal 或无 pace
  assert.equal(quotaTone(79.9), "normal");
  assert.equal(quotaTone(79.9, fakePace("normal")), "normal");
  assert.equal(quotaTone(0), "normal");
});

test("compactPoolSummaries accurately reflects reporting, total, and missing-weekly counts across tiers and models", () => {
  const now = Date.now();

  // 1. Claude 同类型 6/7 覆盖含 1 缺总周
  const claudeProvider = snapshot().machines[0]!.providers[0]!;
  claudeProvider.id = "cliproxy-claude";
  const makeClaudeAccount = (key: string, hasWeekly: boolean, usedPercent = 30) => ({
    key,
    label: key,
    weight: 1,
    usage: {
      status: "ok" as const,
      planLabel: "Team",
      windows: [
        { label: "5-hour limit", usedPercent: 50, resetsAt: null },
        ...(hasWeekly ? [{ label: "Weekly limit", usedPercent, resetsAt: null }] : [{ label: "Weekly scoped limit", usedPercent: 40, resetsAt: null }]),
      ],
    },
  });
  claudeProvider.accounts = [
    makeClaudeAccount("acc-1", true, 10),
    makeClaudeAccount("acc-2", true, 20),
    makeClaudeAccount("acc-3", true, 30),
    makeClaudeAccount("acc-4", true, 40),
    makeClaudeAccount("acc-5", true, 50),
    makeClaudeAccount("acc-6", true, 60),
    makeClaudeAccount("acc-7", false),
  ];

  const claudeSummaries = compactPoolSummaries(claudeProvider, now);
  assert.equal(claudeSummaries.length, 1);
  const weekSummary = claudeSummaries[0]!;
  assert.equal(weekSummary.label, "周");
  assert.equal(weekSummary.usedPercent, 35);
  assert.equal(weekSummary.reportingAccounts, 6);
  assert.equal(weekSummary.totalAccounts, 7);
  assert.equal(weekSummary.missingWeeklyAccounts, 1);
  assert.equal(weekSummary.partial, true);

  // 2. 同服务所有套餐合并到单一汇总池
  claudeProvider.accounts = [
    { key: "pro-1", label: "pro-1", weight: 1, usage: { status: "ok" as const, planLabel: "Pro", windows: [{ label: "Weekly limit", usedPercent: 40, resetsAt: null }] } },
    { key: "pro-2", label: "pro-2", weight: 1, usage: { status: "ok" as const, planLabel: "Pro", windows: [{ label: "Weekly limit", usedPercent: 60, resetsAt: null }] } },
    { key: "team-1", label: "team-1", weight: 1, usage: { status: "ok" as const, planLabel: "Team", windows: [{ label: "Weekly limit", usedPercent: 30, resetsAt: null }] } },
    { key: "team-2", label: "team-2", weight: 1, usage: { status: "ok" as const, planLabel: "Team", windows: [{ label: "Weekly limit", usedPercent: 50, resetsAt: null }] } },
    { key: "team-3", label: "team-3", weight: 1, usage: { status: "ok" as const, planLabel: "Team", windows: [{ label: "Weekly scoped limit", usedPercent: 20, resetsAt: null }] } },
  ];
  const combinedSummaries = compactPoolSummaries(claudeProvider, now);
  assert.equal(combinedSummaries.length, 1);
  const combined = combinedSummaries[0]!;
  assert.ok(combined.key.startsWith("claude-weighted-weekly:"));
  assert.equal(combined.reportingAccounts, 4);
  assert.equal(combined.totalAccounts, 5);
  assert.equal(combined.missingWeeklyAccounts, 1);
  assert.equal(combined.partial, true);
  assert.equal(combined.usedPercent, 45);

  // 3. 模型族覆盖隔离
  const antiProvider = snapshot().machines[0]!.providers[0]!;
  antiProvider.id = "cliproxy-antigravity";
  antiProvider.accounts = [
    {
      key: "anti-1", label: "anti-1", weight: 1,
      usage: {
        status: "ok" as const, planLabel: null,
        windows: [
          { label: "Gemini Models: Weekly limit", usedPercent: 20, resetsAt: null },
        ],
      },
    },
    {
      key: "anti-2", label: "anti-2", weight: 1,
      usage: {
        status: "ok" as const, planLabel: null,
        windows: [
          { label: "Gemini Models: Weekly limit", usedPercent: 40, resetsAt: null },
          { label: "Claude and GPT models: Weekly limit", usedPercent: 70, resetsAt: null },
        ],
      },
    },
  ];
  const modelFamilySummaries = compactPoolSummaries(antiProvider, now);
  assert.equal(modelFamilySummaries.length, 2);
  const gemSummary = modelFamilySummaries.find(s => s.label === "Gem周")!;
  const cgSummary = modelFamilySummaries.find(s => s.label === "C/G周")!;
  assert.ok(gemSummary);
  assert.ok(cgSummary);
  assert.equal(gemSummary.reportingAccounts, 2);
  assert.equal(gemSummary.totalAccounts, 2);
  assert.equal(gemSummary.missingWeeklyAccounts, 0);
  assert.equal(gemSummary.partial, false);
  assert.equal(gemSummary.usedPercent, 30);
  assert.equal(cgSummary.reportingAccounts, 1);
  assert.equal(cgSummary.totalAccounts, 2);
  assert.equal(cgSummary.missingWeeklyAccounts, 0);
  assert.equal(cgSummary.partial, true);
  assert.equal(cgSummary.usedPercent, 70);

  // 4. 未知周摘要 0 覆盖
  // Case A: Claude 全体缺少总周额度
  const claudeUnknown = snapshot().machines[0]!.providers[0]!;
  claudeUnknown.id = "cliproxy-claude";
  claudeUnknown.accounts = [
    { key: "c1", label: "c1", weight: 1, usage: { status: "ok" as const, planLabel: "Team", windows: [{ label: "Weekly scoped limit", usedPercent: 30, resetsAt: null }] } },
    { key: "c2", label: "c2", weight: 1, usage: { status: "ok" as const, planLabel: "Team", windows: [{ label: "Weekly scoped limit", usedPercent: 50, resetsAt: null }] } },
  ];
  const unknownClaudeSummaries = compactPoolSummaries(claudeUnknown, now);
  assert.equal(unknownClaudeSummaries.length, 1);
  assert.equal(unknownClaudeSummaries[0]!.label, "周未报");
  assert.equal(unknownClaudeSummaries[0]!.fullLabel, "总周额度未返回");
  assert.equal(unknownClaudeSummaries[0]!.usedPercent, null);
  assert.equal(unknownClaudeSummaries[0]!.reportingAccounts, 0);
  assert.equal(unknownClaudeSummaries[0]!.totalAccounts, 2);
  assert.equal(unknownClaudeSummaries[0]!.missingWeeklyAccounts, 2);
  assert.equal(unknownClaudeSummaries[0]!.partial, false);

  // Case B: 仅返回 5h 窗口的非 Claude 账号，周额度未知
  const shortOnly = snapshot().machines[0]!.providers[0]!;
  shortOnly.id = "bb-codex";
  shortOnly.accounts = [
    { key: "cx1", label: "cx1", weight: 1, usage: { status: "ok" as const, planLabel: null, windows: [{ label: "5-hour limit", usedPercent: 10, resetsAt: null }] } },
    { key: "cx2", label: "cx2", weight: 1, usage: { status: "ok" as const, planLabel: null, windows: [{ label: "5-hour limit", usedPercent: 20, resetsAt: null }] } },
  ];
  const unknownShortSummaries = compactPoolSummaries(shortOnly, now);
  assert.equal(unknownShortSummaries.length, 1);
  assert.equal(unknownShortSummaries[0]!.label, "周未报");
  assert.equal(unknownShortSummaries[0]!.fullLabel, "周额度未返回");
  assert.equal(unknownShortSummaries[0]!.usedPercent, null);
  assert.equal(unknownShortSummaries[0]!.reportingAccounts, 0);
  assert.equal(unknownShortSummaries[0]!.totalAccounts, 2);
  assert.equal(unknownShortSummaries[0]!.missingWeeklyAccounts, 0);
  assert.equal(unknownShortSummaries[0]!.partial, false);
});


test("account reset order favors weekly budgets, preserves ties and input, and puts pending or unknown resets last", () => {
  const now = Date.parse("2026-10-28T00:00:00Z");
  const window = (label: string, hours: number | null) => ({ label, usedPercent: 20,
    resetsAt: hours === null ? null : new Date(now + hours * 3_600_000).toISOString() });
  const account = (key: string, windows: ReturnType<typeof window>[]): QuotaAccount =>
    ({ key, label: key, weight: 1, usage: { status: "ok", planLabel: "Pro", windows } });
  const accounts: QuotaAccount[] = [
    account("late-week-fast-session", [window("5-hour limit", 0.1), window("Weekly limit", 48)]),
    account("unknown-week", [window("5-hour limit", 0.01), window("Weekly limit", null)]),
    account("early-week", [window("5-hour limit", 4), window("Weekly limit", 1)]),
    account("same-week", [window("Weekly limit", 1)]),
    account("multi-family", [window("Gemini Models: Weekly limit", 12), window("Claude and GPT models: Weekly limit", 2)]),
    account("cap-only", [window("5-hour limit", 0.2), window("Weekly scoped limit", 3)]),
    account("only-session", [window("5-hour limit", 4)]),
    account("overdue", [window("Weekly limit", -1)]),
    account("malformed", [{ ...window("Weekly limit", 1), resetsAt: "invalid" }]),
    { key: "failed", label: "failed", weight: 1, usage: { status: "error", message: "offline" } },
    account("no-windows", []),
  ];
  const before = structuredClone(accounts);
  for (const entry of accounts) {
    if (entry.usage.status === "ok") Object.freeze(entry.usage.windows);
    Object.freeze(entry);
  }
  Object.freeze(accounts);
  assert.deepEqual(orderAccountsByReset(accounts, now).map(entry => entry.key), [
    "early-week", "same-week", "multi-family", "cap-only", "only-session", "late-week-fast-session",
    "overdue", "unknown-week", "malformed", "failed", "no-windows",
  ]);
  assert.deepEqual(accounts, before, "Sorting must not change source order or quota observations");
});

test("identity fallback plan labels cannot shrink a weighted Claude pool when those accounts fail", () => {
  for (const planLabel of ["Person", "person@example.test", "failed-key"]) {
    const data = snapshot();
    const provider = data.machines[0]!.providers[0]!;
    provider.id = "cliproxy-claude";
    provider.accounts = [{ key: "good", label: "Good", weight: 1, usage: { status: "ok", planLabel: "Max 5x",
      windows: [{ label: "Weekly limit", usedPercent: 70, resetsAt: null }] } },
    { key: "failed-key", label: "Person", weight: 1, usage: { status: "error", message: "quota unavailable" },
      lastKnown: { updatedAt: "2026-11-10T00:00:00Z", usage: { status: "ok", planLabel,
        windows: [{ label: "Weekly limit", usedPercent: 0, resetsAt: null }] } } }];
    const summary = compactPoolSummaries(provider, Date.now()).find(entry => entry.key.includes("claude-weighted-weekly"))!;
    assert.equal(summary.totalAccounts, 2, planLabel);
    assert.equal(summary.reportingAccounts, 1);
    assert.equal(summary.partial, true);
    assert.equal(summary.pace?.level, "unknown");
  }
});


test("Codex summaries name minute-based monthly windows and retain unknown meaning", () => {
  const provider = snapshot().machines[0]!.providers[0]!;
  provider.accounts[0]!.usage = { status: "ok", planLabel: "Free", windows: [{ label: "43200-minute limit", usedPercent: 20, resetsAt: null }] };
  assert.equal(compactServiceSummaries(provider, Date.now())[0]!.label, "30天");
  provider.accounts[0]!.usage = { status: "error", message: "fixture unavailable" };
  provider.accounts[0]!.lastKnown = { updatedAt: "2026-11-01T00:00:00Z", usage: { status: "ok", planLabel: "Pro", windows: [] } };
  assert.match(compactServiceSummaries(provider, Date.now())[0]!.fullLabel, /池额度未知/u);
  assert.ok(!compactServiceSummaries(provider, Date.now())[0]!.fullLabel.includes("额度额度"));
  provider.accounts[0]!.usage = { status: "ok", planLabel: "Pro", windows: [{ label: "5-hour limit", usedPercent: 20, resetsAt: null }] };
  assert.match(compactServiceSummaries(provider, Date.now())[0]!.fullLabel, /周额度未返回/u);
});


test("Free filtering excludes confirmed and historical Free accounts while retaining unknown and paid accounts", () => {
  const original = snapshot(60, true);
  const provider = original.machines[0]!.providers[0]!;
  if (provider.accounts[0]!.usage.status !== "ok") throw new Error("fixture");
  provider.accounts[0]!.usage.planLabel = "Free";
  provider.accounts[1]!.lastKnown = { updatedAt: "2026-11-01T00:00:00Z", usage: { status: "ok", planLabel: "Free", windows: [] } };
  provider.accounts.push({ key: "paid", label: "Fictional paid", weight: 1, usage: { status: "ok", planLabel: "Pro", windows: [{ label: "Weekly limit", usedPercent: 40, resetsAt: null }] } },
    { key: "unknown", label: "Fictional unknown", weight: 1, usage: { status: "error", message: "fixture unavailable" } });
  provider.usage = { status: "ok", planLabel: "2/4 accounts", windows: [{ label: "Weekly limit", accountLabel: "Healthy", usedPercent: 60, resetsAt: null }] };
  const filtered = visibleQuota(original, false, true)!;
  assert.deepEqual(filtered.machines[0]!.providers[0]!.accounts.map(account => account.key), ["paid", "unknown"]);
  const usage = filtered.machines[0]!.providers[0]!.usage;
  assert.equal(usage.status, "ok");
  if (usage.status === "ok") {
    assert.equal(usage.planLabel, "1/2 accounts");
    assert.deepEqual(usage.windows.map(window => window.accountLabel), ["Fictional paid"]);
  }
  assert.equal(original.machines[0]!.providers[0]!.accounts.length, 4);
  assert.equal(provider.usage.status === "ok" && provider.usage.planLabel, "2/4 accounts");
  const legacy = snapshot();
  legacy.machines[0]!.providers[0]!.accounts = [];
  legacy.machines[0]!.providers[0]!.usage = { status: "ok", planLabel: "Free", windows: [{ label: "Weekly limit", accountLabel: "Fictional legacy", usedPercent: 60, resetsAt: null }] };
  assert.equal(visibleQuota(legacy, false, true)!.machines.length, 0);
});

test("native Codex profiles form one pool per machine and deduplicate issuer accounts using the newest observation", () => {
  const data = snapshot(20);
  const main = data.machines[0]!.providers[0]!;
  Object.assign(main.accounts[0]!, { accountKey: "openai:chatgpt:alpha", updatedAt: "2030-01-01T00:00:00Z" });
  main.accounts[0]!.usage = { status: "ok", planLabel: "Pro", windows: [{ id: "weekly", label: "Weekly limit", usedPercent: 20, resetsAt: "2030-01-08T00:00:00Z" }] };
  const l = structuredClone(main); l.id = "codex-l"; l.displayName = "Codex · L";
  Object.assign(l.accounts[0]!, { key: "codex-l", accountKey: "openai:chatgpt:beta", label: "Another", updatedAt: "2030-01-01T01:00:00Z" });
  if (l.accounts[0]!.usage.status === "ok") l.accounts[0]!.usage.windows[0]!.usedPercent = 60;
  const b = structuredClone(main); b.id = "codex-b"; b.displayName = "Codex · B";
  Object.assign(b.accounts[0]!, { key: "codex-b", updatedAt: "2030-01-01T02:00:00Z" });
  if (b.accounts[0]!.usage.status === "ok") b.accounts[0]!.usage.windows[0]!.usedPercent = 40;
  const unknown = structuredClone(main); unknown.id = "codex-m"; unknown.accounts[0] = { key: "codex-m", label: "Unknown", weight: 1, usage: { status: "unauthenticated" } };
  data.machines[0]!.providers.push(l, b, unknown);
  const remote = structuredClone(data.machines[0]!); remote.id = "remote"; data.machines.push(remote);
  const original = structuredClone(data);
  for (const hideFailures of [false, true]) {
    const visible = visibleQuota(data, hideFailures)!;
    assert.equal(visible.machines.length, 2);
    const pool = visible.machines[0]!.providers.find(provider => provider.id === "codex:profiles");
    assert.ok(pool);
    assert.equal(pool.accounts.length, 2);
    assert.match(pool.accounts[0]!.label, /Codex · B/u);
    assert.match(pool.accounts[0]!.label, /Codex/u);
    assert.deepEqual(compactServiceSummaries(pool, Date.parse("2030-01-01T03:00:00Z")).map(metric => metric.usedPercent), [50]);
    assert.equal(visible.machines[0]!.providers.some(provider => provider.id === "codex-m"), !hideFailures);
  }
  assert.deepEqual(data, original);
  const tracker = createQuotaAlertTracker();
  assert.equal(tracker(data).length, 0);
  const high = structuredClone(data);
  for (const machine of high.machines) for (const provider of machine.providers) for (const account of provider.accounts) {
    if (account.usage.status === "ok") for (const window of account.usage.windows) window.usedPercent = 85;
  }
  assert.equal(tracker(high).length, 2);
});

test("unknown native account identities remain separate and a pool only hides the matching account", () => {
  const data = withCodexPool();
  Object.assign(data.machines[0]!.providers[0]!.accounts[0]!, { accountKey: "openai:chatgpt:shared" });
  Object.assign(data.machines[1]!.providers[0]!.accounts[0]!, { accountKey: "openai:chatgpt:shared" });
  const independent = structuredClone(data.machines[0]!.providers[0]!); independent.id = "codex-l";
  Object.assign(independent.accounts[0]!, { key: "codex-l", accountKey: "openai:chatgpt:independent" });
  data.machines[0]!.providers.push(independent);
  const visible = visibleQuota(data, false)!;
  assert.ok(visible.machines[0]!.providers.some(provider => provider.id === "codex-l"));
  assert.ok(!visible.machines[0]!.providers.some(provider => provider.id === "codex"));
  delete independent.accounts[0]!.accountKey;
  const repeated = structuredClone(independent); repeated.id = "codex-b"; data.machines[0]!.providers.push(repeated);
  const unknown = visibleQuota(data, false)!;
  assert.ok(unknown.machines[0]!.providers.some(provider => provider.id === "codex-l"));
  assert.ok(unknown.machines[0]!.providers.some(provider => provider.id === "codex-b"));
});

test("successful host-scoped refresh clears a stale source error and preserves other hosts", async () => {
  const store = createQuotaUiStore();
  const local = snapshot(80).machines[0]!; local.id = "bb:local";
  const remote = snapshot(65).machines[0]!; remote.id = "bb:remote";
  await store.refresh(async () => ({ machines: [
    { id: "source:bb-providers", source: "bb-providers", displayName: "BB", status: "error", providers: [], error: "Failed discovery" },
    local, remote,
  ] }));
  const refreshed = snapshot(20).machines[0]!; refreshed.id = "bb:local";
  await store.refresh(async () => ({ machines: [refreshed] }), { source: "bb-providers", hostId: "local", force: true });
  const machines = store.getSnapshot().snapshot!.machines;
  assert.deepEqual(machines.map(machine => machine.id), ["bb:local", "bb:remote"]);
  assert.deepEqual(machines[0], refreshed);
  assert.deepEqual(machines[1], remote);
  assert.equal(store.getSnapshot().error, null);
});

test("shared quota UI store notifies subscribers once on completion instead of double-publishing", async () => {
  const store = createQuotaUiStore();
  const transitions: Array<{ loading: boolean; hasSnapshot: boolean }> = [];
  const unsubscribe = store.subscribe(() => {
    const current = store.getSnapshot();
    transitions.push({ loading: current.loading, hasSnapshot: current.snapshot !== null });
  });
  try {
    await store.refresh(async () => snapshot(40));
    assert.deepEqual(transitions, [
      { loading: true, hasSnapshot: false },
      { loading: false, hasSnapshot: true },
    ]);
  } finally {
    unsubscribe();
  }
});

test("first-party Antigravity deduplicates custom AGY on the same machine while keeping fallback and other hosts", () => {
  const okWindows = [
    { label: "Gemini Models: Weekly Limit", usedPercent: 85, resetsAt: "2099-01-01T00:00:00Z" },
    { label: "Gemini Models: Five Hour Limit", usedPercent: 10, resetsAt: "2099-01-01T00:00:00Z" },
  ];
  const makeProvider = (id: string, displayName: string, ok = true): AccountLimitsPanelSnapshot["machines"][number]["providers"][number] => ({
    id, displayName, updatedAt: "2026-12-17T15:00:00Z",
    usage: ok ? { status: "ok", planLabel: null, windows: okWindows.map(w => ({ ...w, accountLabel: displayName })) } : { status: "unauthenticated" },
    accounts: [{ key: id, label: displayName, weight: 1, usage: ok ? { status: "ok", planLabel: null, windows: okWindows } : { status: "unauthenticated" } }],
  });
  const data: AccountLimitsPanelSnapshot = { machines: [
    { id: "bb:local", source: "bb-providers", displayName: "Local", status: "connected", error: null, providers: [
      makeProvider("acp-antigravity", "Antigravity", true),
      makeProvider("acp-agy", "Antigravity (AGY)", true),
    ] },
    { id: "bb:fallback", source: "bb-providers", displayName: "Fallback", status: "connected", error: null, providers: [
      makeProvider("acp-antigravity", "Antigravity", false),
      makeProvider("acp-agy", "Antigravity (AGY)", true),
    ] },
    { id: "bb:remote", source: "bb-providers", displayName: "Remote", status: "connected", error: null, providers: [
      makeProvider("acp-agy", "Antigravity (AGY)", true),
    ] },
    { id: "cliproxy:local", source: "cliproxy", displayName: "Proxy", status: "connected", error: null, providers: [
      makeProvider("cliproxy-antigravity", "Gemini · Antigravity", true),
    ] },
  ] };
  const visible = visibleQuota(data, false)!;
  assert.deepEqual(visible.machines[0]!.providers.map(p => p.id), ["acp-antigravity"]);
  assert.deepEqual(visible.machines[1]!.providers.map(p => p.id), ["acp-antigravity", "acp-agy"]);
  assert.deepEqual(visible.machines[2]!.providers.map(p => p.id), ["acp-agy"]);
  assert.deepEqual(visible.machines[3]!.providers.map(p => p.id), ["cliproxy-antigravity"]);
  const alerts = quotaAlerts(data).filter(alert => alert.level > 0).map(alert => JSON.parse(alert.key)[2]);
  assert.deepEqual(alerts, ["acp-antigravity", "acp-agy", "acp-agy", "cliproxy-antigravity"]);
});
