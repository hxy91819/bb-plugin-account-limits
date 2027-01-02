import assert from "node:assert/strict";
import { test } from "node:test";
import { createNativeProviderPanelReader } from "./native-provider-panel.js";
import { groupNativeCodexProfiles } from "./codex-profile-pool.js";
import { aggregateCliproxyPool } from "./pool.js";

const hosts = [{ id: "local", name: "Local", status: "connected" }, { id: "remote", name: "Remote", status: "connected" }];
const providers = [{ id: "codex", displayName: "Codex" }, { id: "claude-code", displayName: "Claude" }];
const ok = { status: "ok" as const, planLabel: "Pro", accountEmail: "demo@example.test", windows: [
  { label: "Weekly limit", usedPercent: 42, resetsAt: "2026-10-24T00:00:00Z" },
] };

test("BB providers are visible without Account Pooler or CLI Proxy; hosts and failures stay independent", async () => {
  const reader = createNativeProviderPanelReader({ listHosts: async () => hosts, listProviders: async () => providers,
    readUsage: async ({ hostId, providerId }) => {
      if (hostId === "remote") throw new Error("offline");
      return { [providerId]: providerId === "codex" ? ok : { status: "expired" } };
    },
  });
  const result = await reader({});
  assert.equal(result.machines.length, 2);
  const local = result.machines[0]!;
  assert.equal(local.source, "bb-providers");
  assert.equal(local.providers[0]!.accounts[0]!.usage.status, "ok");
  assert.equal(local.providers[0]!.usage.status === "ok" && local.providers[0]!.usage.windows[0]!.usedPercent, 42);
  assert.equal(local.providers[1]!.usage.status, "expired");
  assert.equal(result.machines[1]!.providers[0]!.usage.status, "error");
});

test("targeted refresh only queries the selected provider and preserves other cached providers", async () => {
  const calls: string[] = [];
  const reader = createNativeProviderPanelReader({ listHosts: async () => [hosts[0]!], listProviders: async () => providers,
    readUsage: async ({ providerId, refresh }) => { calls.push(`${providerId}:${refresh}`); return { [providerId]: ok }; },
  });
  await reader({});
  calls.length = 0;
  const result = await reader({ force: true, providerIds: ["codex"] });
  assert.deepEqual(calls, ["codex:true"]);
  assert.equal(result.machines[0]!.providers.length, 2);
});

test("unsupported usage is omitted and overage is displayed as exhausted", async () => {
  const reader = createNativeProviderPanelReader({ listHosts: async () => [hosts[0]!], listProviders: async () => providers,
    readUsage: async ({ providerId }) => providerId === "codex" ? {} : { [providerId]: { ...ok, windows: [{ ...ok.windows[0]!, usedPercent: 125 }] } },
  });
  const result = await reader({});
  assert.equal(result.machines[0]!.providers.length, 1);
  const provider = result.machines[0]!.providers[0]!;
  assert.equal(provider.usage.status === "ok" && provider.usage.windows[0]!.usedPercent, 100);
});

test("discovery failures preserve the last observation with a visible cache warning", async () => {
  let fail = false;
  const reader = createNativeProviderPanelReader({ listHosts: async () => [hosts[0]!],
    listProviders: async () => { if (fail) throw new Error("offline"); return providers; },
    readUsage: async ({ providerId }) => ({ [providerId]: ok }),
  });
  const original = await reader({});
  fail = true;
  const failed = await reader({});
  assert.equal(failed.machines[0]!.status, "connected");
  assert.deepEqual(failed.machines[0]!.providers, original.machines[0]!.providers);
  assert.match(failed.machines[0]!.error!, /缓存/u);
});

test("providers without verified fresh collection remain unknown even on forced reads", async () => {
  const reader = createNativeProviderPanelReader({ listHosts: async () => [hosts[0]!], listProviders: async () => providers,
    readUsage: async ({ providerId }) => ({ [providerId]: ok }),
  });
  for (const force of [false, true]) {
    const snapshot = await reader({ force });
    for (const provider of snapshot.machines[0]!.providers) {
      assert.equal(provider.updatedAt, null);
      assert.equal(provider.accounts[0]!.updatedAt, null);
    }
  }
});

test("targeted reads after reload keep unselected providers as unread rows without querying them", async () => {
  const calls: string[] = [];
  const reader = createNativeProviderPanelReader({ listHosts: async () => [hosts[0]!], listProviders: async () => providers,
    readUsage: async ({ providerId }) => { calls.push(providerId); return { [providerId]: ok }; },
  });
  const snapshot = await reader({ force: true, providerIds: ["codex"] });
  assert.deepEqual(calls, ["codex"]);
  assert.equal(snapshot.machines[0]!.providers.length, 2);
  assert.equal(snapshot.machines[0]!.providers[1]!.usage.status, "error");
});

test("initial discovery failure stays visible, and disconnected machines never query usage", async () => {
  let connected = true;
  let fail = true;
  let reads = 0;
  const reader = createNativeProviderPanelReader({
    listHosts: async () => [{ ...hosts[0]!, status: connected ? "connected" : "disconnected" }],
    listProviders: async () => { if (fail) throw new Error("offline"); return providers; },
    readUsage: async ({ providerId }) => { reads++; return { [providerId]: ok }; },
  });
  const failed = await reader({});
  assert.equal(failed.machines[0]!.status, "error");
  assert.equal(failed.machines[0]!.providers.length, 0);
  connected = false;
  assert.equal((await reader({})).machines.length, 0);
  connected = true;
  fail = false;
  await reader({});
  reads = 0;
  connected = false;
  assert.equal((await reader({})).machines[0]!.status, "disconnected");
  assert.equal(reads, 0);
});

test("verified native collectors restore weekly pacing and cached failures keep the original collection time", async () => {
  const { buildWeeklyPace } = await import("./weekly-pace.js");
  let now = Date.parse("2026-10-17T00:00:00Z");
  let failDiscovery = false;
  const reader = createNativeProviderPanelReader({
    listHosts: async () => [hosts[0]!],
    listProviders: async () => {
      if (failDiscovery) throw new Error("offline");
      return [{ id: "codex-personal", displayName: "Personal Codex", pluginId: "provider-codex" },
        { id: "claude-code", displayName: "Claude", pluginId: "provider-claude-code" },
        { id: "acp-custom", displayName: "Custom", pluginId: "provider-acp" }];
    },
    readUsage: async ({ providerId }) => ({ [providerId]: { ...ok, windows: [{ ...ok.windows[0]!, resetsAt: "2026-10-22T00:00:00Z" }] } }),
    now: () => now,
  });
  const snapshot = await reader({});
  const [codex, claude, thirdParty] = snapshot.machines[0]!.providers;
  assert.equal(codex!.updatedAt, "2026-10-17T00:00:00.000Z");
  assert.equal(claude!.updatedAt, codex!.updatedAt);
  assert.equal(thirdParty!.updatedAt, null);
  const account = codex!.accounts[0]!;
  assert.equal(account.usage.status, "ok");
  if (account.usage.status !== "ok") return;
  assert.notEqual(buildWeeklyPace([account], account.usage.windows[0]!.id!, now).level, "unknown");
  failDiscovery = true;
  now += 2 * 3_600_000;
  const cached = await reader({ force: true });
  assert.equal(cached.machines[0]!.providers[0]!.updatedAt, codex!.updatedAt);
  assert.equal(buildWeeklyPace(cached.machines[0]!.providers[0]!.accounts, account.usage.windows[0]!.id!, now).level, "unknown");
});

test("native raw window IDs stay unchanged while pooled same-name windows remain independent", async () => {
  for (const explicitIds of [false, true]) {
    const reader = createNativeProviderPanelReader({ listHosts: async () => [hosts[0]!],
      listProviders: async () => [{ id: "codex", displayName: "Codex" }, { id: "codex-l", displayName: "L" }],
      readUsage: async ({ providerId }) => {
        const primary = { label: "Weekly limit", kind: "weekly", usedPercent: providerId === "codex" ? 10 : 20, resetsAt: null, ...(explicitIds ? { id: 7 } : {}) };
        const secondary = { ...primary, usedPercent: providerId === "codex" ? 90 : 80, ...(explicitIds ? { id: 9 } : {}) };
        return { [providerId]: { ...ok, accountKey: `openai:chatgpt:${providerId}`, windows: providerId === "codex" ? [primary, secondary]
          : [{ label: "5-hour limit", kind: "five-hour", usedPercent: 12, resetsAt: null }, ...(explicitIds ? [secondary, primary] : [primary, secondary])] } };
      },
    });
    const raw = await reader({});
    const main = raw.machines[0]!.providers[0]!;
    assert.equal(main.accounts[0]!.accountKey, "openai:chatgpt:codex");
    if (main.accounts[0]!.usage.status !== "ok") throw new Error("Expected quota");
    assert.deepEqual(main.accounts[0]!.usage.windows.map(window => window.id), explicitIds
      ? ['["weekly",7,null]', '["weekly",9,null]'] : ['["weekly",0,null]', '["weekly",1,null]']);
    const pooled = groupNativeCodexProfiles(raw).machines[0]!.providers[0]!;
    const result = aggregateCliproxyPool(pooled.accounts);
    if (result.status !== "ok") throw new Error("Expected pool");
    assert.deepEqual(result.windows.filter(window => window.kind === "weekly").map(window => window.usedPercent), [15, 85]);
  }
});

test("a failed Codex profile stays in the pool with its last quota, flagged and without changing totals", async () => {
  let failing = false;
  const reader = createNativeProviderPanelReader({ listHosts: async () => [hosts[0]!],
    listProviders: async () => [{ id: "codex", displayName: "Codex" }, { id: "codex-b", displayName: "Codex · B" }],
    readUsage: async ({ providerId }) => ({ [providerId]: failing && providerId === "codex-b"
      ? { status: "error", message: "HTTP 403", accountEmail: null, planLabel: null }
      : { ...ok, accountKey: `openai:chatgpt:${providerId}`, windows: [{ ...ok.windows[0]!, resetsAt: null, usedPercent: providerId === "codex" ? 20 : 80 }] } }),
  });
  const total = async () => {
    const { visibleQuota, quotaAlerts } = await import("./quota-presentation.js");
    const raw = await reader({ force: true });
    const shown = visibleQuota(raw, true)!.machines[0]!.providers;
    assert.deepEqual(shown.map(provider => provider.id), ["codex:profiles"]);
    const pool = aggregateCliproxyPool(shown[0]!.accounts);
    if (pool.status !== "ok") throw new Error("Expected pool");
    return { used: pool.windows[0]!.usedPercent, flags: shown[0]!.accounts.map(account => account.staleError), alerts: quotaAlerts(raw).length };
  };
  assert.deepEqual(await total(), { used: 50, flags: [undefined, undefined], alerts: 1 });
  failing = true;
  // Repeated failures keep the identity and reading.
  for (let attempt = 0; attempt < 2; attempt++) assert.deepEqual(await total(), { used: 50, flags: [undefined, "HTTP 403"], alerts: 0 });
});

test("refreshing one native Codex pool never queries another host even when profile IDs overlap", async () => {
  const calls: string[] = [];
  const reader = createNativeProviderPanelReader({
    listHosts: async () => [{ id: "a", name: "A", status: "connected" }, { id: "b", name: "B", status: "connected" }],
    listProviders: async hostId => [{ id: "codex", displayName: "Codex" }, { id: hostId === "a" ? "codex-l" : "codex-work", displayName: "Second" }],
    readUsage: async ({ hostId, providerId }) => { calls.push(`${hostId}:${providerId}`); return { [providerId]: ok }; },
  });
  await reader({});
  calls.length = 0;
  const result = await reader({ hostId: "a", providerIds: ["codex:profiles"], force: true });
  assert.deepEqual(calls, ["a:codex", "a:codex-l"]);
  assert.deepEqual(result.machines.map(machine => machine.id), ["bb:a"]);
});

test("connected hosts query in parallel and a slow provider does not stall rolling concurrency", async () => {
  const started: string[] = [];
  let releaseHostA!: () => void;
  const hostAGate = new Promise<void>(resolve => { releaseHostA = resolve; });
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>(resolve => { releaseSlow = resolve; });
  const reader = createNativeProviderPanelReader({
    listHosts: async () => [{ id: "a", name: "A", status: "connected" }, { id: "b", name: "B", status: "connected" }],
    listProviders: async hostId => {
      started.push(`list:${hostId}`);
      if (hostId === "a") await hostAGate;
      return hostId === "a"
        ? [{ id: "p1", displayName: "P1" }, { id: "p2", displayName: "P2" }, { id: "p3", displayName: "P3" }, { id: "p4", displayName: "P4" }, { id: "p5", displayName: "P5" }]
        : [{ id: "p1", displayName: "P1" }];
    },
    readUsage: async ({ hostId, providerId }) => {
      started.push(`${hostId}:${providerId}`);
      if (hostId === "a" && providerId === "p1") await slowGate;
      return { [providerId]: ok };
    },
  });

  const pending = reader({});
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(started.includes("list:b"), "host B must start without waiting for host A");
  releaseHostA();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(started.includes("a:p5"), "p5 must start as soon as fast slots free up while p1 is still pending");
  releaseSlow();
  const snapshot = await pending;
  assert.deepEqual(snapshot.machines.map(machine => machine.id), ["bb:a", "bb:b"]);
  assert.deepEqual(snapshot.machines[0]!.providers.map(provider => provider.id), ["p1", "p2", "p3", "p4", "p5"]);
});

test("transient native provider errors retain lastKnown history while auth failures do not", async () => {
  let now = Date.parse("2026-12-09T10:00:00Z");
  let mode: "ok" | "error" | "expired" = "ok";
  const reader = createNativeProviderPanelReader({
    listHosts: async () => [hosts[0]!],
    listProviders: async () => [{ id: "acp-agy", displayName: "Antigravity (AGY)", pluginId: "acp-extensions" }],
    now: () => now,
    readUsage: async () => ({
      "acp-agy": mode === "ok"
        ? ok
        : mode === "error"
          ? { status: "error", message: "temporary glitch", accountEmail: null, planLabel: null }
          : { status: "expired" },
    }),
  });
  const healthy = await reader({});
  assert.equal(healthy.machines[0]!.providers[0]!.accounts[0]!.lastKnown, undefined);

  mode = "error";
  now += 5 * 60_000;
  const failed = await reader({});
  const failedAccount = failed.machines[0]!.providers[0]!.accounts[0]!;
  assert.equal(failedAccount.usage.status, "error");
  assert.equal(failedAccount.lastKnown?.updatedAt, "2026-12-09T10:00:00.000Z");
  assert.equal(failedAccount.lastKnown?.usage.windows[0]?.usedPercent, 42);

  mode = "expired";
  const expired = await reader({});
  assert.equal(expired.machines[0]!.providers[0]!.accounts[0]!.usage.status, "expired");
  assert.equal(expired.machines[0]!.providers[0]!.accounts[0]!.lastKnown, undefined);
});

test("Antigravity and AGY rate Gemini and Claude/GPT independently without trusting unrelated ACP collectors", async () => {
  const { compactServiceSummaries } = await import("./quota-presentation.js");
  const now = Date.parse("2026-12-10T00:00:00Z");
  const reader = createNativeProviderPanelReader({
    listHosts: async () => [hosts[0]!],
    listProviders: async () => [
      { id: "acp-antigravity", displayName: "Antigravity", pluginId: "provider-acp" },
      { id: "acp-agy", displayName: "AGY", pluginId: "bb--provider-antigravity" },
      { id: "acp-agy-legacy", displayName: "Other", pluginId: "provider-acp" },
      { id: "acp-other", displayName: "Other", pluginId: "acp-extensions" },
    ],
    now: () => now,
    readUsage: async ({ providerId }) => ({ [providerId]: { ...ok, windows: providerId === "acp-antigravity" ? [
      { label: "Gemini Models: Weekly Limit", usedPercent: 1, resetsAt: "2026-12-16T23:00:00Z", model: "Gemini", kind: "weekly" },
      { label: "Gemini Models: Five Hour Limit", usedPercent: 100, resetsAt: "2026-12-10T03:00:00Z", model: "Gemini", kind: "five-hour" },
      { label: "Claude and GPT models: Weekly Limit", usedPercent: 80, resetsAt: "2026-12-16T00:00:00Z", model: "Claude and GPT", kind: "weekly" },
    ] : [
      { label: "Gemini Models: Weekly limit", usedPercent: 1, resetsAt: "2026-12-16T23:00:00Z" },
      { label: "Claude and GPT models: Weekly limit", usedPercent: 80, resetsAt: "2026-12-16T00:00:00Z" },
    ] } }),
  });
  const [antigravity, agy, otherAcp, otherLegacy] = (await reader({})).machines[0]!.providers;
  assert.deepEqual(compactServiceSummaries(antigravity!, now).map(metric => metric.pace?.level), ["blocked", "conserve"]);
  assert.deepEqual(compactServiceSummaries(agy!, now).map(metric => metric.pace?.level), ["normal", "conserve"]);
  assert.equal(otherAcp!.updatedAt, null);
  assert.equal(otherLegacy!.updatedAt, null);
  assert.deepEqual(compactServiceSummaries(antigravity!, now + 3_600_001).map(metric => metric.pace?.level), ["unknown", "unknown"]);
  assert.deepEqual(compactServiceSummaries(agy!, now + 3_600_001).map(metric => metric.pace?.level), ["unknown", "unknown"]);
});
