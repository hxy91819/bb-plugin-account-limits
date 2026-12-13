import { estimateFableWeek } from "./pool-recovery.js";
import { isClaudeProvider } from "./pool.js";
import { groupNativeCodexProfiles } from "./codex-profile-pool.js";
import { createInFlightCoalescer } from "./concurrency.js";
import { accountLimitsPanelSnapshotSchema, type AccountLimitsPanelSnapshot, type AccountLimitsReadInput, type QuotaSourceId } from "./contract.js";

/** Each adapter owns discovery, authentication and caching; the dashboard owns presentation. */
export interface QuotaSource {
  id: QuotaSourceId;
  displayName: string;
  available?(): Promise<boolean>;
  read(input: Omit<AccountLimitsReadInput, "source" | "poolCodexProfiles">): Promise<AccountLimitsPanelSnapshot>;
}

export function createQuotaReader(sources: readonly QuotaSource[]) {
  const inFlight = createInFlightCoalescer<AccountLimitsPanelSnapshot>();
  return async ({ source, poolCodexProfiles = false, ...input }: AccountLimitsReadInput): Promise<AccountLimitsPanelSnapshot> => {
    const execute = async (): Promise<AccountLimitsPanelSnapshot> => {
      const selected = sources.filter(adapter => !source || adapter.id === source);
      const results = await Promise.all(selected.map(async adapter => {
        try {
          if (adapter.available && !await adapter.available()) return [];
          const snapshot = await adapter.read(input);
          return snapshot.machines.map(machine => ({ ...machine, source: adapter.id }));
        } catch {
          return [{ id: `source:${adapter.id}`, source: adapter.id, displayName: adapter.displayName,
            status: "error" as const, providers: [], error: "读取此来源的额度失败，请重试。" }];
        }
      }));
      const snapshot = accountLimitsPanelSnapshotSchema.parse({ machines: results.flat() });
      const now = Date.now();
      for (const machine of snapshot.machines) {
        if (machine.status !== "connected" || machine.error) continue;
        for (const provider of machine.providers) {
          if (!isClaudeProvider(provider.id)) continue;
          const estimate = estimateFableWeek(provider.accounts, provider.updatedAt, now);
          if (estimate) provider.fableWeekly = estimate;
        }
      }
      return poolCodexProfiles ? groupNativeCodexProfiles(snapshot) : snapshot;
    };
    if (input.force === true) return execute();
    const key = JSON.stringify([
      source ?? null,
      input.hostId ?? null,
      input.providerIds ? [...input.providerIds].sort() : null,
      poolCodexProfiles,
    ]);
    return inFlight.run(key, execute);
  };
}
