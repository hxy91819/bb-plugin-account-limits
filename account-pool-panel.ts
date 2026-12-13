import { createQuotaReader } from "./sources.js";
import { mapWithConcurrency } from "./concurrency.js";
import {
  accountLimitsPanelSnapshotSchema,
  type AccountLimitsPanelReadInput,
  type AccountLimitsPanelSnapshot,
  type AccountLimitsReadInput,
  type QuotaAccount,
} from "./contract.js";
import type { UsageMeasurement, UsageResourceList } from "./usage-source-contract.js";

type PanelMachine = AccountLimitsPanelSnapshot["machines"][number];
type PanelProvider = PanelMachine["providers"][number];

const MACHINE_ID = "source:account-pool";
const providerId = (id: string) => `account-pool:${id}`;
const providerName = (id: string) => ({ "claude-code": "Claude", codex: "Codex" })[id] ?? id;

function accountUsage(measurement: UsageMeasurement): QuotaAccount["usage"] {
  const usage = measurement.usage;
  if (usage.status !== "ok") {
    return usage.status === "error" ? { status: "error", message: usage.message } : { status: usage.status };
  }
  return {
    status: "ok",
    planLabel: usage.planLabel,
    windows: usage.windows.map(window => ({
      id: JSON.stringify([window.kind, window.id, window.model]),
      label: window.model && !window.label.includes(window.model) ? `${window.label} · ${window.model}` : window.label,
      usedPercent: Math.min(100, window.usedPercent),
      resetsAt: window.resetsAt,
    })),
  };
}

function panelProvider(id: string, accounts: QuotaAccount[]): PanelProvider {
  const healthy = accounts.filter(account => account.usage.status === "ok");
  const observations = healthy.flatMap(account => account.updatedAt ? [account.updatedAt] : []);
  return {
    id: providerId(id),
    displayName: providerName(id),
    updatedAt: observations.sort()[0] ?? null,
    accounts,
    usage: healthy.length === 0
      ? { status: "error", message: "该供应商的全部账号额度查询均失败。" }
      : {
          status: "ok",
          planLabel: `${healthy.length}/${accounts.length} accounts`,
          windows: healthy.flatMap(account => account.usage.status === "ok"
            ? account.usage.windows.map(window => ({ label: window.label, usedPercent: window.usedPercent, resetsAt: window.resetsAt, accountLabel: account.label }))
            : []),
        },
  };
}

export interface AccountPoolPanelDependencies {
  listAccountStates?(): Promise<{ id: string; error: string | null }[]>;
  listResources(): Promise<UsageResourceList>;
  getResource(resourceId: string, refresh: boolean): Promise<UsageMeasurement>;
}

const ACCOUNT_POOL_CONCURRENCY = 4;

export function createAccountPoolPanelReader(deps: AccountPoolPanelDependencies) {
  const previous = new Map<string, QuotaAccount>();
  let lastMachine: PanelMachine | null = null;
  return async (input: AccountLimitsPanelReadInput): Promise<AccountLimitsPanelSnapshot> => {
    try {
      const inventory = await deps.listResources();
      const liveIds = new Set(inventory.resources.map(resource => resource.id));
      for (const id of previous.keys()) if (!liveIds.has(id)) previous.delete(id);
      const requestedSet = input.providerIds ? new Set(input.providerIds) : null;
      const entries = new Array<{ provider: string; account: QuotaAccount }>(inventory.resources.length);
      const toQuery: Array<{ index: number; resource: UsageResourceList["resources"][number] }> = [];
      for (let index = 0; index < inventory.resources.length; index++) {
        const resource = inventory.resources[index]!;
        const selected = !requestedSet || requestedSet.has(providerId(resource.providerId));
        if (!selected) {
          const cached = previous.get(resource.id);
          if (cached) {
            entries[index] = { provider: resource.providerId, account: cached };
          } else {
            // Unselected resources without a previous observation remain unqueried.
            const unread: QuotaAccount = { key: resource.id, label: resource.label, weight: 1, updatedAt: null,
              usage: { status: "error", message: "此账号额度尚未读取。" } };
            previous.set(resource.id, unread);
            entries[index] = { provider: resource.providerId, account: unread };
          }
        } else {
          toQuery.push({ index, resource });
        }
      }
      // Bound RPC concurrency with a rolling worker pool; a failed account must not hide other accounts.
      await mapWithConcurrency(toQuery, ACCOUNT_POOL_CONCURRENCY, async ({ index, resource }) => {
        let account: QuotaAccount;
        try {
          const measurement = await deps.getResource(resource.id, input.force === true);
          account = {
            key: resource.id, ...(measurement.accountKey ? { accountKey: measurement.accountKey } : {}), label: measurement.usage.accountEmail ?? resource.label, weight: 1,
            updatedAt: measurement.observedAt === null ? null : new Date(measurement.observedAt).toISOString(),
            usage: accountUsage(measurement),
          };
        } catch {
          account = { key: resource.id, label: resource.label, weight: 1, updatedAt: null,
            usage: { status: "error", message: "读取此账号的 Account Pooler 额度失败，请重试。" } };
        }
        previous.set(resource.id, account);
        entries[index] = { provider: resource.providerId, account };
      });
      const failed = entries.filter(entry => entry.provider === "codex" && entry.account.usage.status === "error");
      if (failed.length) {
        const states = await deps.listAccountStates?.().catch(() => []) ?? [];
        const errors = new Map(states.map(state => [state.id, state.error]));
        for (const entry of failed) {
          const { account } = entry;
          if (account.usage.status !== "error") continue;
          const error = errors.get(account.key) ?? account.usage.message;
          if (/^OAuth refresh failed with HTTP (?:401\.|400\. (?:invalid_grant|refresh_token_expired|refresh_token_reused|refresh_token_invalidated)\b)/u.test(error)) {
            entry.account = { ...account, exclusionReason: "login-expired" };
          } else if (/^(?:no active subscription|no valid subscription|subscription expired)\.?$/iu.test(error)) {
            entry.account = { ...account, exclusionReason: "no-subscription" };
          }
        }
      }
      const groups = new Map<string, QuotaAccount[]>();
      for (const entry of entries) {
        const group = groups.get(entry.provider) ?? [];
        group.push(entry.account);
        groups.set(entry.provider, group);
      }
      const snapshot = accountLimitsPanelSnapshotSchema.parse({ machines: [{
        id: MACHINE_ID, displayName: "Account Pooler", source: "account-pool", status: "connected",
        providers: [...groups].map(([id, accounts]) => panelProvider(id, accounts)), error: null,
      }] });
      lastMachine = snapshot.machines[0]!;
      return snapshot;
    } catch {
      return { machines: [{
        ...(lastMachine ?? { id: MACHINE_ID, displayName: "Account Pooler", source: "account-pool", providers: [] }),
        status: lastMachine ? "connected" : "error",
        error: lastMachine
          ? "Account Pooler 暂时不可用，正在显示上次读取的额度。"
          : "Account Pooler 未启用或暂时不可用，无法读取其账号额度。",
      }] };
    }
  };
}

/** Compatibility factory for callers with two adapters. */
export function createAccountLimitsReader(
  cliproxy: (input: AccountLimitsPanelReadInput) => Promise<AccountLimitsPanelSnapshot>,
  accountPool: (input: AccountLimitsPanelReadInput) => Promise<AccountLimitsPanelSnapshot>,
) {
  return createQuotaReader([
    { id: "cliproxy", displayName: "CLI Proxy", read: cliproxy },
    { id: "account-pool", displayName: "BB Account Pooler", read: accountPool },
  ]);
}
