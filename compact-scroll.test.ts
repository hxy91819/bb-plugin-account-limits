import assert from "node:assert/strict";
import { withBrowser } from "./browser-fixture.js";
import { test } from "node:test";
import { panelStyles } from "./panel-styles.js";

// The Node-only suite has no system-browser dependency. Opt into this real
// layout check with an explicitly provisioned Chromium executable.
const chrome = process.env.CHROME_BIN;

// JSDOM cannot measure overflow. Exercise the plugin CSS inside BB's capped
// sidebar disclosure in Chromium, including content that grows after a refresh.
test("compact content has one continuous host-owned scroll viewport", { skip: !chrome, timeout: 30_000 }, async () => {
  const frames = [400, 800, 1100].flatMap(height => [280, 390].map(width => {
    const document = `<style>html{font-size:16px}body{margin:0}${panelStyles}</style>
      <div id="host" style="max-height:20rem;overflow:auto">
        <section class="limits-panel limits-compact">
          <header class="limits-compact-head">Account quotas</header>
          <div class="limits-compact-body"><p style="height:40px">One account</p></div>
        </section>
      </div>`;
    const escaped = document.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
    return `<iframe width="${width}" height="${height}" srcdoc="${escaped}"></iframe>`;
  })).join("");
  await withBrowser(frames, async ({ evaluate }) => {
    const results = await evaluate(`(() => {
        const results = [...document.querySelectorAll('iframe')].map(frame => {
          const doc = frame.contentDocument, host = doc.querySelector('#host');
          const panel = doc.querySelector('.limits-compact'), body = doc.querySelector('.limits-compact-body');
          const compactHeight = host.getBoundingClientRect().height;
          for (let i = 0; i < 12; i++) body.append(body.firstElementChild.cloneNode(true));
          const scrollers = [host, panel].filter(node =>
            /auto|scroll/.test(frame.contentWindow.getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight + 1
          ).map(node => node.id || node.className);
          const before = body.getBoundingClientRect().top;
          host.scrollTop = 120;
          const distance = before - body.getBoundingClientRect().top;
          host.scrollTop = host.scrollHeight;
          const bottomVisible = body.lastElementChild.getBoundingClientRect().bottom <= host.getBoundingClientRect().bottom + 1;
          return { width: frame.width, height: frame.height, compactHeight, scrollers, distance, bottomVisible };
        });
        return results;
      })()`) as Array<{ width: string; height: string; compactHeight: number; scrollers: string[]; distance: number; bottomVisible: boolean }>;
    assert.equal(results.length, 6);
    for (const result of results) {
      assert.ok(result.compactHeight < 160, "Short content must not reserve a tall empty viewport");
      assert.deepEqual(result.scrollers, ["host"], JSON.stringify(result));
      assert.equal(result.distance, 120, "Scrolling the host must move the visible content continuously");
      assert.equal(result.bottomVisible, true, "The final account must remain reachable");
    }
  });
});

// A multi-service panel is capped at 50svh while long account lists overflow it,
// so a panel-owned background would stop partway down the scrolled content.
test("scrolled compact content keeps one background colour from top to bottom", { skip: !chrome, timeout: 30_000 }, async () => {
  const html = `<style>body{margin:0;background:#20242f}${panelStyles}</style>
    <div id="host" style="--sidebar:#20242f;display:flex;flex-direction:column;width:312px;max-height:50svh;overflow:auto;background:#303030">
      <section class="limits-panel limits-compact" data-multiple>
        <header class="limits-compact-head">Account quotas</header>
        <div class="limits-compact-body"><div class="limits-compact-pane"><div style="height:1200px"></div></div></div>
      </section>
    </div>`;
  await withBrowser(html, async ({ evaluate, screenshot }) => {
    for (const position of ["0", "host.clientHeight / 2", "host.scrollHeight"]) {
      const scrolled = await evaluate(`(() => { const host = document.getElementById("host"); host.scrollTop = ${position}; return host.scrollHeight > host.clientHeight * 2; })()`);
      assert.equal(scrolled, true, "The fixture must overflow the capped panel");
      const png = await screenshot();
      const colours = await evaluate(`(async () => {
        const img = new Image();
        img.src = "data:image/png;base64,${png}";
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0);
        const height = document.getElementById("host").clientHeight;
        return [...new Set(Array.from({ length: height - 4 }, (_, y) => ctx.getImageData(4, y + 2, 1, 1).data.join()))];
      })()`) as string[];
      assert.equal(colours.length, 1, `scrollTop ${position}: ${colours.join(" | ")}`);
    }
  });
});
