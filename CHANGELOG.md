# Changelog

- Record fresh collection timestamps for BB's `bb--provider-antigravity` plugin so Antigravity weekly pace recommendations stay active instead of showing unknown measurement time.

- Prevent individual stale cached accounts (`staleError`) from vetoing whole-pool weekly pace and expiring-quota recommendations in multi-account pools while keeping single-account stale views conservative.

- Simplify quota bars to a single clean solid bar matching the headline percentage across used and remaining modes, highlight the next recovery time and gain in a dedicated row below the bar, and keep transient query failures with cached `lastKnown` data in the pool (marked with `*`) so flaky reads do not jump pool totals.

- Collapse failed-account notices and cached history into a compact single-line disclosure below pool meters, keeping quota bars unobstructed while showing structured per-window history on demand.

- Draw small upcoming recoveries cleanly in remaining mode, matching used mode, and check every meter state in both modes.

- Keep one background colour while scrolling long account lists in the compact sidebar panel.

- Keep a Codex profile in its pool when its quota query fails: reuse the last reading unchanged and mark it with a dashed outline.

- Pool verified native Codex profiles per machine, deduplicate issuer account identities, preserve independent profiles beside Account Pooler, and expose matching CLI/RPC aggregation.

- Always show pool summaries, with an optional shared account-details disclosure instead of switching views.

- Keep failed quota reads in their verified capacity pool, mark partial totals unknown, and retain timestamped last-success details without treating them as current allowance.

## 0.4.0

- Sort account views by the nearest upcoming weekly reset in both panels; keep pending and unknown times after upcoming resets without changing pool inputs.

- Add locally bundled official provider artwork to compact cards and service headers, with original colors, portable source files and attribution; keep unknown-service fallbacks.

- Put subscription tiers first in readable, wrapping compact cards; keep model labels on one line and expose used/remaining and account/pool controls directly.
- Explain partial quota coverage in selected-card details, show full cohort counts once, and retain explicit coverage only for incomplete windows.
- Unify card/meter color priority, secondary quota rows and touch-friendly inline explanations; enlarge mobile action targets without additional quota requests.

- Align 5h and model-weekly cap secondary rows at 11px in the full panel and 10px in the compact sidebar, with matching 1.6 line-height, numeric weight and coverage detail sizing.

- Highlight near-reset quota that can be used more freely before the separate pool-wide pace badge, without changing pool ratings or routing.

- Update Zod to 4.6.7 to fix oversized-collection validation memory exhaustion.

- Notify on resource-pool weighted thresholds instead of individual accounts; isolate tiers/windows, preserve quiet startup and persistent deduplication, and avoid repeated alerts from staggered resets.

- Lead with weekly quota in all views and sources; show matching 5h limits as secondary status, retain exhausted-session warnings and keep missing weeks unknown.
- Show pooled percentages to one decimal and name the reporting-account count; full-pool capacity remains 100%, including compact cards.

- Close the compact disclosure on outside clicks/taps without intercepting scrolling, internal controls or the native footer toggle; preserve focus on outside inputs.

- Use BB's single sidebar scroll viewport for compact quotas, avoiding nested scrolling and interrupted gestures in long account lists.

- Separate subscription tiers before pool aggregation across full/compact views, weekly pacing, reset forecasts and public quota resources; keep Google AI Ultra and Pro in distinct pools.

- Read Antigravity quotas from daily with a versioned client identity to avoid production Gemini zero-usage placeholders; fill missing families through a bounded production fallback without replacing measured daily data.

- Preserve small nonzero quota percentages near 0%/100% in cards and meters instead of rounding them to empty or full.

- Place weekly pace badges below progress bars so adjacent session and weekly bars stay aligned on mobile.

- Establish a quiet reminder baseline on page entry so existing low quota does not pop up again when browser history is missing or unavailable.

- Mark generous weekly pace in green across compact service percentages, quota values, bars and badges; preserve independent Gemini/Claude-GPT states.

- Show measurable Claude weekly quota with a partial-coverage asterisk in compact cards; keep wholly missing weeks unknown and details separately pooled.

- Persist quota reminder history across page reloads and re-entry; retain higher-threshold and reset-cycle alerts.

- Fix compact service percentages to summarize weighted pools and prioritize weekly budgets, retaining independent model families and unknown total weeks.

- Read existing BB usage-capable providers alongside optional Account Pooler and CLI Proxy sources.
- Add a compact sidebar footer with shared used/remaining and account/pool preferences, default failure hiding, and 80%/95% reminders at the top right.
- Show Cursor subscription and on-demand budgets separately, and prefer usable pooled Codex quotas over duplicate native entries.
- Preserve cached observations on discovery failures and record fresh native Codex/Claude collection times for weekly pacing.
- Keep ACP configuration and execution independent of the dashboard; verified tasks finish with a commit and push.

## 0.3.4 - 2026-10-18

- Read Antigravity quotas from the production summary endpoint to restore Gemini weekly and 5-hour windows alongside Claude/GPT.
- Keep daily project/plan discovery, separate family windows and the existing request count.

## 0.3.3 - 2026-10-17

- Show the nearest weekly reset batch with individual remaining, exhausted or 5h-restricted states.
- Label pool-wide pacing explicitly and highlight existing near-reset priority opportunities.
- Keep unknown/stale/overdue quota pending confirmation; retain unused accounts in the nearest batch.

## 0.3.2 - 2026-10-16

- Replace the crowded quota mark with a simple gauge that stays clear at sidebar sizes.
- Use the same gauge in plugin branding, sidebar navigation and the dashboard header.

## 0.3.1 - 2026-10-16

- Normalize Antigravity quota-name suffixes in linear time, including unusually long upstream labels.
- Add isolated regression coverage and preserve existing label semantics.

## 0.3.0 - 2026-10-16

- Publish a standalone quota dashboard using a source-adapter registry.
- Make CLI Proxy opt-in; omit unconfigured machines and absent/disabled Account Pooler.
- Add persistent source folding and a custom theme-aware quota icon.
- Preserve account pools, per-reset recovery segments, weekly pacing advice and public usage RPCs.
- Remove machine-specific optional ACP launchers from the quota plugin.
