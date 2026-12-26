import { useCallback, useMemo, useEffect, useSyncExternalStore } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { accountLimitsPanelRpcContract, AccountLimitsReadInput } from "./contract.js";
import type { QuotaUiStore } from "./quota-presentation.js";

const preferenceEvent = "account-limits:preferences";
const fallback = new Map<string, string>();
function useStoredQuotaPreference(name: string, initial: string): [string, (next: string) => void] {
  const key = `account-limits.${name}`;
  const subscribe = useCallback((listener: () => void) => {
    window.addEventListener("storage", listener);
    window.addEventListener(preferenceEvent, listener);
    return () => { window.removeEventListener("storage", listener); window.removeEventListener(preferenceEvent, listener); };
  }, []);
  const get = useCallback(() => {
    if (fallback.has(key)) return fallback.get(key)!;
    try { const value = window.localStorage.getItem(key); return value ?? initial; }
    catch { return fallback.get(key) ?? initial; }
  }, [key, initial]);
  const value = useSyncExternalStore(subscribe, get, () => initial);
  const change = useCallback((next: string) => {
    try { window.localStorage.setItem(key, String(next)); fallback.delete(key); }
    catch { fallback.set(key, String(next)); }
    window.dispatchEvent(new window.Event(preferenceEvent));
  }, [key]);
  return [value, change];
}

export function useQuotaPreference(name: string, initial = true): [boolean, (next: boolean) => void] {
  const [value, setValue] = useStoredQuotaPreference(name, String(initial));
  return [value !== "false", useCallback((next: boolean) => setValue(String(next)), [setValue])];
}

export function useQuotaChoicePreference<T extends string>(name: string, initial: T, choices: readonly T[]): [T, (next: T) => void] {
  const [value, setValue] = useStoredQuotaPreference(name, initial);
  return [choices.includes(value as T) ? value as T : initial, setValue];
}

export function useQuotaData(store: QuotaUiStore) {
  const rpc = useRpc<typeof accountLimitsPanelRpcContract>();
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const refresh = useCallback((input: AccountLimitsReadInput = {}) => store.refresh(value => rpc.call("readAccountLimits", value), input), [store, rpc]);
  useEffect(() => { if (!store.getSnapshot().snapshot) void refresh(); }, [store, refresh]);
  return { ...state, refresh };
}

/** Keep hidden services in their saved slots while reordering the visible cards. */
export function useServiceOrder<T extends { key: string }>(services: readonly T[]) {
  const [saved, save] = useStoredQuotaPreference("service-order", "[]");
  const order = useMemo(() => {
    try {
      const keys: unknown = JSON.parse(saved);
      if (Array.isArray(keys)) return [...new Set(keys.filter((key): key is string => typeof key === "string"))];
    } catch { /* Invalid browser preference. Use the default order. */ }
    return [];
  }, [saved]);
  const entries = useMemo(() => {
    const rank = new Map(order.map((key, index) => [key, index]));
    return [...services].sort((a, b) => (rank.get(a.key) ?? order.length) - (rank.get(b.key) ?? order.length));
  }, [services, order]);
  function move(from: string, to: string) {
    const keys = entries.map(entry => entry.key);
    const start = keys.indexOf(from);
    const end = keys.indexOf(to);
    if (start < 0 || end < 0 || start === end) return;
    const visible = new Set(keys);
    keys.splice(start, 1);
    keys.splice(end, 0, from);
    let index = 0;
    const next = order.map(key => visible.has(key) ? keys[index++]! : key);
    save(JSON.stringify([...next, ...keys.slice(index)]));
  }
  return { entries, move };
}
