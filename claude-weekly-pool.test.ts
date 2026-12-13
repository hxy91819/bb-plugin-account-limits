import assert from "node:assert/strict";
import { test } from "node:test";
import type { QuotaAccount } from "./contract.js";
import { aggregateCliproxyPool, groupAccountPools, groupProviderAccountTypes } from "./pool.js";
import { buildPoolRecovery, estimateFableWeek } from "./pool-recovery.js";
import { buildWeeklyPace } from "./weekly-pace.js";

const now = Date.parse("2026-11-01T00:00:00Z");
function account(key: string, plan: string, used: number, weekly = true): QuotaAccount {
  return { key, label: `Fictional ${key}`, weight: 1, updatedAt: new Date(now).toISOString(), usage: { status: "ok", planLabel: plan, windows: [
    { label: "5-hour limit", usedPercent: 95, resetsAt: "2026-11-01T03:00:00Z" },
    ...(weekly ? [{ label: "Weekly limit", usedPercent: used, resetsAt: "2026-11-05T00:00:00Z" }] : []),
    { label: "Weekly scoped limit", usedPercent: 99, resetsAt: "2026-11-05T00:00:00Z" },
  ] } };
}

test("eight Claude accounts share a weighted total week, with Team estimates and unchanged raw detail", () => {
  const accounts = [account("a", "Pro", 100), account("b", "Max 5x", 40),
    account("c", "Max 20x", 20), account("d", "Ultra", 80), account("e", "Ultra (cached)", 100), account("f", "Ultra", 100),
    account("g", "Team 5x · team_tier_1", 50), account("h", "Team 5x · team_tier_2", 30)];
  const original = structuredClone(accounts);
  const types = groupProviderAccountTypes("cliproxy-claude", accounts);
  assert.equal(types.length, 1);
  assert.equal(types[0]!.accounts.length, 8);
  assert.equal(types[0]!.label, null);
  assert.match(types[0]!.note!, /Team.*×5.*估算.*并非官方/u);
  const groups = groupAccountPools("cliproxy-claude", accounts);
  assert.equal(groups.length, 1);
  const pool = aggregateCliproxyPool(groups[0]!.accounts);
  assert.equal(pool.status, "ok"); if (pool.status !== "ok") return;
  assert.equal(pool.totalAccounts, 8);
  assert.deepEqual(pool.windows.map(w => w.id), ["7d"]);
  assert.ok(Math.abs((100 - pool.windows[0]!.usedPercent) - 1900 / 56) < 1e-10);
  const recovery = buildPoolRecovery(groups[0]!.accounts, "7d", now)!;
  assert.equal(recovery.usedPercent, pool.windows[0]!.usedPercent);
  assert.equal(recovery.steps.at(-1)!.remainingPercent, 100);
  assert.equal(buildWeeklyPace(groups[0]!.accounts, "7d", now).remainingPercent, recovery.remainingPercent);
  assert.deepEqual(accounts, original);
  assert.equal(types[0]!.accounts[0]!.usage.status === "ok" && types[0]!.accounts[0]!.usage.windows.length, 3);
});

test("same-service Claude accounts stay in one pool even with missing weeks or unidentified plans", () => {
  const known = account("a", "Ultra", 50), missing = account("b", "Team 5x · team_tier_1", 0, false);
  const groups = groupAccountPools("cliproxy-claude", [known, missing, account("c", "Max", 10), account("d", "constructor", 20)]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.kind, "default");
  assert.equal(groups[0]!.accounts.length, 4);
  assert.match(groups[0]!.note!, /另有 2 个账号套餐未识别，按基础权重 ×1 估算/u);
  const pool = aggregateCliproxyPool(groups[0]!.accounts);
  assert.ok(pool.status === "ok");
  assert.equal(pool.totalAccounts, 4);
  assert.equal(pool.windows[0]!.accounts, 3);
  assert.equal(pool.windows[0]!.usedPercent, (10 * 50 + 1 * 10 + 1 * 20) / 12);
  const blocked = account("blocked", "Team 5x · team_tier_1", 20);
  assert.ok(blocked.usage.status === "ok"); blocked.usage.windows[0]!.usedPercent = 100;
  const input = groupAccountPools("cliproxy-claude", [blocked])[0]!.accounts;
  assert.equal(buildWeeklyPace(input, "7d", now).level, "blocked");
  assert.equal(groupAccountPools("cliproxy-antigravity", [known, missing]).length, 1);
  assert.equal(groupAccountPools("claude-code", [known, missing]).length, 1);
});

test("configured capacity factors apply consistently without changing the 1/5/10 weekly policy", () => {
  const pro = account("a", "Pro", 100); pro.weight = 2;
  const ultra = account("b", "Ultra", 0);
  const pool = aggregateCliproxyPool(groupAccountPools("cliproxy-claude", [pro, ultra])[0]!.accounts);
  assert.ok(pool.status === "ok"); assert.equal(pool.windows[0]!.usedPercent, 200 / 12);
});

test("Fable applies the tighter limit per account before weighting and never transfers capacity between accounts", () => {
  const make = (name: string, plan: string, weekly: number, fable: number, weight = 1): QuotaAccount => ({
    ...account(name, plan, weekly), weight, usage: { status: "ok", planLabel: plan, windows: [
      { label: "Weekly limit", usedPercent: weekly, resetsAt: null },
      { label: "Weekly Opus limit", usedPercent: 0, resetsAt: null },
      { label: "Weekly Fable limit", usedPercent: fable, resetsAt: null },
      { label: "5-hour limit", usedPercent: 100, resetsAt: null },
    ] },
  });
  const exhausted = [make("a", "Ultra", 100, 10), make("b", "Max 5x", 10, 100)];
  assert.equal(estimateFableWeek(exhausted, null, now)?.remainingPercent, 0);
  const result = estimateFableWeek([
    ...exhausted, make("c", "Ultra", 90, 10), make("d", "Team 5x · team_tier_1", 10, 70, 2),
    make("e", "Pro", 0, 0), make("f", "Team Standard", 0, 0),
  ], null, now)!;
  assert.equal(result.totalAccounts, 4);
  assert.equal(result.reportingAccounts, 4);
  assert.equal(result.accountsWithRemaining, 2);
  assert.equal(result.remainingPercent, (10 * 20 + 10 * 30) / 35);
});

test("Fable omits stale, overdue, unnamed and missing windows and marks incomplete coverage", () => {
  const fresh = account("a", "Ultra", 10);
  assert.ok(fresh.usage.status === "ok");
  assert.equal(estimateFableWeek([fresh], null, now), undefined);
  fresh.usage.windows.push({ label: "Weekly · fable", usedPercent: 40, resetsAt: new Date(now + 60_000).toISOString() });
  const entries = [fresh, { ...fresh, key: "b", updatedAt: null }, account("c", "Ultra", 10, false),
    { ...fresh, key: "d", usage: { status: "error" as const, message: "offline" } }];
  const result = estimateFableWeek(entries, fresh.updatedAt!, now)!;
  assert.equal(result.remainingPercent, 60);
  assert.equal(result.reportingAccounts, 1);
  assert.equal(result.totalAccounts, 4);
  assert.equal(Date.parse(result.validUntil), now + 60_000);
  assert.equal(estimateFableWeek(entries, null, now + 60_000), undefined);
  assert.equal(estimateFableWeek([{ ...fresh, updatedAt: new Date(now - 3_700_000).toISOString() }], null, now), undefined);
});

test("Fable projects only unlocked capacity at each reset and groups simultaneous gains by account weight", () => {
  const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();
  const pair = (key: string, total: number, fable: number, totalReset: string | null, fableReset: string | null, weight = 1): QuotaAccount => ({
    ...account(key, "Ultra", total), weight, usage: { status: "ok", planLabel: "Ultra", windows: [
      { label: "Weekly limit", usedPercent: total, resetsAt: totalReset },
      { label: "Weekly Fable limit", usedPercent: fable, resetsAt: fableReset },
    ] },
  });
  const result = estimateFableWeek([
    pair("shared first", 90, 40, at(1), at(3), 2),
    pair("model first", 70, 90, at(3), at(1)),
    pair("both blocked", 100, 100, at(1), at(2)),
  ], null, now)!;
  assert.equal(result.remainingPercent, 12.5);
  assert.deepEqual(result.recovery?.steps.map(step => [step.resetsAt, step.gainPercent, step.remainingPercent]), [
    [at(1), 32.5, 45], [at(2), 25, 70], [at(3), 30, 100],
  ]);
  const simultaneous = estimateFableWeek([pair("same", 100, 50, at(1), new Date(now + 3_600_001).toISOString())], null, now)!;
  assert.deepEqual(simultaneous.recovery?.steps.map(step => step.gainPercent), [100]);
  const unknown = estimateFableWeek([pair("unknown", 90, 30, at(1), null)], null, now)!;
  assert.equal(unknown.recovery?.unknownPercent, 30);
  assert.equal(unknown.recovery?.steps[0]?.gainPercent, 50);
  assert.equal(unknown.recovery?.steps[0]?.remainingPercent, null);
  assert.equal(estimateFableWeek([pair("beyond week", 100, 100, at(8 * 24), at(1))], null, now)?.recovery, undefined);
  const partial = estimateFableWeek([pair("known", 100, 10, at(1), at(2)), account("missing", "Ultra", 10)], null, now)!;
  assert.equal(partial.recovery, undefined);
});
