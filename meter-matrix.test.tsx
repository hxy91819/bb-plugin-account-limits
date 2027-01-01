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

/** Each account is [used percent, hours until reset, stale?]. Null usage with no stale is a never-measured failure. */
type CaseAccount = [number | null, number | null, boolean?];
type Case = { name: string; accounts: CaseAccount[]; used: number; gain: number | null };
const cases: Case[] = [
  { name: "reported: 0.8% next batch", accounts: [[3.2, 159], [10, 160], [11, 161], [13, 162]], used: 9.3, gain: 0.8 },
  { name: "wide next batch", accounts: [[30, 120], [28, 144]], used: 29, gain: 15 },
  { name: "almost unused", accounts: [[1, 120], [1, 144]], used: 1, gain: 0.5 },
  { name: "almost exhausted", accounts: [[96, 120], [100, 144]], used: 98, gain: 48 },
  { name: "exhausted", accounts: [[100, 120], [100, 144]], used: 100, gain: 50 },
  { name: "one shared reset", accounts: [[40, 120], [20, 120]], used: 30, gain: 30 },
  { name: "unknown reset", accounts: [[30, 120], [20, null]], used: 25, gain: 15 },
  { name: "unused", accounts: [[0, 120], [0, 144]], used: 0, gain: 0 },
  { name: "stale cached account retained (*)", accounts: [[44, 22], [18, 60], [35, 96], [28, 120], [32, 144], [11, 48, true]], used: 28, gain: 7.3 },
  { name: "unmeasured failure (no cache)", accounts: [[44, 22], [18, 60], [35, 96], [null, null]], used: 32.3, gain: null },
];

const modes = ["已用", "剩余"] as const;
const widths = [220, 290, 420];
const scale = 3;

test("used and remaining meters both draw symmetric per-account segments cleanly", { skip: !process.env.CHROME_BIN, timeout: 60_000 }, async t => {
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
        accounts: accounts.map(([usedPercent, hours, stale], key) => {
          const resetsAt = hours === null ? null : new Date(now + hours * 3_600_000 + 60_000).toISOString();
          if (usedPercent === null) return { key: String(key), label: `Demo ${key}`, weight: 1, usage: { status: "error" as const, message: "Demo failure" } };
          if (stale) return { key: String(key), label: `Demo ${key}`, weight: 1, usage: { status: "error" as const, message: "Transient blip" },
            lastKnown: { updatedAt: new Date(now - 300_000).toISOString(), usage: { status: "ok" as const, planLabel: "Pro", windows: [{ label: "Weekly limit", usedPercent, resetsAt }] } } };
          return { key: String(key), label: `Demo ${key}`, weight: 1,
            usage: { status: "ok" as const, planLabel: "Pro", windows: [{ label: "Weekly limit", usedPercent, resetsAt }] } };
        }),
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
      const cases = ${JSON.stringify(cases)}, scale = ${scale}, problems = [];
      const img = new Image();
      img.src = "data:image/png;base64,${png}";
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.width; canvas.height = img.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0);
      const distance = (a, b) => Math.max(...[0, 1, 2].map(i => Math.abs(a[i] - b[i])));
      const recoveryTexts = {};
      for (const cell of document.querySelectorAll(".cell")) {
        const { used, gain, name, accounts } = cases[cell.dataset.case], mode = cell.dataset.mode, remaining = mode === "剩余";
        const report = message => problems.push([name, mode, cell.dataset.width + "px", message].join(" | "));
        const bar = cell.querySelector('[role="progressbar"]'), rect = bar.getBoundingClientRect();
        if (rect.bottom * scale > img.height) { report("outside the screenshot"); continue; }
        const box = cell.getBoundingClientRect();
        for (const node of cell.querySelectorAll(".limits-meter *")) {
          const r = node.getBoundingClientRect();
          if (r.width && (r.left < box.left - 1 || r.right > box.right + 1)) { report("content overflows: " + node.className); break; }
        }
        const value = remaining ? 100 - used : used;
        if (Math.abs(Number(bar.getAttribute("aria-valuenow")) - value) > .15) report("wrong value " + bar.getAttribute("aria-valuenow"));
        const recovery = cell.querySelector(".limits-next-recovery");
        if (Boolean(recovery) !== (gain !== null)) { report("unexpected recovery row state"); continue; }
        if (recovery) {
          const text = recovery.innerText.trim(), key = cell.dataset.case + cell.dataset.width;
          if (recoveryTexts[key] !== undefined && recoveryTexts[key] !== text) report("recovery row differs between modes");
          recoveryTexts[key] = text;
        }
        const activeCount = accounts.filter(([u]) => u !== null && (remaining ? 100 - u : u) > 0).length;
        const segs = [...bar.querySelectorAll(".limits-meter-segment")];
        if (segs.length !== activeCount) report("segment count mismatch " + segs.length + "/" + activeCount);
        const totalSegW = segs.reduce((sum, el) => sum + el.getBoundingClientRect().width, 0);
        const expectedW = rect.width * value / 100;
        if (Math.abs(totalSegW - expectedW) > 1.5) report("filled width mismatch " + totalSegW.toFixed(1) + " vs " + expectedW.toFixed(1));
        if (segs.length > 0 && value < 96) {
          const y = Math.floor((rect.top + rect.height / 2) * scale);
          const empty = ctx.getImageData(Math.floor((rect.left + rect.width * 0.98) * scale), y, 1, 1).data;
          const firstRect = segs[0].getBoundingClientRect();
          if (firstRect.width >= 3) {
            const fill = ctx.getImageData(Math.floor((firstRect.left + firstRect.width / 2) * scale), y, 1, 1).data;
            if (distance(fill, empty) < 25) report("first segment invisible against empty track");
          }
        }
      }
      return problems;
    })()`) as string[];
    assert.deepEqual(problems, []);
  }, { scale, width: 1060, height: 2600 });
});
