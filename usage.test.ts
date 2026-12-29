import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { cliproxyAccountsFromAuthFiles, createCliproxyMetadataCache, discoveredCliproxyGroups, normalizeAntigravityUsage, normalizeClaudeUsage, normalizeCliproxyCachedUsage, normalizeCliproxyCodexUsage, normalizeGrokUsage, normalizeKimiUsage, readCliproxyProviderAccountUsages, readCliproxyProviderUsage, readCliproxyUsage } from "./usage.js";
import { groupAccountPools } from "./pool.js";

test("CLI Proxy Claude profile identifies Ultra migration and combines supported weekly tiers", async () => {
  const originalFetch = globalThis.fetch;
  const profiles = [
    { organization_type: "claude_pro", rate_limit_tier: "default_claude_ai" },
    { organization_type: "claude_max", rate_limit_tier: "default_claude_max_5x" },
    { organization_type: "claude_max", rate_limit_tier: "default_claude_max_20x" },
    { organization_type: "claude_team", rate_limit_tier: "default_claude_max_5x", seat_tier: "team_tier_1" },
    { organization_type: "claude_team", rate_limit_tier: "default_claude_max_5x", seat_tier: "team_tier_2" },
    { organization_type: "claude_max" },
    { organization_type: "claude_ultra" },
  ];
  const accounts = profiles.map((_, index) => ({ provider: "claude", authIndex: String(index), label: `Account ${index}` }));
  globalThis.fetch = async (input, init) => {
    assert.equal(String(input), "http://cliproxy.test/v0/management/api-call");
    const call = JSON.parse(String(init?.body));
    assert.equal(call.method, "GET");
    assert.equal(call.header.Authorization, "Bearer $TOKEN$");
    const body = call.url.endsWith("/profile")
      ? { organization: profiles[Number(call.auth_index)], account: { email: "fictional@example.com", uuid: "private-profile-id" } }
      : { limits: [{ kind: "weekly_all", percent: Number(call.auth_index) * 10, resets_at: "2026-11-05T10:00:00Z" }] };
    return new Response(JSON.stringify({ status_code: 200, body: JSON.stringify(body) }));
  };
  try {
    const results = await readCliproxyProviderAccountUsages(accounts, {
      managementBaseUrl: "http://cliproxy.test/v0/management",
      authFiles: { files: accounts.map(account => ({ provider: "claude", auth_index: account.authIndex })) },
    });
    const quotas = results.map(entry => {
      assert.ok(entry.result.supported && entry.result.usage.status === "ok");
      return { key: entry.key, label: entry.label, weight: entry.weight, usage: {
        status: "ok" as const,
        planLabel: entry.result.usage.planLabel ?? null,
        windows: entry.result.usage.windows.map(window => ({ label: window.label, usedPercent: window.usedPercent, resetsAt: window.resetsAt ?? null })),
      } };
    });
    assert.deepEqual(groupAccountPools("cliproxy-claude", quotas).map(group => ({ label: group.label, accounts: group.accounts.length })), [
      { label: null, accounts: 7 },
    ]);
    assert.deepEqual(quotas.map(account => account.usage.planLabel), ["Pro", "Max 5x", "Ultra", "Team 5x · team_tier_1", "Team 5x · team_tier_2", "Account 5", "Ultra"]);
    assert.deepEqual(quotas.map(account => account.usage.windows[0].usedPercent), [0, 10, 20, 30, 40, 50, 60]);
    assert.doesNotMatch(JSON.stringify(results), /private-profile-id|fictional@example.com/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Claude profile failures preserve quota; cached quota retains a verified tier", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const scenario of ["profile-403", "profile-network", "cached", "no-quota"] as const) {
      globalThis.fetch = async (_input, init) => {
        const call = JSON.parse(String(init?.body));
        const profile = call.url.endsWith("/profile");
        if (profile && scenario === "profile-network") throw new Error("offline");
        const status = profile ? scenario === "profile-403" ? 403 : 200 : scenario === "cached" || scenario === "no-quota" ? 403 : 200;
        const body = profile ? { organization: { organization_type: "claude_max", rate_limit_tier: "default_claude_max_20x" } }
          : { limits: [{ kind: "weekly_all", percent: 42, resets_at: "2026-11-05T10:00:00Z" }] };
        return new Response(JSON.stringify({ status_code: status, body: JSON.stringify(body) }));
      };
      const result = await readCliproxyUsage({ provider: "claude", authIndex: "account-1", label: "Account 1" }, {
        managementBaseUrl: "http://cliproxy.test/v0/management",
        authFiles: { files: [{ provider: "claude", auth_index: "account-1", ...(scenario === "cached" ? {
          quota: { signals: { "Anthropic-Ratelimit-Unified-7d-Utilization": "0.42" } },
        } : {}) }] },
      });
      assert.ok(result.supported);
      if (scenario === "no-quota") {
        assert.equal(result.usage.status, "error");
      } else {
        assert.ok(result.usage.status === "ok");
        assert.equal(result.usage.planLabel, scenario === "cached" ? "Ultra (cached)" : "Account 1");
        assert.equal(result.usage.windows[0].usedPercent, 42);
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("disabled upstream credentials cannot contribute cached quota or trigger profile requests", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("Disabled credentials must not be queried"); };
  try {
    for (const disabled of [{ disabled: true }, { status: "disabled" }]) {
      const record = { provider: "claude", auth_index: "disabled-account", ...disabled,
        quota: { signals: { "Anthropic-Ratelimit-Unified-7d-Utilization": "0.01" } } };
      const authFiles = { files: [record] };
      assert.deepEqual(cliproxyAccountsFromAuthFiles(authFiles), []);
      const result = await readCliproxyUsage({ provider: "claude", authIndex: "disabled-account" }, {
        managementBaseUrl: "http://cliproxy.test/v0/management", authFiles,
      });
      assert.ok(result.supported && result.usage.status === "error");
      assert.match(result.usage.message, /credential is disabled/u);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Claude usage converts Cliproxy's official usage response into BB windows", () => {
  const result = normalizeClaudeUsage({ limits: [
    { kind: "session", percent: 8, resets_at: "2026-09-09T11:00:00+00:00" },
    { kind: "weekly_all", percent: 63, resets_at: "2026-09-12T10:00:00+00:00" },
    { kind: "weekly_scoped", percent: 95, resets_at: "2026-09-12T10:00:00+00:00" },
  ] }, { provider: "claude", authIndex: "account-1", label: "Claude work" });
  assert.ok(result.supported && result.usage.status === "ok");
  assert.deepEqual(result.usage.windows, [
    { label: "5-hour limit", usedPercent: 8, resetsAt: "2026-09-09T11:00:00.000Z" },
    { label: "Weekly limit", usedPercent: 63, resetsAt: "2026-09-12T10:00:00.000Z" },
    { label: "Weekly scoped limit", usedPercent: 95, resetsAt: "2026-09-12T10:00:00.000Z" },
  ]);
  for (const invalid of [{}, { limits: [{ kind: "session", percent: 101 }] }]) {
    const invalidResult = normalizeClaudeUsage(invalid, { provider: "claude", authIndex: "account-1" });
    assert.ok(invalidResult.supported && invalidResult.usage.status === "error");
  }
});

test("Grok usage exposes both the current period and product quota", () => {
  const result = normalizeGrokUsage({ config: {
    currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2026-09-12T06:53:49.038097+00:00" },
    creditUsagePercent: 7,
    productUsage: [{ product: "GrokBuild", usagePercent: 7 }],
  } }, { provider: "xai", authIndex: "account-1", label: "Grok" });
  assert.ok(result.supported && result.usage.status === "ok");
  assert.deepEqual(result.usage.windows, [
    { label: "Weekly limit", usedPercent: 7, resetsAt: "2026-09-12T06:53:49.038Z" },
    { label: "GrokBuild", usedPercent: 7, resetsAt: "2026-09-12T06:53:49.038Z" },
  ]);
});

test("Antigravity converts each authoritative quota bucket from remaining to used", () => {
  const result = normalizeAntigravityUsage({ groups: [
    { displayName: "Gemini Models", buckets: [
      { window: "weekly", remainingFraction: 0.79, resetTime: "2026-09-12T10:00:00Z" },
      { window: "5h", remainingFraction: 0.84, resetTime: "2026-09-09T11:00:00Z" },
    ] },
    { displayName: "Claude and GPT models", buckets: [
      { window: "weekly", remainingFraction: 1, resetTime: "2026-09-12T10:00:00Z" },
    ] },
  ] }, { provider: "antigravity", authIndex: "account-1", label: "Gemini · 账号 1" });
  assert.ok(result.supported && result.usage.status === "ok");
  assert.deepEqual(result.usage.windows, [
    { label: "Gemini Models: 5-hour limit", usedPercent: 16, resetsAt: "2026-09-09T11:00:00.000Z" },
    { label: "Gemini Models: Weekly limit", usedPercent: 21, resetsAt: "2026-09-12T10:00:00.000Z" },
    { label: "Claude and GPT models: Weekly limit", usedPercent: 0, resetsAt: "2026-09-12T10:00:00.000Z" },
  ]);
  for (const invalid of [{}, { groups: [{ buckets: [{ remainingFraction: 1.01 }] }] }]) {
    const invalidResult = normalizeAntigravityUsage(invalid, { provider: "antigravity", authIndex: "account-1" });
    assert.ok(invalidResult.supported && invalidResult.usage.status === "error");
  }
});

test("Antigravity disabled quota windows never appear as available capacity", () => {
  const result = normalizeAntigravityUsage({ groups: [
    { displayName: "Gemini Models", buckets: [
      { window: "5h", remainingFraction: 0.8, disabled: false },
    ] },
    { displayName: "Claude and GPT models", buckets: [
      { window: "weekly", remainingFraction: 0 },
      { window: "5h", remainingFraction: 1, disabled: true },
    ] },
  ] }, { provider: "antigravity", authIndex: "account-pro" });
  assert.ok(result.supported && result.usage.status === "ok");
  assert.deepEqual(result.usage.windows, [
    { label: "Gemini Models: 5-hour limit", usedPercent: 20, resetsAt: null },
    { label: "Claude and GPT models: Weekly limit", usedPercent: 100, resetsAt: null },
  ]);
});

test("Kimi converts its weekly and rolling-window token quotas into percentages", () => {
  const result = normalizeKimiUsage({
    subType: "kimi-code-pro",
    usage: { limit: "1,000", used: "250", remaining: "750", resetTime: "2026-09-12T10:00:00Z" },
    limits: [{
      window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
      detail: { limit: "200", used: "10", remaining: "190", resetTime: "2026-09-09T13:00:00Z" },
    }],
  }, { provider: "kimi", authIndex: "account-1", label: "Kimi" });
  assert.ok(result.supported && result.usage.status === "ok");
  assert.deepEqual(result.usage.windows, [
    { label: "Weekly limit", usedPercent: 25, resetsAt: "2026-09-12T10:00:00.000Z" },
    { label: "5-hour limit", usedPercent: 5, resetsAt: "2026-09-09T13:00:00.000Z" },
  ]);
  for (const invalid of [{}, { usage: { limit: "0", used: "0" } }, { usage: { limit: "100", used: "101" } }]) {
    const invalidResult = normalizeKimiUsage(invalid, { provider: "kimi", authIndex: "account-1" });
    assert.ok(invalidResult.supported && invalidResult.usage.status === "error");
  }
});

test("Cliproxy Codex exposes the main and additional model-family windows", () => {
  const result = normalizeCliproxyCodexUsage({
    plan_type: "pro",
    rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_at: 1788951600 } },
    additional_rate_limits: [{
      limit_name: "Codex Spark",
      rate_limit: { secondary_window: { used_percent: 35, limit_window_seconds: 604_800, reset_at: 1789207200 } },
    }],
  }, { provider: "codex", authIndex: "account-1", label: "Codex" });
  assert.ok(result.supported && result.usage.status === "ok");
  assert.deepEqual(result.usage.windows, [
    { label: "5-hour limit", usedPercent: 20, resetsAt: "2026-09-09T11:00:00.000Z" },
    { label: "Codex Spark: Weekly limit", usedPercent: 35, resetsAt: "2026-09-12T10:00:00.000Z" },
  ]);
  for (const invalid of [{}, { rate_limit: { primary_window: { used_percent: 101 } } }]) {
    const invalidResult = normalizeCliproxyCodexUsage(invalid, { provider: "codex", authIndex: "account-1" });
    assert.ok(invalidResult.supported && invalidResult.usage.status === "error");
  }
});

test("cached Claude rate-limit signals are a safe fallback and deduplicate model snapshots", () => {
  const result = normalizeCliproxyCachedUsage({ model_quotas: {
    latest: { observed_at: "2026-09-09T10:00:00Z", signals: {
      "Anthropic-Ratelimit-Unified-5h-Utilization": "0.05",
      "Anthropic-Ratelimit-Unified-5h-Reset": "1788951600",
      "Anthropic-Ratelimit-Unified-7d-Utilization": "0.62",
      "Anthropic-Ratelimit-Unified-7d-Reset": "1789207200",
    } },
    old: { observed_at: "2026-09-09T09:00:00Z", signals: {
      "Anthropic-Ratelimit-Unified-5h-Utilization": "0.99",
      "Anthropic-Ratelimit-Unified-5h-Reset": "1788948000",
    } },
  } }, { provider: "claude", authIndex: "account-1", label: "Claude work" });
  assert.ok(result.supported && result.usage.status === "ok");
  assert.deepEqual(result.usage.windows, [
    { label: "5-hour limit", usedPercent: 5, resetsAt: "2026-09-09T11:00:00.000Z" },
    { label: "Weekly limit", usedPercent: 62, resetsAt: "2026-09-12T10:00:00.000Z" },
  ]);
  const invalidResult = normalizeCliproxyCachedUsage({ quota: { signals: {} } }, { provider: "claude", authIndex: "account-1" });
  assert.ok(invalidResult.supported && invalidResult.usage.status === "error");
});

test("configured cached windows make new Cliproxy provider signals usable without a code change", () => {
  const result = normalizeCliproxyCachedUsage({ quota: { signals: {
    "X-Custom-Usage": "47.5",
    "X-Custom-Reset": "1788951600",
  } } }, {
    provider: "custom-provider",
    authIndex: "account-1",
    label: "Custom account",
    cachedWindows: [{
      label: "Monthly credits",
      usedPercentSignal: "x-custom-usage",
      resetsAtSignal: "x-custom-reset",
      scale: "percent",
    }],
  });
  assert.ok(result.supported && result.usage.status === "ok");
  assert.deepEqual(result.usage.windows, [
    { label: "Monthly credits", usedPercent: 47.5, resetsAt: "2026-09-09T11:00:00.000Z" },
  ]);
});

test("Cliproxy queries the selected credential, uses token substitution only inside management API, and falls back to cache", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    requests.push({ url, init });
    if (url.endsWith("/auth-files")) return new Response(JSON.stringify({ files: [{
      provider: "claude", auth_index: "account-1", model_quotas: { model: { signals: {
        "Anthropic-Ratelimit-Unified-5h-Utilization": "0.25",
        "Anthropic-Ratelimit-Unified-5h-Reset": "1788951600",
      } } },
    }] }), { status: 200 });
    return new Response(JSON.stringify({ status_code: 403, body: "{}" }), { status: 200 });
  };
  try {
    const result = await readCliproxyUsage({ provider: "claude", authIndex: "account-1", label: "Claude work" }, {
      managementBaseUrl: "http://cliproxy.test/v0/management",
      managementKey: "test-management-key",
    });
    assert.ok(result.supported && result.usage.status === "ok");
    assert.equal(result.usage.planLabel, "Claude work (cached)");
    assert.equal(requests.length, 3);
    assert.equal(new Headers(requests[0].init?.headers).get("authorization"), "Bearer test-management-key");
    const apiCall = JSON.parse(String(requests[1].init?.body));
    assert.deepEqual(apiCall.header, { Authorization: "Bearer $TOKEN$", "anthropic-beta": "oauth-2025-04-20" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Cliproxy discovery uses live auth-files instead of the local account whitelist", () => {
  const files = {
    files: [
      { provider: "claude", auth_index: "configured", email: "old@example.com", label: "old@example.com" },
      { provider: "claude", auth_index: "discovered", email: "new@example.com", account: "new@example.com" },
      { provider: "codex", auth_index: "codex-1", email: "codex@example.com" },
      { provider: "claude", email: "missing-index@example.com" },
      { provider: "devin", auth_index: "devin-1", email: "devin@example.com" },
      { provider: "claude", auth_index: "hidden", email: "hidden@example.com" },
    ],
  };
  const configured = [
    { id: "claude-old", provider: "claude", authIndex: "configured", label: "Claude · 账号 1" },
    { id: "claude-hidden", provider: "claude", authIndex: "hidden", enabled: false },
  ];
  const discovered = cliproxyAccountsFromAuthFiles(files, configured);
  assert.deepEqual(discovered, [
    { provider: "claude", authIndex: "configured", account: "old@example.com", label: "Claude · 账号 1" },
    { provider: "claude", authIndex: "discovered", account: "new@example.com", label: "new@example.com" },
    { provider: "codex", authIndex: "codex-1", account: "codex@example.com", label: "codex@example.com" },
    { provider: "devin", authIndex: "devin-1", account: "devin@example.com", label: "devin@example.com" },
  ]);
  const groups = discoveredCliproxyGroups(discovered, ["cliproxy-claude", "cliproxy-codex"], ["cliproxy-claude"]);
  assert.deepEqual([...groups.keys()], ["claude"]);
  assert.equal(groups.get("claude")?.length, 2);
});

test("Cliproxy provider aggregation keeps successful account limits when another account fails", async () => {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith("/auth-files")) return new Response(JSON.stringify({ files: [
      { provider: "claude", auth_index: "account-1" },
      { provider: "claude", auth_index: "account-2" },
    ] }), { status: 200 });
    const body = JSON.parse(String(init?.body));
    if (body.auth_index === "account-2") return new Response(JSON.stringify({ status_code: 503, body: "{}" }), { status: 200 });
    return new Response(JSON.stringify({ status_code: 200, body: JSON.stringify({ limits: [
      { kind: "weekly_all", percent: 42, resets_at: "2026-09-12T10:00:00Z" },
    ] }) }), { status: 200 });
  };
  try {
    const result = await readCliproxyProviderUsage([
      { provider: "claude", authIndex: "account-1", label: "账号 1" },
      { provider: "claude", authIndex: "account-2", label: "账号 2" },
    ], { managementBaseUrl: "http://cliproxy.test/v0/management" });
    assert.ok(result.supported && result.usage.status === "ok");
    assert.equal(result.usage.planLabel, "Claude · Cliproxy · 1/2 accounts");
    assert.deepEqual(result.usage.windows, [
      { accountLabel: "账号 1", label: "账号 1 · Weekly limit", usedPercent: 42, resetsAt: "2026-09-12T10:00:00.000Z" },
    ]);
    assert.equal(requests.filter(url => url.endsWith("/auth-files")).length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Antigravity reads measured daily quota with a versioned client identity instead of production placeholders", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<Record<string, any>> = [];
  globalThis.fetch = async (input, init) => {
    if (String(input).endsWith("/auth-files")) return new Response(JSON.stringify({ files: [{ provider: "antigravity", auth_index: "test" }] }));
    const call = JSON.parse(String(init?.body)); calls.push(call);
    const body = call.url.endsWith(":loadCodeAssist") ? { cloudaicompanionProject: "test-project", paidTier: { name: "Google AI Ultra" } }
      : { groups: [
        { displayName: "Gemini Models", buckets: [
          { window: "weekly", remainingFraction: call.url.includes("daily-") && call.header["User-Agent"].startsWith("antigravity/hub/") ? 0.067 : 1, resetTime: "2026-10-24T01:00:00Z" },
          { window: "5h", remainingFraction: 0.68, resetTime: "2026-10-22T06:00:00Z" },
        ] },
        { displayName: "Claude and GPT models", buckets: [{ window: "weekly", remainingFraction: 0.9, resetTime: "2026-10-28T08:00:00Z" }] },
      ] };
    return new Response(JSON.stringify({ status_code: 200, body: JSON.stringify(body) }));
  };
  try {
    const result = await readCliproxyUsage({ provider: "antigravity", authIndex: "test" }, { managementBaseUrl: "http://proxy.test/v0/management" });
    assert.ok(result.supported && result.usage.status === "ok");
    assert.equal(result.usage.windows.find(w => w.label === "Gemini Models: Weekly limit")!.usedPercent, 93.3);
    assert.equal(result.usage.planLabel, "Google AI Ultra");
    assert.equal(calls.length, 2);
    assert.ok(calls.every(call => call.header.Authorization === "Bearer $TOKEN$"));
    assert.equal(calls[1]!.url, "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary");
    assert.deepEqual(JSON.parse(calls[1]!.data), { project: "test-project" });
  } finally { globalThis.fetch = originalFetch; }
});

test("Antigravity falls back to production when daily omits a quota family", async () => {
  const originalFetch = globalThis.fetch;
  const apiCalls: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/auth-files")) return new Response(JSON.stringify({ files: [{ provider: "antigravity", auth_index: "account-1" }] }), { status: 200 });
    const call = JSON.parse(String(init?.body));
    apiCalls.push(call);
    if (call.url.endsWith(":loadCodeAssist")) {
      return new Response(JSON.stringify({ status_code: 200, body: JSON.stringify({ cloudaicompanionProject: "project-1" }) }), { status: 200 });
    }
    // Daily can succeed while silently omitting the entire Gemini family.
    const partnerGroup = { displayName: "Claude and GPT models", buckets: [
      { window: "weekly", remainingFraction: 0.7, resetTime: "2026-09-13T10:00:00Z" },
      { window: "5h", remainingFraction: 0.9, resetTime: "2026-09-09T12:00:00Z" },
    ] };
    const groups = call.url === "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary"
      ? [{ displayName: "Gemini Models", buckets: [
        { window: "weekly", remainingFraction: 0.5, resetTime: "2026-09-12T10:00:00Z" },
        { window: "5h", remainingFraction: 0.8, resetTime: "2026-09-09T11:00:00Z" },
      ] }, partnerGroup]
      : [partnerGroup];
    return new Response(JSON.stringify({ status_code: 200, body: JSON.stringify({ groups }) }), { status: 200 });
  };
  try {
    const result = await readCliproxyUsage({ provider: "antigravity", authIndex: "account-1", label: "Gemini · 账号 1" }, {
      managementBaseUrl: "http://cliproxy.test/v0/management",
    });
    assert.ok(result.supported && result.usage.status === "ok");
    assert.deepEqual(result.usage.windows, [
      { label: "Claude and GPT models: 5-hour limit", usedPercent: 10, resetsAt: "2026-09-09T12:00:00.000Z" },
      { label: "Claude and GPT models: Weekly limit", usedPercent: 30, resetsAt: "2026-09-13T10:00:00.000Z" },
      { label: "Gemini Models: 5-hour limit", usedPercent: 20, resetsAt: "2026-09-09T11:00:00.000Z" },
      { label: "Gemini Models: Weekly limit", usedPercent: 50, resetsAt: "2026-09-12T10:00:00.000Z" },
    ]);
    assert.equal(apiCalls.length, 3);
    assert.match(String(apiCalls[0].url), /daily-cloudcode-pa\.googleapis\.com\/v1internal:loadCodeAssist$/);
    assert.equal(apiCalls[1].url, "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary");
    assert.equal(apiCalls[2].url, "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary");
    assert.deepEqual(JSON.parse(String(apiCalls[1].data)), { project: "project-1" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Antigravity keeps known daily quota on fallback failure and respects authentication failures", async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const scenario of ["zero", "partial", "fallback-error", "fallback-network", "denied", "rate-limited"]) {
      let summaryCalls = 0;
      globalThis.fetch = async (input, init) => {
        if (String(input).endsWith("/auth-files")) return new Response(JSON.stringify({ files: [{ provider: "antigravity", auth_index: "test" }] }));
        const call = JSON.parse(String(init?.body));
        if (call.url.endsWith(":loadCodeAssist")) return new Response(JSON.stringify({ status_code: 200, body: { cloudaicompanionProject: "test-project" } }));
        summaryCalls++;
        const daily = call.url.includes("daily-");
        if (!daily && scenario === "fallback-network") throw new Error("Network unavailable");
        const status = daily && scenario === "denied" ? 403 : daily && scenario === "rate-limited" ? 429 : !daily && scenario === "fallback-error" ? 500 : 200;
        const body = { groups: [
          { displayName: "Gemini Models", buckets: [{ window: "weekly", remainingFraction: scenario === "zero" || !daily ? 1 : 0.067 }] },
          ...(!daily || scenario === "zero" ? [{ displayName: "Claude and GPT models", buckets: [{ window: "weekly", remainingFraction: 0.8 }] }] : []),
        ] };
        return new Response(JSON.stringify({ status_code: status, body }));
      };
      const result = await readCliproxyUsage({ provider: "antigravity", authIndex: "test" }, { managementBaseUrl: "http://proxy.test/v0/management" });
      if (scenario === "denied" || scenario === "rate-limited") {
        assert.ok(result.supported && result.usage.status === "error", scenario);
        assert.equal(summaryCalls, 1, scenario);
      } else {
        assert.ok(result.supported && result.usage.status === "ok", scenario);
        assert.equal(result.usage.windows.find(w => w.label === "Gemini Models: Weekly limit")!.usedPercent, scenario === "zero" ? 0 : 93.3, scenario);
        assert.equal(summaryCalls, scenario === "zero" ? 1 : 2, scenario);
        assert.equal(result.usage.windows.length, scenario === "partial" || scenario === "zero" ? 2 : 1, scenario);
      }
    }
  } finally { globalThis.fetch = originalFetch; }
});

test("Kimi reads the official coding-plan usage endpoint through Cliproxy", async () => {
  const originalFetch = globalThis.fetch;
  const apiCalls: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/auth-files")) return new Response(JSON.stringify({ files: [{ provider: "kimi", auth_index: "account-1" }] }), { status: 200 });
    const call = JSON.parse(String(init?.body));
    apiCalls.push(call);
    return new Response(JSON.stringify({ status_code: 200, body: JSON.stringify({
      usage: { limit: "100", used: "20", remaining: "80", resetTime: "2026-09-12T10:00:00Z" },
      limits: [],
    }) }), { status: 200 });
  };
  try {
    const result = await readCliproxyUsage({ provider: "kimi", authIndex: "account-1", label: "Kimi" }, {
      managementBaseUrl: "http://cliproxy.test/v0/management",
    });
    assert.ok(result.supported && result.usage.status === "ok");
    assert.deepEqual(result.usage.windows, [{ label: "Weekly limit", usedPercent: 20, resetsAt: "2026-09-12T10:00:00.000Z" }]);
    assert.equal(apiCalls.length, 1);
    assert.match(String(apiCalls[0].url), /^https:\/\/api\.kimi\.com\/coding\/v1\/usages$/);
    assert.deepEqual(apiCalls[0].header, { Authorization: "Bearer $TOKEN$" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Codex reads the authenticated web usage endpoint through Cliproxy", async () => {
  const originalFetch = globalThis.fetch;
  const apiCalls: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/auth-files")) return new Response(JSON.stringify({ files: [{ provider: "codex", auth_index: "account-1" }] }), { status: 200 });
    const call = JSON.parse(String(init?.body));
    apiCalls.push(call);
    return new Response(JSON.stringify({ status_code: 200, body: JSON.stringify({
      plan_type: "pro",
      rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_at: 1788951600 } },
    }) }), { status: 200 });
  };
  try {
    const result = await readCliproxyUsage({ provider: "codex", authIndex: "account-1", label: "Codex" }, {
      managementBaseUrl: "http://cliproxy.test/v0/management",
    });
    assert.ok(result.supported && result.usage.status === "ok");
    assert.deepEqual(result.usage.windows, [{ label: "5-hour limit", usedPercent: 20, resetsAt: "2026-09-09T11:00:00.000Z" }]);
    assert.equal(apiCalls.length, 1);
    assert.match(String(apiCalls[0].url), /^https:\/\/chatgpt\.com\/backend-api\/wham\/usage$/);
    assert.deepEqual(apiCalls[0].header, {
      Authorization: "Bearer $TOKEN$",
      "Content-Type": "application/json",
      "User-Agent": "codex_cli_rs/0.76.0",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Cliproxy queries time out rather than leaving BB's usage refresh pending", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  });
  try {
    const result = await readCliproxyUsage({ provider: "claude", authIndex: "account-1" }, {
      managementBaseUrl: "http://cliproxy.test/v0/management",
      timeoutMs: 10,
    });
    assert.ok(result.supported && result.usage.status === "error");
    assert.match(result.usage.message, /timed out/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Antigravity custom quota labels remove only a whitespace-delimited remaining suffix", () => {
  for (const [displayName, expected] of [
    ["Daily credits remaining", "Daily credits"],
    ["Daily credits \t\n REMAINING", "Daily credits"],
    ["remaining", "remaining"],
    ["creditsremaining", "creditsremaining"],
    ["credits remaining ", "credits remaining "],
    ["credits ", "credits "],
  ]) {
    const result = normalizeAntigravityUsage({ groups: [{ displayName: "Custom", buckets: [{ displayName, remainingFraction: 0.5 }] }] }, { provider: "antigravity" });
    assert.ok(result.supported && result.usage.status === "ok");
    assert.equal(result.usage.windows[0].label, `Custom: ${expected}`);
  }
});

test("Antigravity handles long upstream quota names without blocking the host", () => {
  // Isolate the CPU-bound regression so a bad suffix matcher cannot hang the suite.
  execFileSync(process.execPath, ["--import=tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { normalizeAntigravityUsage } from "./usage.ts";
    const displayName = "credits" + " ".repeat(300_000) + "unknown";
    const result = normalizeAntigravityUsage({ groups: [{ displayName: "Custom", buckets: [{ displayName, remainingFraction: 0.5 }] }] }, { provider: "antigravity" });
    assert.ok(result.supported && result.usage.status === "ok");
    assert.equal(result.usage.windows[0].label, "Custom: " + displayName);
  `], { cwd: new URL(".", import.meta.url), timeout: 5_000, stdio: "pipe" });
});

test("metadata cache reuses Claude profile plans and Antigravity projects, refreshing on stale project errors", async () => {
  const originalFetch = globalThis.fetch;
  let now = 1_000_000;
  const cache = createCliproxyMetadataCache(60_000, () => now);
  const calls: string[] = [];
  let antigravityProject = "proj-v1";
  let rejectOldProject = false;
  globalThis.fetch = async (_input, init) => {
    const call = JSON.parse(String(init?.body));
    const url = String(call.url);
    calls.push(url);
    if (url.endsWith("/profile")) {
      return new Response(JSON.stringify({ status_code: 200, body: JSON.stringify({ organization: { organization_type: "claude_ultra" } }) }));
    }
    if (url.endsWith("/usage")) {
      return new Response(JSON.stringify({ status_code: 200, body: JSON.stringify({ limits: [{ kind: "weekly_all", percent: 20, resets_at: "2026-11-05T10:00:00Z" }] }) }));
    }
    if (url.endsWith(":loadCodeAssist")) {
      return new Response(JSON.stringify({ status_code: 200, body: JSON.stringify({ cloudaicompanionProject: antigravityProject, paidTier: { name: "Google AI Ultra" } }) }));
    }
    const payload = JSON.parse(String(call.data));
    if (rejectOldProject && payload.project === "proj-v1") {
      return new Response(JSON.stringify({ status_code: 404, body: "{}" }));
    }
    return new Response(JSON.stringify({ status_code: 200, body: JSON.stringify({ groups: [
      { displayName: "Gemini Models", buckets: [{ window: "weekly", remainingFraction: 0.7 }] },
      { displayName: "Claude and GPT models", buckets: [{ window: "weekly", remainingFraction: 0.8 }] },
    ] }) }));
  };
  try {
    const claudeOpts = {
      managementBaseUrl: "http://cliproxy.test/v0/management",
      authFiles: { files: [{ provider: "claude", auth_index: "c1" }] },
      metadataCache: cache,
    };
    const c1 = await readCliproxyUsage({ provider: "claude", authIndex: "c1", label: "C1" }, claudeOpts);
    const c2 = await readCliproxyUsage({ provider: "claude", authIndex: "c1", label: "C1" }, claudeOpts);
    assert.ok(c1.supported && c1.usage.status === "ok" && c1.usage.planLabel === "Ultra");
    assert.ok(c2.supported && c2.usage.status === "ok" && c2.usage.planLabel === "Ultra");
    assert.equal(calls.filter(url => url.endsWith("/profile")).length, 1);

    now += 60_000;
    await readCliproxyUsage({ provider: "claude", authIndex: "c1", label: "C1" }, claudeOpts);
    assert.equal(calls.filter(url => url.endsWith("/profile")).length, 2);

    calls.length = 0;
    const agyOpts = {
      managementBaseUrl: "http://cliproxy.test/v0/management",
      authFiles: { files: [{ provider: "antigravity", auth_index: "a1" }] },
      metadataCache: cache,
    };
    const a1 = await readCliproxyUsage({ provider: "antigravity", authIndex: "a1", label: "A1" }, agyOpts);
    const a2 = await readCliproxyUsage({ provider: "antigravity", authIndex: "a1", label: "A1" }, agyOpts);
    assert.ok(a1.supported && a1.usage.status === "ok" && a1.usage.planLabel === "Google AI Ultra");
    assert.ok(a2.supported && a2.usage.status === "ok" && a2.usage.planLabel === "Google AI Ultra");
    assert.equal(calls.filter(url => url.endsWith(":loadCodeAssist")).length, 1);

    rejectOldProject = true;
    antigravityProject = "proj-v2";
    const a3 = await readCliproxyUsage({ provider: "antigravity", authIndex: "a1", label: "A1" }, agyOpts);
    assert.ok(a3.supported && a3.usage.status === "ok");
    assert.equal(calls.filter(url => url.endsWith(":loadCodeAssist")).length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Claude preserves the actual scoped model and precise utilization without treating null as unused", () => {
  const result = normalizeClaudeUsage({ limits: [
    { kind: "weekly_all", percent: 81, percent_precise: 80.3 },
    { kind: "weekly_scoped", scope: { model: { display_name: "Opus" } }, percent: 98 },
    { kind: "weekly_scoped", scope: { model: { display_name: "Fable" } }, percent: 34, percent_precise: 33.1 },
    { kind: "weekly_scoped", scope: { model: { display_name: "Sonnet" } }, percent: null },
  ] }, { provider: "claude", label: "Demo" });
  assert.ok(result.supported && result.usage.status === "ok");
  assert.deepEqual(result.usage.windows.map(window => [window.label, window.usedPercent]), [
    ["Weekly limit", 80.3], ["Weekly Opus limit", 98], ["Weekly Fable limit", 33.1],
  ]);
});

test("overlapping Claude and Grok reads share three request slots through body consumption", async t => {
  let active = 0, peak = 0, calls = 0;
  t.mock.method(globalThis, "fetch", async (_input: string, init: RequestInit) => {
    calls++;
    peak = Math.max(peak, ++active);
    const { url, auth_index } = JSON.parse(String(init.body));
    const body = auth_index === "grok"
      ? { config: { currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", end: "2026-09-12T06:53:49Z" }, creditUsagePercent: 7 } }
      : url.endsWith("/profile") ? { organization: { organization_type: "claude_pro" } }
      : { limits: [{ kind: "weekly_all", percent: 12, resets_at: "2026-11-05T10:00:00Z" }] };
    return new Response(new ReadableStream({
      start(controller) {
        setImmediate(() => {
          active--;
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ status_code: 200, body })));
          controller.close();
        });
      },
    }));
  });
  const claude = Array.from({ length: 6 }, (_, i) => ({ provider: "claude", authIndex: String(i) }));
  const grok = [{ provider: "xai", authIndex: "grok" }];
  const results = await Promise.all([claude, grok].map(accounts => readCliproxyProviderAccountUsages(accounts, {
    managementBaseUrl: "http://cliproxy.test/v0/management",
    authFiles: { files: accounts.map(a => ({ provider: a.provider, auth_index: a.authIndex })) },
  })));
  assert.equal(peak, 3);
  assert.equal(calls, 13);
  for (const { result } of results.flat()) assert.ok(result.supported && result.usage.status === "ok");
});
