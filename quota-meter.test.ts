import assert from "node:assert/strict";
import { test } from "node:test";
import { quotaMeter, quotaValue } from "./quota-meter.js";

const now = Date.parse("2026-10-01T00:00:00Z");
const step = (hours: number, gainPercent: number) => ({
  resetsAt: new Date(now + hours * 3_600_000).toISOString(),
  gainPercent, remainingPercent: null, contributions: [{ label: "Demo", gainPercent }],
});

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

test("the same forecast follows the actual recovery intervals in both directions", () => {
  for (const [steps, overduePercent, unknownPercent, gain, usedStart, remainingStart] of [
    [[step(120, 15), step(144, 14)], 0, 0, 15, 14, 71],
    [[step(4, 5), step(24, 10), step(25, 14)], 0, 0, 15, 14, 71],
    [[step(4, 5), step(18, 10)], 6, 8, 5, 24, 77],
  ] as const) {
    const observation = { usedPercent: 29, recovery: { steps: [...steps], overduePercent, unknownPercent } };
    for (const mode of ["remaining", "used"] as const) {
      const meter = quotaMeter(observation, { mode, now, precision: 1, showForecast: true });
      assert.equal(meter.forecast?.start, mode === "used" ? usedStart : remainingStart);
      assert.equal(meter.forecast?.gain, gain);
      const segments = meter.segments!;
      const actual = segments.filter(s => s.kind !== "empty" && s.kind !== "preview");
      assert.equal(actual.reduce((sum, s) => sum + s.percent, 0), meter.percent);
      const preview = segments.filter(s => s.kind === "preview");
      assert.equal(preview.reduce((sum, s) => sum + s.percent, 0), mode === "remaining" ? gain : 0);
      const partial = quotaMeter({ ...observation, partial: true, coverage: 60 }, { mode, now, precision: 1, showForecast: true });
      assert.equal(partial.tone, "unknown");
      assert.equal(partial.coverage, 60);
      assert.equal(partial.forecast, null);
      if (mode === "used") {
        assert.ok(partial.segments && partial.segments.length > 0);
        assert.equal(partial.segments.reduce((sum, s) => sum + s.percent, 0), partial.percent);
      } else {
        assert.equal(partial.segments, null);
      }
    }
  }
});

test("missing reset times and hidden forecasts never project new capacity", () => {
  for (const mode of ["remaining", "used"] as const) {
    for (const showForecast of [false, true]) {
      const recovery = { steps: showForecast ? [] : [step(4, 30)], unknownPercent: showForecast ? 30 : 0, overduePercent: 70 };
      const meter = quotaMeter({ usedPercent: 100, recovery }, { mode, now, precision: 1, showForecast });
      assert.equal(meter.forecast, null);
      assert.equal(meter.segments!.some(s => s.kind === "preview"), false);
      assert.equal(meter.percent, mode === "used" ? 100 : 0);
    }
  }
});
