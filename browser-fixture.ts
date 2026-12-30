import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function withBrowser(html: string, run: (page: {
  evaluate(expression: string): Promise<unknown>;
  screenshot(): Promise<string>;
}) => Promise<void>, { scale = 1, width = 1024, height = 768 } = {}) {
  const chrome = process.env.CHROME_BIN;
  assert.ok(chrome);
  const directory = await mkdtemp(join(tmpdir(), "quota-browser-"));
  const browser = spawn(chrome, [
    "--headless", `--window-size=${width},${height}`, `--force-device-scale-factor=${scale}`, "--no-sandbox", "--disable-gpu", "--disable-background-networking",
    "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0",
    `--user-data-dir=${join(directory, "profile")}`, "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  let diagnostics = "";
  browser.stderr.on("data", chunk => { diagnostics = (diagnostics + String(chunk)).slice(-4000); });
  let startupError: Error | undefined;
  browser.on("error", error => { startupError = error; });
  let socket: WebSocket | undefined;
  try {
    const file = join(directory, "fixture.html");
    await writeFile(file, `<!doctype html><body>${html}`);
    let port: string | undefined;
    for (let attempt = 0; attempt < 400; attempt++) {
      if (startupError) throw startupError;
      assert.equal(browser.exitCode, null, `Chromium exited before startup: ${diagnostics}`);
      const fromStderr = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//u.exec(diagnostics)?.[1];
      if (fromStderr) { port = fromStderr; break; }
      try { port = (await readFile(join(directory, "profile/DevToolsActivePort"), "utf8")).split("\n")[0]; break; }
      catch { await new Promise(resolve => setTimeout(resolve, 50)); }
    }
    assert.ok(port, `Chromium (${chrome}) must start its debugging endpoint: ${diagnostics}`);
    let page;
    for (let attempt = 0; attempt < 100; attempt++) {
      const tabs = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as Array<{ type: string; webSocketDebuggerUrl: string }>;
      page = tabs.find(tab => tab.type === "page");
      if (page) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(page, "Chromium must expose a page");
    socket = new WebSocket(page.webSocketDebuggerUrl);
    const connection = socket;
    await new Promise<void>((resolve, reject) => {
      connection.addEventListener("open", () => resolve(), { once: true });
      connection.addEventListener("error", () => reject(new Error("Cannot connect to Chromium")), { once: true });
    });
    let sequence = 0;
    const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
    connection.addEventListener("message", event => {
      const response = JSON.parse(String(event.data));
      const task = pending.get(response.id);
      if (!task) return;
      pending.delete(response.id);
      if (response.error) task.reject(new Error(JSON.stringify(response.error)));
      else task.resolve(response.result);
    });
    const call = (method: string, params: object = {}) => new Promise<any>((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      connection.send(JSON.stringify({ id, method, params }));
    });
    const evaluate = async (expression: string) => {
      const result = await call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      assert.equal(result.exceptionDetails, undefined, result.exceptionDetails?.exception?.description);
      return result.result.value;
    };
    const url = pathToFileURL(file).href;
    await call("Page.navigate", { url });
    for (let attempt = 0; attempt < 200; attempt++) {
      if (await evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === "complete"`)) {
        await run({ evaluate, screenshot: async () => {
          await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
          return (await call("Page.captureScreenshot")).data;
        } });
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail("Browser fixture did not load");
  } finally {
    socket?.close();
    browser.kill();
    if (browser.pid && browser.exitCode === null && browser.signalCode === null) {
      await new Promise(resolve => browser.once("exit", resolve));
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
