import assert from "node:assert/strict";
import { test } from "node:test";
import { buildNextRecovery, buildPoolMeterAccounts, metricOf, quotaMeter, quotaValue } from "./quota-meter.js";
import { retainLastKnownErrors } from "./quota-presentation.js";
import type { AccountLimitsPanelSnapshot } from "./contract.js";

const now = Date.parse("2026-10-01T00:00:00Z");
const atHours = (hours: number) => new Date(now + hours * 3_600_000).toISOString();

test("both modes share rounding while raw percentages and health stay independent of precision", () => {
  for (const [usedPercent, precision, usedText, remainingText] of [
    [0, 0, "0", "100"], [100, 1, "100", "0"], [29.5, 0, "30", "70"], [29.25, 1, "29.3", "70.7"],
    [0.01, 0, "<0.1", ">99.9"], [99.99, 1, ">99.9", "<0.1"], [0.3, 0, "0.3", "99.7"],
    [89.5, 0, "90", "10"], [90, 0, "90", "10"],
  ] as const) {
    const used = quotaValue({ usedPercent }, "used", precision);
    const remaining = quotaValue({ usedPercent }, "remaining", precision);
    assert.deepEqual([used.formatted, remaining.formatted], [usedText, remainingText]);
    assert.equal(used.percent, usedPercent);
    assert.equal(remaining.percent, 100 - usedPercent);
    assert.equal(used.tone, remaining.tone);
    if (usedPercent === 89.5) assert.equal(used.tone, "warning");
    if (usedPercent === 90) assert.equal(used.tone, "critical");
  }
});

test("used and remaining modes share the exact same per-account segment formula and sum to the headline percentage", () => {
  const accounts = [
    { key: "a1", label: "Alpha", weight: 5, usedPercent: 44, resetsAt: atHours(22), stale: false },
    { key: "a2", label: "Beta", weight: 5, usedPercent: 18, resetsAt: atHours(60), stale: false },
    { key: "a3", label: "Gamma", weight: 10, usedPercent: 35, resetsAt: atHours(96), stale: false },
    { key: "a4", label: "Delta", weight: 5, usedPercent: 100, resetsAt: atHours(120), stale: false },
  ];
  const totalWeight = accounts.reduce((sum, a) => sum + a.weight, 0);
  const usedPercent = accounts.reduce((sum, a) => sum + (a.weight / totalWeight) * a.usedPercent, 0);

  const usedMeter = quotaMeter({ usedPercent, accounts }, { mode: "used", precision: 1, now });
  const remMeter = quotaMeter({ usedPercent, accounts }, { mode: "remaining", precision: 1, now });

  assert.ok(Math.abs(usedMeter.percent + remMeter.percent - 100) < 1e-9);
  assert.equal(usedMeter.segments!.length, 4);
  assert.equal(remMeter.segments!.length, 3, "100%-used account contributes 0% remaining so it is omitted in remaining mode");

  for (const [mode, meter] of [["used", usedMeter], ["remaining", remMeter]] as const) {
    const sum = meter.segments!.reduce((acc, seg) => acc + seg.percent, 0);
    assert.ok(Math.abs(sum - meter.percent) < 1e-9, `${mode} segment sum ${sum} must equal ${meter.percent}`);
    for (const seg of meter.segments!) {
      const account = accounts.find(item => item.key === seg.key)!;
      const expected = (account.weight / totalWeight) * metricOf(account.usedPercent, mode);
      assert.ok(Math.abs(seg.percent - expected) < 1e-9);
    }
    assert.equal(meter.nextRecovery?.resetsAt, atHours(22));
    assert.ok(Math.abs(meter.nextRecovery!.gainPercent - (5 / totalWeight) * 44) < 1e-9);
    assert.deepEqual(meter.nextRecovery?.accountKeys, ["a1"]);
  }
});

test("buildNextRecovery skips overdue stale accounts and picks the earliest upcoming reset batch", () => {
  const accounts = buildPoolMeterAccounts([
    { key: "overdue-stale", label: "Stale", weight: 5, staleError: "HTTP 500",
      usage: { status: "ok", planLabel: "Max 5x", windows: [{ label: "Weekly limit", usedPercent: 11, resetsAt: atHours(-6) }] } },
    { key: "soon-a", label: "Soon A", weight: 5,
      usage: { status: "ok", planLabel: "Max 5x", windows: [{ label: "Weekly limit", usedPercent: 40, resetsAt: atHours(20) }] } },
    { key: "soon-b", label: "Soon B", weight: 5,
      usage: { status: "ok", planLabel: "Max 5x", windows: [{ label: "Weekly limit", usedPercent: 20, resetsAt: atHours(20) }] } },
    { key: "later", label: "Later", weight: 5,
      usage: { status: "ok", planLabel: "Max 5x", windows: [{ label: "Weekly limit", usedPercent: 30, resetsAt: atHours(80) }] } },
  ], "7d", now);

  assert.deepEqual(accounts.map(a => a.key), ["soon-a", "soon-b", "later", "overdue-stale"]);
  const next = buildNextRecovery(accounts, now)!;
  assert.equal(next.resetsAt, atHours(20));
  assert.deepEqual(next.accountKeys, ["soon-a", "soon-b"]);
  assert.ok(Math.abs(next.gainPercent - 15) < 1e-9);
});

test("retainLastKnownErrors keeps transient query failures steady in the pool without altering raw percentages", () => {
  const okSnap: AccountLimitsPanelSnapshot = { machines: [{ id: "proxy", source: "cliproxy", displayName: "Proxy", status: "connected", error: null, providers: [{
    id: "cliproxy-claude", displayName: "Claude", updatedAt: new Date(now).toISOString(),
    usage: { status: "ok", planLabel: "2/2 accounts", windows: [] },
    accounts: [
      { key: "a", label: "A", weight: 1, usage: { status: "ok", planLabel: "Max 5x", windows: [{ label: "Weekly limit", usedPercent: 40, resetsAt: atHours(24) }] } },
      { key: "b", label: "B", weight: 1, usage: { status: "ok", planLabel: "Max 5x", windows: [{ label: "Weekly limit", usedPercent: 20, resetsAt: atHours(72) }] } },
    ],
  }] }] };
  const blipSnap: AccountLimitsPanelSnapshot = { machines: [{ ...okSnap.machines[0]!, providers: [{
    ...okSnap.machines[0]!.providers[0]!,
    accounts: [
      okSnap.machines[0]!.providers[0]!.accounts[0]!,
      { key: "b", label: "B", weight: 1, usage: { status: "error", message: "timeout" },
        lastKnown: { updatedAt: atHours(-1), usage: { status: "ok", planLabel: "Max 5x", windows: [{ label: "Weekly limit", usedPercent: 20, resetsAt: atHours(72) }] } } },
    ],
  }] }] };

  const retained = retainLastKnownErrors(blipSnap);
  const beforeAccounts = buildPoolMeterAccounts(okSnap.machines[0]!.providers[0]!.accounts, "7d", now);
  const afterAccounts = buildPoolMeterAccounts(retained.machines[0]!.providers[0]!.accounts, "7d", now);
  const before = quotaMeter({ usedPercent: 30, accounts: beforeAccounts }, { mode: "used", precision: 1, now });
  const after = quotaMeter({ usedPercent: 30, accounts: afterAccounts }, { mode: "used", precision: 1, now });

  assert.equal(afterAccounts.find(a => a.key === "b")?.stale, true);
  assert.equal(before.percent, after.percent);
  assert.deepEqual(before.segments!.map(s => s.percent), after.segments!.map(s => s.percent));
  assert.equal(before.nextRecovery?.gainPercent, after.nextRecovery?.gainPercent);
});

test("partial pools suppress nextRecovery while keeping symmetric per-account segments", () => {
  const accounts = [
    { key: "a1", label: "A1", weight: 1, usedPercent: 40, resetsAt: atHours(24), stale: false },
    { key: "a2", label: "A2", weight: 1, usedPercent: 20, resetsAt: atHours(72), stale: false },
  ];
  for (const mode of ["used", "remaining"] as const) {
    const partial = quotaMeter({ usedPercent: 30, partial: true, accounts }, { mode, precision: 1, now });
    assert.equal(partial.tone, "unknown");
    assert.equal(partial.nextRecovery, null);
    assert.equal(partial.segments!.length, 2);
    const sum = partial.segments!.reduce((acc, seg) => acc + seg.percent, 0);
    assert.ok(Math.abs(sum - partial.percent) < 1e-9);
  }
});
