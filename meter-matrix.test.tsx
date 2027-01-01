import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { installTestPluginRuntime, loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { withBrowser } from "./browser-fixture.js";
import type { AccountLimitsPanelSnapshot } from "./contract.js";
import { panelStyles } from "./panel-styles.js";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver, IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });

/** Each account is [used percent, hours until reset]. A null usage is a failed read.
 * Reproduce a reported display bug by adding its numbers here before fixing it. */
type Case = { name: string; accounts: Array<[number | null, number | null]>; used: number; gain: number | null };
const cases: Case[] = [
  { name: "reported: 0.8% next batch", accounts: [[3.2, 159], [10, 160], [11, 161], [13, 162]], used: 9.3, gain: 0.8 },
  { name: "wide next batch", accounts: [[30, 120], [28, 144]], used: 29, gain: 15 },
  { name: "medium next batch", accounts: [[10, 120], [48, 144]], used: 29, gain: 5 },
  { name: "almost unused", accounts: [[1, 120], [1, 144]], used: 1, gain: 0.5 },
  { name: "almost exhausted", accounts: [[96, 120], [100, 144]], used: 98, gain: 48 },
  { name: "exhausted", accounts: [[100, 120], [100, 144]], used: 100, gain: 50 },
  { name: "several batches within 24h", accounts: [[3, 5], [3, 8], [60, 12], [54, 100]], used: 30, gain: 16.5 },
  { name: "narrow batches within 24h", accounts: [[2, 5], [2, 8], [2, 12], [54, 100]], used: 15, gain: 1.5 },
  { name: "one shared reset", accounts: [[40, 120], [20, 120]], used: 30, gain: 30 },
  { name: "unknown reset", accounts: [[30, 120], [20, null]], used: 25, gain: 15 },
  { name: "unused", accounts: [[0, 120], [0, 144]], used: 0, gain: null },
  { name: "partial coverage", accounts: [[30, 120], [null, null]], used: 30, gain: null },
  { name: "reported: partial multi-account", accounts: [[44, 22], [18, 60], [35, 96], [28, 120], [32, 144], [null, null]], used: 31.4, gain: null },
];
/** Used mode runs from unknown resets, through the latest batch, to the next one. Derived from the inputs, not the DOM. */
function usedBatches({ accounts }: Case) {
  const known = accounts.filter(([used]) => used !== null);
  const batches = new Map<number, number>();
  for (const [used, hours] of known) if (used) batches.set(hours ?? Infinity, (batches.get(hours ?? Infinity) ?? 0) + used / known.length);
  let end = 0;
  return [...batches].sort(([a], [b]) => b - a).map(([hours, percent]) => ({ unknown: hours === Infinity, start: end, end: end += percent }));
}
const modes = ["已用", "剩余"] as const;
const widths = [220, 290, 420];
const scale = 3;

test("used and remaining meters both draw every quota state cleanly", { skip: !process.env.CHROME_BIN, timeout: 60_000 }, async t => {
  installTestPluginRuntime();
  const app = await loadPluginApp(() => import("./app.js"));
  const footer = app.experimentalSidebarFooterItems[0]!;
  if (footer.kind !== "disclosure") throw new Error("Missing disclosure");
  const now = Date.now();
  const rows: string[] = [];
  for (const [index, { name, accounts }] of cases.entries()) {
    dom.window.localStorage.clear();
    const snapshot: AccountLimitsPanelSnapshot = { machines: [{ id: "demo", displayName: "Demo", source: "cliproxy", status: "connected", error: null,
      providers: [{ id: "cliproxy-codex", displayName: "Codex", updatedAt: new Date(now).toISOString(),
        usage: { status: "ok", planLabel: null, windows: [] },
        accounts: accounts.map(([usedPercent, hours], key) => ({ key: String(key), label: `Demo ${key}`, weight: 1,
          usage: usedPercent === null ? { status: "error" as const, message: "Demo failure" }
            : { status: "ok" as const, planLabel: "Pro", windows: [{ label: "Weekly limit", usedPercent,
              resetsAt: hours === null ? null : new Date(now + hours * 3_600_000 + 60_000).toISOString() }] } })),
      }] }] };
    const compact = renderSlot(footer, { dismiss() {} }, { rpc: { readAccountLimits: () => snapshot } });
    await compact.findByRole("button", { name: "小窗：已用" });
    for (const mode of modes) {
      await act(async () => { compact.getByRole("button", { name: `小窗：${mode}` }).click(); });
      const bar = await compact.findByRole("progressbar", { name: new RegExp(`7d ${mode}额度$`, "u") });
      const meter = bar.closest(".limits-meter")!.outerHTML;
      for (const width of widths) rows.push(`<div class="cell" style="width:${width}px" data-case="${index}" data-mode="${mode}" data-width="${width}">
        <small>${name} · ${mode}</small><section class="limits-panel limits-compact"><ul class="limits-meters">${meter}</ul></section></div>`);
    }
    compact.lifecycle.unmount();
  }
  t.after(() => dom.window.localStorage.clear());

  const html = `<style>${panelStyles}
    :root { --foreground:#ebdbb2; --sidebar-foreground:#ebdbb2; --primary:#e8b84a; --background:#20242f; --card:#20242f; --border:#555; --muted:#333; --muted-foreground:#92959c; --success:#8ec07c; --warning:#fabd2f; --warning-text:#fabd2f; --destructive:#fb4934; }
    body { margin:0; background:#303030; font-family:sans-serif; } * { transition:none !important; }
    #sheet { display:grid; grid-template-columns:repeat(3, max-content); gap:12px 24px; padding:12px; }
    small { color:#92959c; font-size:9px; }
  </style><div id="sheet">${rows.join("")}</div>`;
  await withBrowser(html, async ({ evaluate, screenshot }) => {
    const png = await screenshot();
    if (process.env.METER_SHEET) await writeFile(process.env.METER_SHEET, Buffer.from(png, "base64"));
    const problems = await evaluate(`(async () => {
      const cases = ${JSON.stringify(cases.map(item => ({
        ...item,
        partial: item.accounts.some(([used]) => used === null),
        batches: usedBatches(item),
      })))}, scale = ${scale}, problems = [];
      const img = new Image();
      img.src = "data:image/png;base64,${png}";
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.width; canvas.height = img.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const distance = (a, b) => Math.max(...[0, 1, 2].map(i => Math.abs(a[i] - b[i])));
      const texts = {};
      for (const cell of document.querySelectorAll(".cell")) {
        const { used, gain, name, batches, partial } = cases[cell.dataset.case], mode = cell.dataset.mode, remaining = mode === "剩余";
        const report = message => problems.push([name, mode, cell.dataset.width + "px", message].join(" | "));
        const bar = cell.querySelector('[role="progressbar"]'), rect = bar.getBoundingClientRect();
        if (rect.bottom * scale > img.height) { report("outside the screenshot"); continue; }
        const box = cell.getBoundingClientRect();
        for (const node of cell.querySelectorAll(".limits-meter *")) {
          const r = node.getBoundingClientRect();
          if (r.width && (r.left < box.left - 1 || r.right > box.right + 1)) { report("content overflows: " + node.className); break; }
        }
        const value = remaining ? 100 - used : used;
        if (Math.abs(Number(bar.getAttribute("aria-valuenow")) - value) > .05) report("wrong value " + bar.getAttribute("aria-valuenow"));
        const forecast = cell.querySelector('[role="group"]');
        if (Boolean(forecast) !== (gain !== null)) { report("unexpected forecast state"); continue; }
        const lines = [.3, .5, .7].map(y => Math.floor((rect.top + rect.height * y) * scale));
        const pixel = (at, y) => ctx.getImageData(Math.floor(at), y, 1, 1).data;
        if (partial) {
          const knownEl = bar.querySelector(".limits-meter-known"), unknownEl = bar.querySelector(".limits-meter-unknown");
          if (!knownEl || !unknownEl) { report("missing partial track regions"); continue; }
          const kRect = knownEl.getBoundingClientRect(), uRect = unknownEl.getBoundingClientRect();
          if (!remaining && batches.length > 1) {
            const segs = knownEl.querySelectorAll(".limits-recovery-segment");
            if (segs.length !== batches.length) report("partial used bar lost per-batch segments (" + segs.length + "/" + batches.length + ")");
            const kx = percent => (kRect.left + kRect.width * percent / 100) * scale;
            let previous = null;
            for (const [index, batch] of batches.entries()) {
              const wide = (batch.end - batch.start) * kRect.width / 100 >= 6;
              const middle = pixel(kx((batch.start + batch.end) / 2), lines[1]);
              if (previous && distance(previous, middle) < 8) report("partial batch " + (index + 1) + " looks like the batch before it");
              if (wide && index < batches.length - 1 && lines.some(y => distance(pixel(kx(batch.end) - scale / 2, y), middle) < 12)) report("partial batch " + (index + 1) + " has no divider");
              previous = middle;
            }
          }
          const uxs = [];
          for (let i = Math.ceil((uRect.left + 2) * scale); i < Math.floor((uRect.right - 2) * scale); i++) uxs.push(i);
          const uCols = uxs.map(i => pixel(i, lines[1]));
          const uSpread = uCols.length ? Math.max(...uCols.map(c => distance(c, uCols[0]))) : 0;
          if (uRect.width >= 14 && uSpread < 10) report("unknown capacity region is flat solid instead of hatched");
          continue;
        }
        if (gain === null) continue;
        const text = forecast.innerText.trim(), key = cell.dataset.case + cell.dataset.width;
        if (texts[key] !== undefined && texts[key] !== text) report("forecast text differs between modes");
        texts[key] = text;

        // Rows away from the antialiased top and bottom edge must agree about every boundary.
        const x = percent => (rect.left + rect.width * percent / 100) * scale;
        const span = (from, to) => { const xs = []; for (let i = Math.ceil(x(from)) + 1; i < Math.floor(x(to)) - 1; i++) xs.push(i); return xs; };
        const start = remaining ? 100 - used : used - gain, end = start + gain;
        // Remaining mode leaves later batches empty; used mode is empty after the used amount.
        const vacant = remaining ? (end < 99 ? (end + 100) / 2 : null) : (used < 99 ? (used + 100) / 2 : null);
        const empty = vacant === null ? null : pixel(x(vacant), lines[1]);
        const inner = span(start, end), area = inner.length ? inner : [x((start + end) / 2)], narrow = (end - start) * rect.width / 100 < 12;
        const colours = area.flatMap(i => lines.map(y => pixel(i, y)));
        if (!remaining && empty && (distance(pixel(x(used) - 3, lines[1]), empty) < 15 || distance(pixel(x(used) + 3, lines[1]), empty) > 6)) report("used quota ends at the wrong place");
        if (!remaining) {
          const all = [.12, .3, .5, .7, .88].map(y => Math.floor((rect.top + rect.height * y) * scale));
          let previous = null;
          for (const [index, batch] of batches.entries()) {
            const label = "batch " + (index + 1), wide = (batch.end - batch.start) * rect.width / 100 >= 6;
            const middle = pixel(x((batch.start + batch.end) / 2), lines[1]);
            // Skip the track's own rounded ends and the 1px divider that closes a wide batch.
            const xs = span(batch.start, batch.end).filter(i => i > x(0) + 6 && i < x(100) - 6 && i < x(batch.end) - scale - 1);
            const spread = Math.max(0, ...xs.flatMap(i => all.map(y => distance(pixel(i, y), middle))));
            if (!batch.unknown && spread > 6) report(label + " is not one clean block");
            if (batch.unknown && spread < 15) report(label + " with unknown reset lost its hatching");
            const last = index === batches.length - 1;
            if (wide && !last && !batch.unknown && lines.some(y => distance(pixel(x(batch.end) - scale / 2, y), middle) < 15)) report(label + " has no divider");
            if (previous && !batch.unknown && distance(previous, middle) < 15) report(label + " looks like the batch before it");
            previous = batch.unknown ? null : middle;
          }
        }
        if (remaining) {
          const solid = span(0, start).filter(i => i > x(0) + 6);
          if (solid.length) {
            const fill = pixel(solid[0], lines[1]);
            if (solid.some(i => lines.some(y => distance(pixel(i, y), fill) > 6))) report("current quota is not one clean bar");
            // Outer rows expose a rounded cap that leaves a notch before the forecast.
            const edge = Math.floor(x(start)) - 2, outer = [.12, .88].map(y => Math.floor((rect.top + rect.height * y) * scale));
            if (start > 3 && outer.some(y => distance(pixel(edge, y), fill) > 6)) report("notch at the end of current quota");
            if (distance(colours[0], fill) < 20) report("forecast looks like current quota");
          }
        }
        const spread = Math.max(...colours.map(c => distance(c, colours[0])));
        // Used mode shades each batch separately, checked above, so only remaining mode must be uniform here.
        if (remaining && narrow && spread > 6) report("forecast is drawn as fragments");
        if (remaining && !narrow && spread < 15) report("wide forecast lost its hatching");
        if (empty && Math.max(...colours.map(c => distance(c, empty))) < 15) report("forecast is invisible");
      }
      return problems;
    })()`) as string[];
    assert.deepEqual(problems, []);
  }, { scale, width: 1060, height: 3000 });
});
