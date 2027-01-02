import { isNativeCodexProfile } from "./codex-profile-pool.js";
import { mapWithConcurrency } from "./concurrency.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { accountLimitsPanelSnapshotSchema, type AccountLimitsPanelReadInput, type AccountLimitsReadInput, type AccountLimitsPanelSnapshot, type QuotaAccount } from "./contract.js";

type UsageResponse = Awaited<ReturnType<BbPluginApi["sdk"]["system"]["usageLimits"]>>;
type PanelProvider = AccountLimitsPanelSnapshot["machines"][number]["providers"][number];
export interface NativeProviderPanelDependencies {
  listHosts(): Promise<readonly { id: string; name: string; status: string }[]>;
  listProviders(hostId: string): Promise<readonly { id: string; displayName: string; pluginId?: string }[]>;
  now?(): number;
  readUsage(input: { hostId: string; providerId: string; refresh: boolean }): Promise<UsageResponse>;
}

function toProvider(id: string, displayName: string, usage: UsageResponse[string], collectedAt: number | null = null): PanelProvider {
  const label = ("accountEmail" in usage && typeof usage.accountEmail === "string" && usage.accountEmail) || displayName;
  const accountKey = "accountKey" in usage && typeof usage.accountKey === "string" && usage.accountKey.trim() ? usage.accountKey : null;
  const normalized: QuotaAccount["usage"] = usage.status === "ok"
    ? { status: "ok", planLabel: usage.planLabel, windows: usage.windows.map((window, index) => {
      const sourceWindowId = typeof window.id === "string" && window.id.length > 0 ? window.id
        : typeof window.id === "number" && Number.isFinite(window.id) ? window.id : null;
      return {
        id: JSON.stringify([window.kind ?? "custom", window.id ?? index, window.model ?? null]),
        ...(isNativeCodexProfile(id) && sourceWindowId !== null ? { sourceWindowId } : {}),
        label: typeof window.model === "string" && !window.label.includes(window.model) ? `${window.label} · ${window.model}` : window.label,
        usedPercent: Math.max(0, Math.min(100, window.usedPercent)),
        resetsAt: window.resetsAt && Number.isFinite(Date.parse(window.resetsAt)) ? new Date(window.resetsAt).toISOString() : null,
      };
    }) }
    : usage.status === "error" ? { status: "error", message: usage.message || "读取 BB 账户额度失败。" } : { status: usage.status };
  const updatedAt = usage.status === "ok" && collectedAt !== null ? new Date(collectedAt).toISOString() : null;
  return { id, displayName, updatedAt,
    accounts: [{ key: id, ...(accountKey ? { accountKey } : {}), label, weight: 1, updatedAt, usage: normalized }],
    usage: normalized.status === "ok" ? { ...normalized, windows: normalized.windows.map(window => ({
      label: window.label, usedPercent: window.usedPercent, resetsAt: window.resetsAt, accountLabel: label,
    })) } : normalized,
  };
}

const NATIVE_PROVIDER_CONCURRENCY = 4;

interface CachedNativeProvider {
  provider: PanelProvider;
  seenOkAt: string | null;
}

/** Preserve last healthy observation across transient query errors without masking auth failures. */
function retainNativeHistory(next: PanelProvider, prior: CachedNativeProvider | undefined): PanelProvider {
  if (next.usage.status !== "error" || !prior) return next;
  const oldAccount = prior.provider.accounts[0];
  const lastKnown = oldAccount?.usage.status === "ok" && oldAccount.usage.windows.length > 0
    ? { usage: oldAccount.usage, updatedAt: oldAccount.updatedAt ?? prior.seenOkAt }
    : oldAccount?.lastKnown;
  if (!lastKnown || !lastKnown.updatedAt) return next;
  return {
    ...next,
    accounts: next.accounts.map((account, index) => index === 0
      // A failed read carries no identity; keep the last one so the profile stays in its pool.
      ? { ...account, label: oldAccount!.label, ...(oldAccount!.accountKey ? { accountKey: oldAccount!.accountKey } : {}),
        lastKnown: { usage: lastKnown.usage, updatedAt: lastKnown.updatedAt! } }
      : account),
  };
}

/** Reuses BB's provider maintenance API; credentials and provider discovery remain owned by BB. */
export function createNativeProviderPanelReader(deps: NativeProviderPanelDependencies) {
  const previous = new Map<string, Map<string, CachedNativeProvider>>();
  return async (input: AccountLimitsPanelReadInput & Pick<AccountLimitsReadInput, "hostId">): Promise<AccountLimitsPanelSnapshot> => {
    const hosts = (await deps.listHosts()).filter(host => !input.hostId || input.hostId === host.id);
    const requestedSet = input.providerIds ? new Set(input.providerIds) : null;
    const includeCodexProfiles = requestedSet?.has("codex:profiles") ?? false;
    const results = await Promise.all(hosts.map(async host => {
      const cached = previous.get(host.id) ?? new Map<string, CachedNativeProvider>();
      if (host.status !== "connected") {
        return cached.size
          ? { id: `bb:${host.id}`, source: "bb-providers" as const, displayName: host.name, status: "disconnected" as const, providers: [], error: null }
          : null;
      }
      try {
        const inventory = await deps.listProviders(host.id);
        const resolved = new Array<PanelProvider | null>(inventory.length);
        const toQuery: Array<{ index: number; provider: typeof inventory[number] }> = [];
        for (let index = 0; index < inventory.length; index++) {
          const provider = inventory[index]!;
          const selected = !requestedSet || requestedSet.has(provider.id)
            || (includeCodexProfiles && isNativeCodexProfile(provider.id));
          if (!selected) {
            resolved[index] = cached.get(provider.id)?.provider
              ?? toProvider(provider.id, provider.displayName, { status: "error", message: "此 BB 账户额度尚未读取，请刷新此服务。", accountEmail: null, planLabel: null });
          } else {
            toQuery.push({ index, provider });
          }
        }
        // Bound collection concurrency with a rolling worker pool and isolate per-provider failures.
        await mapWithConcurrency(toQuery, NATIVE_PROVIDER_CONCURRENCY, async ({ index, provider }) => {
          const prior = cached.get(provider.id);
          try {
            const result = await deps.readUsage({ hostId: host.id, providerId: provider.id, refresh: input.force === true });
            const usage = result[provider.id];
            const freshCollection = provider.pluginId === "provider-codex" || provider.pluginId === "provider-claude-code"
              || provider.pluginId === "bb--provider-antigravity"
              || (provider.pluginId === "provider-acp" && (provider.id === "acp-antigravity" || provider.id === "acp-agy"))
              || (provider.pluginId === "acp-extensions" && provider.id === "acp-agy");
            resolved[index] = usage
              ? retainNativeHistory(toProvider(provider.id, provider.displayName, usage, freshCollection ? (deps.now?.() ?? Date.now()) : null), prior)
              : null;
          } catch {
            resolved[index] = retainNativeHistory(
              toProvider(provider.id, provider.displayName, { status: "error", message: "读取此 BB 账户额度失败，请重试。", accountEmail: null, planLabel: null }),
              prior,
            );
          }
        });
        const providers = resolved.filter((entry): entry is PanelProvider => entry !== null);
        const nowIso = new Date(deps.now?.() ?? Date.now()).toISOString();
        previous.set(host.id, new Map(providers.map(provider => {
          const account = provider.accounts[0];
          const seenOkAt = account?.usage.status === "ok" && account.usage.windows.length > 0
            ? (account.updatedAt ?? nowIso)
            : (cached.get(provider.id)?.seenOkAt ?? null);
          return [provider.id, { provider, seenOkAt }];
        })));
        return providers.length
          ? { id: `bb:${host.id}`, source: "bb-providers" as const, displayName: host.name, status: "connected" as const, providers, error: null }
          : null;
      } catch {
        return {
          id: `bb:${host.id}`, source: "bb-providers" as const, displayName: host.name,
          status: cached.size ? "connected" as const : "error" as const,
          providers: [...cached.values()].map(entry => entry.provider), error: cached.size
            ? "无法发现此机器的 BB 额度来源，正在显示上次读取的缓存。"
            : "无法发现此机器的 BB 额度来源，请重试。",
        };
      }
    }));
    return accountLimitsPanelSnapshotSchema.parse({ machines: results.filter(machine => machine !== null) });
  };
}
