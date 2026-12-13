# Routing core — `pi-surplus-intelligence/src/routing/`

Status: Phase B implementation notes (price-aware model chooser).
Plan: docs/plans/price-routing-and-team-runtime.md — Phase B of
price-routing-and-teamorouter.md. Target line: pi 1.10.0 (Phase A0 landed).

## Surface

- `policy.ts` — `RouteTier`, `RoutingPolicy`, `RouteRequest`, `RouteDecision`
  types + a fail-closed `parseRoutingPolicy(json)`.
- `select.ts` — `chooseModel(policy, request, catalog, cooldowns)`:
  1. capability filter (tools/vision/thinking/context window),
  2. cached-catalog effective price (uncached branch ranks input+output;
     warm-window branch weighs cache-read),
  3. free/zero-price preference within tier with rate-limit/timeout
     fallthrough to the tier's cheapest paid candidate + short cooldown,
  4. tier descent only when the whole higher tier is cooldown/dead,
  5. turn-boundary-only switching is a CALLER contract, not enforced here.
- `catalog.ts` — TTL price cache keyed by provider; stale→`stale: true`;
  never-fetched→declared order fallback.
- `cooldowns.ts` — per-cause cooldown map (same shape as OM cooldowns:
  rate_limit short, repeated-hard longer).

## Tests

Synthetic catalogs only (no network): tier filtering, price ranking,
cache-aware branch, free fallthrough, cooldown skip, stale marking, fail-closed
parse.
