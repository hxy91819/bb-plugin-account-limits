import { normalizeCliproxyWindow } from "./pool.js";
import type { AccountLimitsPanelSnapshot, QuotaAccount } from "./contract.js";

export function isNativeCodexProfile(id: string) {
  return id === "codex" || id.startsWith("codex-");
}

type AccountWindow = Extract<QuotaAccount["usage"], { status: "ok" }>["windows"][number];

function nativeWindowIdentity(window: AccountWindow) {
  try {
    const value: unknown = JSON.parse(window.id ?? "null");
    if (Array.isArray(value) && value.length === 3) {
      const [kind, sourceId, model]: unknown[] = value;
      if (typeof kind === "string" && (typeof sourceId === "string" || typeof sourceId === "number")
        && (model === null || typeof model === "string")) {
        return { sourceId: window.sourceWindowId ?? (typeof sourceId === "string" ? sourceId : null), model, kind: kind === "custom" ? null : kind };
      }
    }
  } catch {}
  return { sourceId: window.sourceWindowId ?? window.id ?? null, model: null, kind: null };
}

function pooledWindows(windows: readonly AccountWindow[]): AccountWindow[] {
  const occurrences = new Map<string, number>();
  return windows.map(window => {
    const normalized = normalizeCliproxyWindow(window.label);
    const native = nativeWindowIdentity(window);
    const kind = native.kind ?? normalized.kind;
    const semantic = JSON.stringify([kind, normalized.id, native.model]);
    const occurrence = occurrences.get(semantic) ?? 0;
    occurrences.set(semantic, occurrence + 1);
    const id = native.sourceId !== null ? JSON.stringify(["codex-source", kind, native.sourceId, native.model])
      : JSON.stringify(["codex-window", kind, normalized.id, native.model, occurrence]);
    return { ...window, id };
  });
}

/** A failed query keeps its last measurement in the pool, flagged rather than dropped. */
function poolableAccount(account: QuotaAccount): QuotaAccount | null {
  if (!account.accountKey) return null;
  if (account.usage.status === "ok") return account;
  if (account.usage.status !== "error" || !account.lastKnown) return null;
  return { ...account, usage: account.lastKnown.usage, updatedAt: account.lastKnown.updatedAt, staleError: account.usage.message };
}

export function groupNativeCodexProfiles(snapshot: AccountLimitsPanelSnapshot): AccountLimitsPanelSnapshot {
  let changed = false;
  const machines = snapshot.machines.map(machine => {
    if (machine.source !== "bb-providers" || machine.status !== "connected") return machine;
    const profiles = machine.providers.filter(provider => isNativeCodexProfile(provider.id) && provider.accounts.length > 0
      && provider.accounts.every(account => poolableAccount(account)));
    if (profiles.length < 2) return machine;
    changed = true;
    const selected = new Set(profiles.map(provider => provider.id));
    const accountsByIdentity = new Map<string, { account: QuotaAccount; labels: Set<string> }>();
    for (const provider of profiles) for (const raw of provider.accounts) {
      const account = poolableAccount(raw)!;
      const identity = account.accountKey;
      if (!identity) continue;
      const previous = accountsByIdentity.get(identity);
      const label = `${provider.displayName} · ${account.label}`;
      if (!previous) accountsByIdentity.set(identity, { account, labels: new Set([label]) });
      else {
        previous.labels.add(label);
        const newer = Date.parse(account.updatedAt ?? "") > (Date.parse(previous.account.updatedAt ?? "") || 0);
        // A current reading always beats a retained one for the same identity.
        if (account.staleError ? previous.account.staleError && newer : previous.account.staleError || newer) previous.account = account;
      }
    }
    const accounts = [...accountsByIdentity.entries()].map(([identity, entry]) => ({ ...entry.account,
      key: JSON.stringify(["codex", identity]), label: [...entry.labels].join(" / "),
      usage: entry.account.usage.status === "ok" ? { ...entry.account.usage, windows: pooledWindows(entry.account.usage.windows) } : entry.account.usage }));
    const timestamps = accounts.flatMap(account => account.updatedAt ? [account.updatedAt] : []);
    const pool: typeof profiles[number] = { id: "codex:profiles", displayName: "Codex 资源池", accounts,
      updatedAt: timestamps.length === accounts.length ? timestamps.sort()[0]! : null,
      usage: { status: "ok", planLabel: `${accounts.length} accounts`, windows: accounts.flatMap(account => account.usage.status === "ok"
        ? account.usage.windows.map(window => ({ label: window.label, usedPercent: window.usedPercent, resetsAt: window.resetsAt, accountLabel: account.label })) : []) } };
    const first = profiles[0]!.id;
    return { ...machine, providers: machine.providers.flatMap(provider => provider.id === first ? [pool] : selected.has(provider.id) ? [] : [provider]) };
  });
  return changed ? { ...snapshot, machines } : snapshot;
}

