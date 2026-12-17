import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregateCliproxyPool, groupAccountPools, normalizeCliproxyWindow } from "./pool.js";
import type { QuotaAccount } from "./contract.js";

function account(key: string, weight: number, windows: Array<{ label: string; usedPercent: number; resetsAt: string | null }>): QuotaAccount {
  return { key, label: key, weight, usage: { status: "ok", planLabel: null, windows } };
}

function failing(key: string): QuotaAccount {
  return { key, label: key, weight: 1, usage: { status: "error", message: "query failed" } };
}

test("Claude 所有账号保持在同一资源池，各窗口按实际报告账号分别汇总", () => {
  const accounts = [
    account("weekly-zero", 1, [{ label: "Weekly limit", usedPercent: 0, resetsAt: null }]),
    account("scoped", 1, [{ label: "Weekly scoped limit", usedPercent: 30, resetsAt: null }]),
    account("cached-opus", 1, [{ label: "Weekly Opus limit", usedPercent: 40, resetsAt: null }]),
    account("session-only", 1, [{ label: "5-hour limit", usedPercent: 20, resetsAt: null }]),
    failing("failed"), account("empty", 1, []),
  ];
  const groups = groupAccountPools("claude", accounts);
  assert.deepEqual(groups.map(group => [group.id, group.accounts.map(account => account.key)]), [
    ["default", ["weekly-zero", "scoped", "cached-opus", "session-only", "failed", "empty"]],
  ]);
  assert.deepEqual(groupAccountPools("claude-code", accounts), groups);
  const otherProvider = groupAccountPools("codex", accounts);
  assert.equal(otherProvider.length, 1);
  assert.deepEqual(otherProvider[0]?.accounts.map(account => account.key), accounts.map(account => account.key));
  assert.deepEqual(groupAccountPools("claude", [accounts[1]!, accounts[2]!]).map(group => group.id), ["default"]);
});

test("池聚合按权重合成已用百分比并保留最早重置时间", () => {
  const pool = aggregateCliproxyPool([
    account("a", 2, [{ label: "5-hour limit", usedPercent: 30, resetsAt: "2026-10-05T08:00:00Z" }]),
    account("b", 1, [{ label: "5-hour limit", usedPercent: 60, resetsAt: "2026-10-05T06:00:00Z" }]),
  ]);
  assert.equal(pool.status, "ok");
  if (pool.status !== "ok") return;
  assert.deepEqual(pool.windows, [{
    id: "5h", kind: "five-hour", label: "5h",
    usedPercent: 40, resetsAt: "2026-10-05T06:00:00.000Z",
    accounts: 2, exhausted: 0,
  }]);
});

test("缺窗口的账号不计入该窗口的权重和覆盖率", () => {
  const pool = aggregateCliproxyPool([
    account("a", 1, [
      { label: "5-hour limit", usedPercent: 10, resetsAt: null },
      { label: "Weekly limit", usedPercent: 50, resetsAt: null },
    ]),
    account("b", 3, [{ label: "5-hour limit", usedPercent: 70, resetsAt: null }]),
  ]);
  assert.equal(pool.status, "ok");
  if (pool.status !== "ok") return;
  const fiveHour = pool.windows.find(window => window.id === "5h");
  const weekly = pool.windows.find(window => window.id === "7d");
  assert.equal(fiveHour?.usedPercent, 55); // (1×10 + 3×70) / 4
  assert.equal(fiveHour?.accounts, 2);
  assert.equal(weekly?.usedPercent, 50);
  assert.equal(weekly?.accounts, 1);
});

test("失败账号不进入池统计，耗尽账号单独计数", () => {
  const pool = aggregateCliproxyPool([
    account("a", 1, [{ label: "Weekly limit", usedPercent: 100, resetsAt: null }]),
    account("b", 1, [{ label: "Weekly limit", usedPercent: 40, resetsAt: null }]),
    failing("c"),
  ]);
  assert.equal(pool.status, "ok");
  if (pool.status !== "ok") return;
  assert.equal(pool.okAccounts, 2);
  assert.equal(pool.totalAccounts, 3);
  const weekly = pool.windows.find(window => window.id === "7d");
  assert.equal(weekly?.usedPercent, 70);
  assert.equal(weekly?.accounts, 2);
  assert.equal(weekly?.exhausted, 1);
});

test("没有任何 ok 账号或空池时报错，绝不显示 0 用量", () => {
  const empty = aggregateCliproxyPool([]);
  assert.equal(empty.status, "error");
  const allFailed = aggregateCliproxyPool([failing("a"), failing("b")]);
  assert.equal(allFailed.status, "error");
});

test("窗口归一化覆盖分组前缀与非标准窗口", () => {
  assert.deepEqual(normalizeCliproxyWindow("5-hour limit"), { id: "5h", kind: "five-hour", label: "5h" });
  assert.deepEqual(normalizeCliproxyWindow("Weekly limit"), { id: "7d", kind: "weekly", label: "7d" });
  assert.deepEqual(normalizeCliproxyWindow("Weekly scoped limit"), { id: "scoped", kind: "custom", label: "scoped" });
  assert.deepEqual(normalizeCliproxyWindow("Gemini Models: 5-hour limit"), { id: "Gem 5h", kind: "custom", label: "Gem 5h" });
  assert.deepEqual(normalizeCliproxyWindow("Gemini Models: Five Hour Limit"), { id: "Gem 5h", kind: "custom", label: "Gem 5h" });
  assert.deepEqual(normalizeCliproxyWindow("Gemini Models: Weekly limit"), { id: "Gem 7d", kind: "custom", label: "Gem 7d" });
  assert.deepEqual(normalizeCliproxyWindow("Gemini Models: Weekly Limit"), { id: "Gem 7d", kind: "custom", label: "Gem 7d" });
  assert.deepEqual(normalizeCliproxyWindow("Claude and GPT models: 5-hour limit"), { id: "C/G 5h", kind: "custom", label: "C/G 5h" });
  assert.deepEqual(normalizeCliproxyWindow("Claude and GPT models: Five Hour Limit"), { id: "C/G 5h", kind: "custom", label: "C/G 5h" });
  assert.deepEqual(normalizeCliproxyWindow("Claude and GPT models: Weekly limit"), { id: "C/G 7d", kind: "custom", label: "C/G 7d" });
});

test("same-provider accounts merge into one pool regardless of plan labels", () => {
  const make = (key: string, planLabel: string | null, usedPercent: number, weight = 1) => ({ ...account(key, weight, [{ label: "Weekly limit", usedPercent, resetsAt: null }]), usage: { status: "ok" as const, planLabel, windows: [{ label: "Weekly limit", usedPercent, resetsAt: null }] } });
  const accounts = [make("ultra-a", "Google AI Ultra", 90), make("ultra-b", " google  ai ultra ", 100, 3), make("pro", "Google AI Pro", 5, 1), make("unknown", null, 50)];
  const groups = groupAccountPools("cliproxy-antigravity", accounts);
  assert.deepEqual(groups.map(group => group.accounts.map(account => account.key)), [["ultra-a", "ultra-b", "pro", "unknown"]]);
  const pool = aggregateCliproxyPool(groups[0]!.accounts);
  assert.ok(pool.status === "ok"); assert.equal(pool.windows[0]!.usedPercent, (90 + 300 + 5 + 50) / 6);
  assert.equal(groupAccountPools("cliproxy-antigravity", [accounts[2]!])[0]!.id, groups[0]!.id);
  assert.deepEqual(groupAccountPools("account-pool:codex", [make("plus-account", "Plus", 80), make("pro-account", "Pro", 10)]).map(group => group.accounts.length), [2]);
});

test("unknown identity labels and failures stay in the same provider pool without mutating raw input", () => {
  const make = (key: string, planLabel: string | null, weekly: boolean) => ({ ...account(key, 1, []), usage: { status: "ok" as const, planLabel, windows: [
    { label: weekly ? "Weekly limit" : "Weekly scoped limit", usedPercent: 30, resetsAt: null },
  ] } });
  const data = [make("pro-week", "Pro", true), make("pro-scoped", "Pro", false), make("team-scoped", "Team", false), make("unknown", "unknown (cached)", true), failing("failed")];
  const raw = structuredClone(data);
  const groups = groupAccountPools("claude", data);
  assert.deepEqual(groups.map(g => [g.kind, g.accounts.map(a => a.key)]), [
    ["default", ["pro-week", "pro-scoped", "team-scoped", "unknown", "failed"]],
  ]);
  assert.deepEqual(data, raw);
});

test("failed Claude accounts stay in the single pool without using historical quota", () => {
  const full = { ...account("full", 1, [{ label: "Weekly limit", usedPercent: 40, resetsAt: null }]),
    usage: { status: "ok" as const, planLabel: "Ultra", windows: [{ label: "Weekly limit", usedPercent: 40, resetsAt: null }] } };
  const limited: QuotaAccount = { key: "limited", label: "Limited", weight: 1, usage: { status: "error", message: "unavailable" },
    lastKnown: { updatedAt: "2026-11-10T00:00:00Z", usage: { status: "ok", planLabel: "Ultra",
      windows: [{ label: "5-hour limit", usedPercent: 10, resetsAt: null }] } } };
  const groups = groupAccountPools("cliproxy-claude", [full, limited]);
  assert.deepEqual(groups.map(group => [group.kind, group.accounts.map(account => account.key)]), [
    ["default", ["full", "limited"]],
  ]);
  const current = aggregateCliproxyPool(groups[0]!.accounts);
  assert.equal(current.status, "ok");
  if (current.status === "ok") {
    assert.equal(current.totalAccounts, 2);
    assert.equal(current.windows[0]?.accounts, 1);
    assert.equal(current.windows[0]?.usedPercent, 40);
  }
});
