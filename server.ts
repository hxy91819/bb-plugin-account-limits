import { z } from "zod";
import { createNativeProviderPanelReader } from "./native-provider-panel.js";
import { createQuotaReader } from "./sources.js";
import { createInFlightCoalescer } from "./concurrency.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  accountLimitsHostContract,
  accountLimitsPanelRpcContract,
  accountLimitsPanelSnapshotSchema,
  cliproxyUsageSnapshotSchema,
  type AccountLimitsPanelReadInput,
  type AccountLimitsPanelSnapshot,
  type ProviderSnapshot,
} from "./contract.js";
import { createCliproxyUsageSource } from "./usage-source.js";
import { usageFetchMethod, usageListMethod, usageSourceRpcContract } from "./usage-source-contract.js";
import { createAccountPoolPanelReader } from "./account-pool-panel.js";
import { verifiedAccountPlan } from "./pool.js";

export const CLIPROXY_USAGE_CACHE_MAX_AGE_MS = 30 * 60 * 1000;
export const CLIPROXY_USAGE_REFRESH_SCHEDULE_NAME = "refresh-cliproxy-usage";
export const CLIPROXY_USAGE_REFRESH_CRON = "*/30 * * * *";

type PanelProvider = AccountLimitsPanelSnapshot["machines"][number]["providers"][number];
type CachedProvider = Omit<PanelProvider, "updatedAt"> & { updatedAtMs: number };

interface PanelCacheRecord {
  fullSnapshotUpdatedAtMs: number | null;
  providers: CachedProvider[];
}

interface PanelCache {
  read(hostId: string): PanelCacheRecord | null;
  replaceAll(hostId: string, providers: ProviderSnapshot["providers"], updatedAtMs: number): void;
  update(hostId: string, providers: ProviderSnapshot["providers"], updatedAtMs: number): void;
}

interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  transaction(action: () => void): () => void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function asTimestamp(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function cachedProviders(providers: ProviderSnapshot["providers"], updatedAtMs: number): CachedProvider[] {
  return providers.map(provider => ({ ...provider, updatedAtMs }));
}

/** Preserve history and verified plan labels per host/provider/account, never substituting old quota. */
function retainQuotaHistory(providers: ProviderSnapshot["providers"], previous: CachedProvider[]): ProviderSnapshot["providers"] {
  if (previous.length === 0) return providers;
  const previousById = new Map(previous.map(candidate => [candidate.id, candidate]));
  return providers.map(provider => {
    const oldProvider = previousById.get(provider.id);
    if (!oldProvider) return provider;
    const oldAccountsByKey = new Map(oldProvider.accounts.map(candidate => [candidate.key, candidate]));
    return { ...provider, accounts: provider.accounts.map(account => {
      const old = oldAccountsByKey.get(account.key);
      if (account.usage.status === "ok") {
        if (verifiedAccountPlan(account) !== null || !old) return account;
        const oldPlan = verifiedAccountPlan(old);
        if (!oldPlan) return account;
        const cached = / \(cached\)$/iu.test(account.usage.planLabel ?? "");
        return { ...account, usage: { ...account.usage, planLabel: cached ? `${oldPlan} (cached)` : oldPlan } };
      }
      const lastKnown = old?.usage.status === "ok" && old.usage.windows.length
        ? { usage: old.usage, updatedAt: old.updatedAt ?? new Date(oldProvider.updatedAtMs).toISOString() }
        : old?.lastKnown;
      return { ...account, ...(lastKnown ? { lastKnown } : {}) };
    }) };
  });
}

export function createInMemoryPanelCache(): PanelCache {
  const records = new Map<string, PanelCacheRecord>();
  return {
    read(hostId) {
      const record = records.get(hostId);
      if (!record) return null;
      return { fullSnapshotUpdatedAtMs: record.fullSnapshotUpdatedAtMs, providers: record.providers.map(provider => ({ ...provider })) };
    },
    replaceAll(hostId, providers, updatedAtMs) {
      records.set(hostId, { fullSnapshotUpdatedAtMs: updatedAtMs, providers: cachedProviders(retainQuotaHistory(providers, records.get(hostId)?.providers ?? []), updatedAtMs) });
    },
    update(hostId, providers, updatedAtMs) {
      const record = records.get(hostId) ?? { fullSnapshotUpdatedAtMs: null, providers: [] };
      const byId = new Map(record.providers.map(provider => [provider.id, provider]));
      for (const provider of cachedProviders(retainQuotaHistory(providers, record.providers), updatedAtMs)) byId.set(provider.id, provider);
      records.set(hostId, { ...record, providers: [...byId.values()] });
    },
  };
}

function cloneCacheRecord(record: PanelCacheRecord): PanelCacheRecord {
  return {
    fullSnapshotUpdatedAtMs: record.fullSnapshotUpdatedAtMs,
    providers: record.providers.map(provider => ({ ...provider })),
  };
}

export function createSqlitePanelCache(database: SqliteDatabase): PanelCache {
  const readMeta = database.prepare("SELECT full_snapshot_updated_at_ms FROM cliproxy_usage_cache_hosts WHERE host_id = ?");
  const readProviders = database.prepare("SELECT provider_json, updated_at_ms FROM cliproxy_usage_cache_providers WHERE host_id = ? ORDER BY rowid");
  const deleteProviders = database.prepare("DELETE FROM cliproxy_usage_cache_providers WHERE host_id = ?");
  const writeProvider = database.prepare("INSERT INTO cliproxy_usage_cache_providers (host_id, provider_id, provider_json, updated_at_ms) VALUES (?, ?, ?, ?) ON CONFLICT(host_id, provider_id) DO UPDATE SET provider_json = excluded.provider_json, updated_at_ms = excluded.updated_at_ms");
  const writeMeta = database.prepare("INSERT INTO cliproxy_usage_cache_hosts (host_id, full_snapshot_updated_at_ms) VALUES (?, ?) ON CONFLICT(host_id) DO UPDATE SET full_snapshot_updated_at_ms = excluded.full_snapshot_updated_at_ms");
  const memory = new Map<string, PanelCacheRecord | null>();

  function loadRecord(hostId: string): PanelCacheRecord | null {
    if (memory.has(hostId)) return memory.get(hostId) ?? null;
    const meta = asRecord(readMeta.get(hostId));
    // 旧格式缓存行解析失败时丢弃；一行都不剩视同无缓存，由调用方重新读取。
    const rows = readProviders.all(hostId);
    const providers = rows.flatMap(row => {
      const record = asRecord(row);
      const updatedAtMs = asTimestamp(record?.updated_at_ms);
      if (updatedAtMs === null || typeof record?.provider_json !== "string") return [];
      try {
        const parsed = cliproxyUsageSnapshotSchema.safeParse({ providers: [JSON.parse(record.provider_json)] });
        return parsed.success ? cachedProviders(parsed.data.providers, updatedAtMs) : [];
      } catch { return []; }
    });
    let loaded: PanelCacheRecord | null;
    if (rows.length > 0 && providers.length === 0) loaded = null;
    else if (!meta && providers.length === 0) loaded = null;
    else loaded = { fullSnapshotUpdatedAtMs: asTimestamp(meta?.full_snapshot_updated_at_ms), providers };
    memory.set(hostId, loaded);
    return loaded;
  }

  return {
    read(hostId) {
      const record = loadRecord(hostId);
      return record ? cloneCacheRecord(record) : null;
    },
    replaceAll(hostId, providers, updatedAtMs) {
      let nextRecord: PanelCacheRecord | null = null;
      database.transaction(() => {
        const retained = retainQuotaHistory(providers, loadRecord(hostId)?.providers ?? []);
        deleteProviders.run(hostId);
        for (const provider of retained) writeProvider.run(hostId, provider.id, JSON.stringify(provider), updatedAtMs);
        writeMeta.run(hostId, updatedAtMs);
        nextRecord = { fullSnapshotUpdatedAtMs: updatedAtMs, providers: cachedProviders(retained, updatedAtMs) };
      })();
      if (nextRecord) memory.set(hostId, nextRecord);
    },
    update(hostId, providers, updatedAtMs) {
      let nextRecord: PanelCacheRecord | null = null;
      database.transaction(() => {
        const existing = loadRecord(hostId) ?? { fullSnapshotUpdatedAtMs: null, providers: [] };
        const retained = retainQuotaHistory(providers, existing.providers);
        for (const provider of retained) writeProvider.run(hostId, provider.id, JSON.stringify(provider), updatedAtMs);
        const byId = new Map(existing.providers.map(provider => [provider.id, provider]));
        for (const provider of cachedProviders(retained, updatedAtMs)) byId.set(provider.id, provider);
        nextRecord = existing.fullSnapshotUpdatedAtMs === null && byId.size === 0
          ? null
          : { ...existing, providers: [...byId.values()] };
      })();
      memory.set(hostId, nextRecord);
    },
  };
}

interface PanelHost {
  id: string;
  name: string;
  status: string;
}

interface PanelSnapshotReaderDependencies {
  cache: PanelCache;
  listHosts(): Promise<readonly PanelHost[]>;
  readHost(hostId: string, providerIds?: readonly string[]): Promise<ProviderSnapshot>;
  now(): number;
  isConfigured?(hostId: string): Promise<boolean>;
}

function panelProviders(record: PanelCacheRecord): PanelProvider[] {
  return record.providers.map(({ updatedAtMs, ...provider }) => ({ ...provider, updatedAt: new Date(updatedAtMs).toISOString() }));
}

function cachedMachine(host: PanelHost, record: PanelCacheRecord, error: string | null = null) {
  return { id: host.id, displayName: host.name, status: "connected" as const, providers: panelProviders(record), error };
}

export function createPanelSnapshotReader(deps: PanelSnapshotReaderDependencies) {
  const inFlightReads = createInFlightCoalescer<PanelCacheRecord>();
  return async (input: AccountLimitsPanelReadInput): Promise<AccountLimitsPanelSnapshot> => {
    const now = deps.now();
    const machines = await Promise.all((await deps.listHosts()).map(async host => {
      const record = deps.cache.read(host.id);
      if (host.status === "disconnected") {
        if (!record?.providers.length) return null;
        return { id: host.id, displayName: host.name, status: "disconnected" as const, providers: [], error: null };
      }
      try {
        if (deps.isConfigured && !await deps.isConfigured(host.id)) {
          if (record?.providers.length) deps.cache.replaceAll(host.id, [], now);
          return null;
        }
      } catch {
        // A host without this plugin or prior data is not an enrolled source.
        if (!record?.providers.length) return null;
        return cachedMachine(host, record, "此机器暂时不可用，正在显示缓存。");
      }
      const requestedProviderIds = input.force && input.providerIds ? input.providerIds : undefined;
      const shouldReadAll = !requestedProviderIds && (input.force === true
        || !record
        || record.providers.length === 0
        || record.fullSnapshotUpdatedAtMs === null
        || now - record.fullSnapshotUpdatedAtMs >= CLIPROXY_USAGE_CACHE_MAX_AGE_MS);
      if (!shouldReadAll && !requestedProviderIds && record) return cachedMachine(host, record);
      const scopeKey = JSON.stringify([host.id, requestedProviderIds ? [...requestedProviderIds].sort() : null]);
      try {
        const updated = await inFlightReads.run(scopeKey, async () => {
          const snapshot = await deps.readHost(host.id, requestedProviderIds);
          const updatedAtMs = deps.now();
          if (shouldReadAll) deps.cache.replaceAll(host.id, snapshot.providers, updatedAtMs);
          else deps.cache.update(host.id, snapshot.providers, updatedAtMs);
          return deps.cache.read(host.id)!;
        });
        return cachedMachine(host, updated);
      } catch (error) {
        const message = error instanceof Error ? error.message : "读取此机器的 Cliproxy 额度失败。";
        return record
          ? cachedMachine(host, record, `刷新失败，正在显示缓存：${message}`)
          : { id: host.id, displayName: host.name, status: "error" as const, providers: [], error: message };
      }
    }));
    return accountLimitsPanelSnapshotSchema.parse({ machines: machines.filter(machine => machine !== null) });
  };
}

export function registerCliproxyUsageRefreshSchedule(
  background: Pick<BbPluginApi["background"], "schedule">,
  refresh: (input: AccountLimitsPanelReadInput) => unknown,
) {
  background.schedule(CLIPROXY_USAGE_REFRESH_SCHEDULE_NAME, CLIPROXY_USAGE_REFRESH_CRON, async () => {
    await refresh({ force: true });
  });
}

export default function accountLimitsPlugin(bb: BbPluginApi) {
  bb.settings.define({
    hideFreeAccounts: { type: "boolean", label: "隐藏 Free 账号", default: false },
    reminders: { type: "boolean", label: "资源池提醒（已用 80% / 95%）", default: false },
  });
  const host = bb.hosts.experimental_client({ contract: accountLimitsHostContract });
  const rawDatabase = bb.storage.database();
  bb.storage.migrate(rawDatabase, [
    "CREATE TABLE IF NOT EXISTS cliproxy_usage_cache_hosts (host_id TEXT PRIMARY KEY, full_snapshot_updated_at_ms INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS cliproxy_usage_cache_providers (host_id TEXT NOT NULL, provider_id TEXT NOT NULL, provider_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, PRIMARY KEY (host_id, provider_id))",
  ]);
  const database = rawDatabase as unknown as SqliteDatabase;
  const panelCache = createSqlitePanelCache(database);
  const inFlightHosts = createInFlightCoalescer<Awaited<ReturnType<BbPluginApi["sdk"]["hosts"]["list"]>>>();
  const listHosts = () => inFlightHosts.run("hosts", () => bb.sdk.hosts.list());
  const inFlightPlugins = createInFlightCoalescer<Awaited<ReturnType<BbPluginApi["sdk"]["plugins"]["list"]>>>();
  const listPlugins = () => inFlightPlugins.run("plugins", () => bb.sdk.plugins.list());
  const readHostUsage = (hostId: string, providerIds?: readonly string[]) =>
    host.call("readCliproxyUsage", providerIds ? { providerIds: [...providerIds] } : {}, { hostId });
  const readPanelSnapshot = createPanelSnapshotReader({
    cache: panelCache,
    listHosts,
    readHost: readHostUsage,
    isConfigured: async hostId => (await host.call("cliproxyStatus", {}, { hostId })).configured,
    now: () => Date.now(),
  });
  const readAccountPool = createAccountPoolPanelReader({
    listAccountStates: () => bb.sdk.plugins.callRpc({
      pluginId: "account-pool", method: "account.list", input: null,
      outputSchema: z.array(z.object({ id: z.string(), error: z.string().nullable() })),
      signal: AbortSignal.timeout(3_000),
    }),
    listResources: () => bb.sdk.plugins.callRpc({
      pluginId: "account-pool", method: usageListMethod, input: {},
      outputSchema: usageSourceRpcContract[usageListMethod].output,
      signal: AbortSignal.timeout(45_000),
    }),
    getResource: (resourceId, refresh) => bb.sdk.plugins.callRpc({
      pluginId: "account-pool", method: usageFetchMethod, input: { resourceId, refresh },
      outputSchema: usageSourceRpcContract[usageFetchMethod].output,
      signal: AbortSignal.timeout(45_000),
    }),
  });
  const readNativeProviders = createNativeProviderPanelReader({
    listHosts,
    listProviders: hostId => bb.sdk.providers.list({ hostId, capability: "usage", signal: AbortSignal.timeout(45_000) }),
    readUsage: input => bb.sdk.system.usageLimits({ ...input, signal: AbortSignal.timeout(45_000) }),
  });
  const readAccountLimits = createQuotaReader([
    { id: "bb-providers", displayName: "BB 已有账户", read: readNativeProviders },
    { id: "cliproxy", displayName: "CLI Proxy", read: readPanelSnapshot },
    { id: "account-pool", displayName: "BB Account Pooler",
      available: async () => (await listPlugins()).plugins.some(plugin => plugin.id === "account-pool" && plugin.enabled),
      read: readAccountPool },
  ]);
  bb.rpc.register(accountLimitsPanelRpcContract, {
    readCliproxyUsage: readPanelSnapshot,
    readAccountLimits,
  });
  bb.rpc.register(
    usageSourceRpcContract,
    createCliproxyUsageSource({
      readCache: hostId => panelCache.read(hostId),
      updateCache: (hostId, providers, updatedAtMs) => panelCache.update(hostId, providers, updatedAtMs),
      listHosts,
      readHost: (hostId, providerIds) => readHostUsage(hostId, providerIds),
      now: () => Date.now(),
    }),
    {
      experimental_discoverable: true,
      experimental_description: "Cliproxy provider pools and per-account quota windows read through the local account-limits cache.",
    },
  );
  registerCliproxyUsageRefreshSchedule(bb.background, readPanelSnapshot);
  bb.cli.register({
    name: "account-limits",
    summary: "Read configured quota sources",
    commands: [{ name: "show", summary: "Read account limits", usage: "bb account-limits [--host <id>] [--pool-codex-profiles]" }],
    async run(argv) {
      if (argv.includes("--help")) return { exitCode: 0, stdout: "Usage: bb account-limits [--host <id>] [--pool-codex-profiles]\n" };
      const poolCodexProfiles = argv.includes("--pool-codex-profiles");
      const args = argv.filter(value => value !== "--pool-codex-profiles");
      if (args.length !== 0 && !(args.length === 2 && args[0] === "--host")) {
        return { exitCode: 2, stderr: "Usage: bb account-limits [--host <id>] [--pool-codex-profiles]\n" };
      }
      const snapshot = await readAccountLimits({ poolCodexProfiles });
      const cliproxy = { machines: snapshot.machines.filter(machine => machine.source === "cliproxy" && (args.length === 0 || machine.id === args[1])) };
      const accountPool = { machines: snapshot.machines.filter(machine => machine.source === "account-pool") };
      return { exitCode: 0, stdout: JSON.stringify({ cliproxy, accountPool, bbProviders: { machines: snapshot.machines.filter(machine => machine.source === "bb-providers" && (args.length === 0 || machine.id === `bb:${args[1]}`)) } }, null, 2) + "\n" };
    },
  });
}
