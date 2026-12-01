import type { AccountLimitsPanelSnapshot, QuotaAccount } from "./contract.js";

export function isNativeCodexProfile(id: string) {
  return id === "codex" || id.startsWith("codex-");
}

export function groupNativeCodexProfiles(snapshot: AccountLimitsPanelSnapshot): AccountLimitsPanelSnapshot {
  let changed = false;
  const machines = snapshot.machines.map(machine => {
    if (machine.source !== "bb-providers" || machine.status !== "connected") return machine;
    const profiles = machine.providers.filter(provider => isNativeCodexProfile(provider.id) && provider.accounts.length > 0
      && provider.accounts.every(account => account.accountKey && account.usage.status === "ok"));
    if (profiles.length < 2) return machine;
    changed = true;
    const selected = new Set(profiles.map(provider => provider.id));
    const accountsByIdentity = new Map<string, { account: QuotaAccount; labels: Set<string> }>();
    for (const provider of profiles) for (const account of provider.accounts) {
      const identity = account.accountKey;
      if (!identity) continue;
      const previous = accountsByIdentity.get(identity);
      const label = `${provider.displayName} · ${account.label}`;
      if (!previous) accountsByIdentity.set(identity, { account, labels: new Set([label]) });
      else {
        previous.labels.add(label);
        if (Date.parse(account.updatedAt ?? "") > (Date.parse(previous.account.updatedAt ?? "") || 0)) previous.account = account;
      }
    }
    const accounts = [...accountsByIdentity.entries()].map(([identity, entry]) => ({ ...entry.account,
      key: JSON.stringify(["codex", identity]), label: [...entry.labels].join(" / ") }));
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

