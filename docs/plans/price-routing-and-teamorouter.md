# Price-aware model routing wrapper + TeamoRouter gateway — plan

Status: **IMPLEMENTED** (all phases landed + pushed, 2026-12-13)
- A0: pi 1.10.0 across pi-surplus-intelligence (693d541), pi-packages (e2dd84a), gkgoat-worker (92f4bdb)
- A: TeamoRouter gateway (566390f) — live-verified 96-row pricing catalog, 85 chat models, Jev rail
- B: routing core (1723521) — chooseModel, TTL catalogs, per-cause cooldowns
- C: OM tier refs (pi-packages 1ea0ce0 + gkgoat-worker a65c66a)
- D: local virtual model + DO routing provider (9f32983, a6d096b + gkgoat-worker 6180aa9)
- E: workers route pins (pi-packages 41ece07 + gkgoat-worker 6180aa9)
Remaining: live-config + e2e once a real key is armed; publish decision (0.1.0 unpublished).
Repos: `pi-surplus-intelligence` (primary), `pi-packages` (consumer),
`gkgoat-worker` (cloud consumer), `pi-blackhole`/`pi-blackhole-reopened`
(OM workers — prime beneficiary).
Goal: make large agentic systems cheap **by construction** — routing picks the
cheapest capable model per request, instead of pinning one expensive model for
everything (main loop, subagents, and blackhole's Observer/Reflector/Dropper
alike).

## Problem today

1. Model choice is static: a session pins one model (`CLOUD_AGENT_MODEL`, the
   TUI picker, `pi-blackhole-config.json`'s `observerModel`). A coding session
   pays frontier prices for summarization, tool-loop drudgery, and quick
   extractions that a $0.30/M model would do equally well.
2. pi-blackhole's OM workers are the worst offender: they run on *every*
   compaction-eligible session and are pure mechanical transforms (distill
   chunks, roll up observations, prune). The maintainer's own warning — billed
   calls only worth it on cheap models — is currently satisfied by manual config,
   not by the system.
3. The gateways already have per-model catalog pricing (`model.cost.input/
   output` flows through pi-ai's catalog mapping), but nothing *consumes* it to
   choose. The information for cost-aware routing exists and is unused.

## TeamoRouter (new gateway)

[TeamoRouter](https://teamorouter.com/) is an LLM gateway that fits this repo's
existing `ProviderDescriptor` model exactly. Probed 2026-12 (live, no auth):

- **[OI]-compatible**: base URL `https://api.teamorouter.com/v1`,
  `Authorization: Bearer sk-teamo-...` (keys prefixed `sk-teamo-`).
  `/v1/chat/completions` and `/v1/responses` (Responses API, GPT models only).
- **Anthropic-native** for Claude models: `https://api.teamorouter.com`
  (no `/v1`), `x-api-key` + `anthropic-version: 2023-06-01` — preserves prompt
  caching and thinking for Claude; calling Claude through the [OI] format can
  lose both. Their own guidance: use the Anthropic format for Claude.
- **Public pricing endpoint** (no auth): `GET /v1/models/pricing` returns
  96 models with `cost` ({input, output, cached_input, cache_creation,
  cache_read} per 1M tokens), `list_cost` (same shape + currency), plus
  `route_quotes` (low_price/premium quotes with per-route discount rates).
  This is *better* pricing metadata than any current gateway descriptor gets.
- **Authed model list**: `GET /v1/models` (requires key; model IDs change).
- **Jev classifier rail**: `POST /v1/systemone` with `state`/`questions` —
  same TypeSafe shape our `supportsClassifiers` path already speaks
  (`jev-1.14.0`, `jev-1.13.0`).
- Prepaid balance, no subscription, discounts move with upstream costs
  (real-time), complimentary `-free` tiers exist (`gemini-4-hydrogen-free`,
  `deepseek-flash-free`, `glm-5.3-flash-free`).
- **Caution**: `apitokenrouter.com` and `teamorouter.cyou` are copycat domains —
  only `teamorouter.com` / `api.teamorouter.com` are official.

### Task T1 — descriptor + catalog mapping

`src/constants.ts`: add `TEAMOROUTER` descriptor:

- `id: "teamorouter"`, `name: "TeamoRouter"`,
- `baseUrl: "https://api.teamorouter.com/v1"`,
  `modelsUrl: ".../v1/models"`,
- `anthropicBaseUrl: "https://api.teamorouter.com"` (no `/v1` — the descriptor
  shape already carries a separate Anthropic base; Claude models must stream
  through it, per their caching/thinking guidance),
- `apiKeyEnvVar: "TEAMOROUTER_API_KEY"`, `catalog: "teamorouter"`,
- `supportsClassifiers: true` (Jev via `/v1/systemone`),
- pricing from `/v1/models/pricing` maps into `model.cost` directly
  (input/output/cacheRead/cacheWrite from `cost`, richer than current
  gateways; keep `list_cost` in details for savings accounting).

`src/models.ts`: `mapTeamoRouterEntry` — pricing-endpoint entries carry
`id`, `owned_by`, `cost`, `context_window`, `context_tier_pricing`
(threshold + multipliers), `billing_mode`. Map token-billed models to chat
models; skip/flag non-token billing modes (image per-image, MJ per-task) unless
an image-api mapping is wanted later. Add to `mapGatewayModel` dispatch +
`fetchCatalogEntries` + a `fallbackModels` baseline list.

`src/classifiers.ts`: Jev classifier mapping keyed on the same
`/v1/systemone` DECISIONS_API shape.

Registration is descriptor-driven (`index.ts` + `providers.ts` loops both key
off `PROVIDERS`), so T1 is: descriptor + mappers + baseline + tests. The
gateway auth uses the standard `apiKeyEnvVar` / `providers.json` / explicit
`apiKeys` path — no keyless mode (unlike Surp), authed `/v1/models` requires a
key, so discovery without a key falls back to the baseline + pricing catalog.

Note: pricing catalog is fetchable *unauthenticated* — worth storing even when
the `/v1/models` list can't be fetched, because the price-aware router
(Section 2) needs prices for models it may route to via other gateways too.

### Task T2 — savings accounting includes TeamoRouter

`list_cost` vs `cost` gives exact per-request savings (no more inferred
discounts). Extend the savings routing/spend tracking to record
`list_cost - cost` per request for TeamoRouter models.

## Price-aware routing wrapper (the "cheapest capable model" seam)

A **model-chooser**, not a new provider: it sits above the `Models` registry
and rewrites *which model* a request uses, before auth/stream. Two consumers,
two integration shapes — same core.

### Core: `pi-surplus-intelligence/src/routing/` (library, exported as
`pi-surplus-intelligence-extension/routing`)

```ts
type RouteTier = {
  models: Array<{ provider: string; id: string }>;
  /** Barrier: minimum quality below which this tier is never chosen. */
  minQuality?: QualityRef;      // benchmark/eval score or a hand-ranked tier id
  /** What this tier is allowed to serve. */
  capabilities?: CapabilitySet; // tools? vision? 1M context? thinking?
};
type RoutingPolicy = {
  tiers: RouteTier[];            // best-first; selection walks cheapest-first
  defaultTier?: number;
  /** Override per request kind: "main-loop" | "om-worker:observer" | "classifier" | ... */
  perKind?: Record<string, number | { tier: number; model?: string }>;
  /** Never route below this tier when the context exceeds N tokens. */
  minTierAboveTokens?: { tokens: number; tier: number };
  stickyCacheWindowMs?: number;  // stay on one model within a prompt-cache window
};
type RouteDecision = { provider: string; id: string; tier: number; reason: string; estCost?: number };
```

`chooseModel(policy, request: {kind, estimatedContextTokens, needsTools,
needsVision, needsThinking, cacheHitLikely}, catalog) → RouteDecision`.

Selection algorithm (deterministic, testable):

1. Filter tiers by capability fit (tools/vision/thinking/context window).
2. Within the eligible tier set: compute **effective price per request** from
   the CACHED catalog — `(input × estInputTokens + output × estOutputTokens +
   cacheRead × estCacheTokens)`. Cache-aware: when `cacheHitLikely` is high
   (same session, small delta), cache-read price dominates and a model with
   expensive input but cheap cache-read can win; **"cheapest when uncached"**
   (the user's phrase) is the uncached branch: rank by uncached input+output
   price, then by cached price when the sticky window is warm.
3. **Free-model preference with paid fallthrough**: within the selected
   tier, `-free`/zero-price models are tried first; on rate-limit
   (429/quota/capacity) or timeout the request immediately falls through to
   the tier's cheapest paid candidate (same request, not a retry the caller
   sees). Each fallthrough records a short cooldown on the free model so
   subsequent requests skip it while saturated. Reuse blackhole's per-cause
   cooldown shape (short for rate-limit, longer for repeated hard failures).
4. Pick the cheapest eligible model in the **highest eligible tier** first;
   fall to lower tiers only when the higher tier's models are all
   unavailable/cooldown (cooldown map consulted before every selection).
5. Never silently upgrade capability mid-stream: a decision is made before the
   request; mid-session model *switching* is allowed at turn boundaries only
   (preserves prompt cache within a turn).

Estimation: reuse the injected token estimators from blackhole-reopened
(`configureTokenEstimators` — same seam, shared shape) so the router and OM
workers estimate identically.

### Consumer A — local/cloud main loop: session-level auto-routing

A Pi extension (`pi-surplus-intelligence` gains an opt-in routing mode, or a
small pi-packages extension — decide during implementation) that hooks
session model selection:

- On session start / turn boundary: `chooseModel` with `kind: "main-loop"`,
  estimated context tokens from the live session.
- The session's *requested* model defines the **tier ceiling** (e.g. user
  picked `gpt-6.3-astra` = tier 0); routing may *downshift* to cheaper models
  within the ceiling's capability set, never up.
- `Never Downgraded` guarantee honored by policy, not by router: downshift is
  opt-in per tier (`allowDownshift: true`) and recorded per turn in the model
  status line.

### Consumer B — pi-blackhole-reopened OM workers (the big win)

Today `workerModels` (durable.ts) takes explicit per-worker chains. Extend:

- `OmWorkerModels` gains a `tier` reference: `{ tier: 2 }` instead of
  `{ provider, id }`. The durable extension resolves tier → concrete model per
  worker turn through the routing core, using the worker's structured input
  size (`observerChunkMaxTokens` etc. already known) as `estInputTokens`.
- Observer/Reflector/Dropper default to a "cheap tier" — e.g. tier 3 with
  `deepseek-flash` / `qwen3.8-flash` / `glm-5.3-flash` candidates across ALL
  gateways (Surplus, TeamoRouter, Cheaper Inference, InferHub — whichever has
  the live cheapest price). This is exactly the maintainer's "billed calls
  only worth it on cheap models" turned into a default instead of a manual
  config burden.
- Cooldowns stay per-cause in storage (per the approved blackhole review);
  routing consults the cooldown map so a cooled-down model isn't re-chosen.
- The cloud worker (`gkgoat-worker`) passes `resolveModel` → routing core, so
  OIDC scoping still bounds whatever the router picks (scope = tier ceiling ×
  min99 pin, per the approved scope design).

### Consumer C — subagent/task routing

`perKind` maps task kinds ("summarize", "quick-extract", "heavy-reason") to
tiers. The `workers`/durable subagent policy (caller-model routing) gains a
`route: { kind }` option so a worker line can declare "any model from tier 2
or cheaper with tools" instead of a pinned model. pi-packages' workers
extension stays authoritative for depth/count policy; the router only picks
the model.

## Config shape

Single JSON (mirrors `CLOUD_CLASSIFIER_CONFIG` / providers.json patterns):

```jsonc
{
  "routing": {
    "tiers": [
      { "tier": 0, "models": [{ "provider": "surplus-intelligence", "id": "gpt-6.3-astra" }] },
      { "tier": 1, "models": [{ "provider": "teamorouter", "id": "gpt-6.1-sol" }], "allowDownshift": true },
      { "tier": 2, "models": [{ "provider": "teamorouter", "id": "gemini-4-hydrogen" },
                              { "provider": "surplus-intelligence", "id": "kimi-k3" }] },
      { "tier": 3, "models": [{ "provider": "teamorouter", "id": "deepseek-flash" },
                              { "provider": "teamorouter", "id": "glm-5.3-flash" },
                              { "provider": "teamorouter", "id": "gemini-4-hydrogen-free" },
                              { "provider": "teamorouter", "id": "deepseek-flash-free" }] }
    ],
    "perKind": { "om-worker:*": 3, "classifier": 3, "subagent:quick": 2 },
    "stickyCacheWindowMs": 120000,
    "minTierAboveTokens": { "tokens": 400000, "tier": 1 }
  }
}
```

Tier definitions may live in providers.json (local) or
`CLOUD_ROUTING_CONFIG` (worker env, parsed fail-closed like the classifier
config). Prices come live from the catalogs — tier *membership* is operator
policy, *selection within a tier* is always price-driven.

## Phases

- **Phase A0 — rebase ALL packages to the latest Pi line (1.10.0).**
  Registry-checked 2026-12: the Pi line has moved 1.7.0 → 1.8.0 → 1.9.x →
  **1.10.0** (all five host packages — pi-coding-agent, pi-ai, pi-durable,
  pi-agent-core, pi-tui — ship 1.10.0 together). Phase A0 bumps EVERY package
  in scope to 1.10.0, in dependency order, keeping compat where noted:

  1. `pi-surplus-intelligence` 1.5.0 → **1.10.0** (the widest jump; apply the
     known 1.5→1.7 delta fixes first — `Type` from `typebox`, `Context` from
     `@earendil-works/chord/context`, pi-durable env `WatchChange` →
     discriminated `FileChange` — then re-verify against the 1.7→1.10 delta).
  2. `pi-packages` 1.7.0 → **1.10.0** (blackhole-reopened + question-tool +
     the durable entrypoints re-verified; probe at 1.10.0 confirms the seams
     hold: `CompactionHooks.beforeCompact`, `Conversation.watch()`,
     discriminated `FileChange`, `session_before_compact`,
     `estimateTokens`/`calculateContextTokens` all still exported).
  3. `gkgoat-worker` 1.7.0 → **1.10.0**, including the `agents` SDK
     (0.34.1 → current; 0.36.0 no longer visibly pins pi — verify its
     pi-compat at bump time). The relay bridge (protocol 1 via
     `Conversation.watch`) stays; `watchEvents` is not resurrected in 1.10.

  **Compat window:** pi-blackhole original `0.5.20` pins dev 1.6.1 but peer
  range `>=0.85.1 <2.0.0` allows 1.10.0, so a 0.5.20-baseline OM refresh stays
  compatible. `pi-blackhole-reopened` and `question-tool` in pi-packages are
  the compat anchors: their tests are the regression gate at 1.10.0.

  Gate: full suite + typecheck green at 1.10.0 in ALL THREE repos before any
  Phase A/B routing work. Phase A0 is mechanical (no behavior change) and
  lands as one commit per repo, pushed together.
- **Phase A — TeamoRouter gateway** (T1+T2): descriptor, mapping, pricing
  catalog, Jev classifier, tests, README. Independently shippable.
- **Phase B — routing core library**: `src/routing/` pure selection
  algorithm (tiers, cache-aware pricing, free-tier preference with paid
  fallthrough, cached-catalog reads) + unit tests over synthetic catalogs.
  No host integration yet.
- **Phase C — OM worker integration**: blackhole-reopened `workerModels` tier
  references + default cheap tier (free-first, paid fallthrough). This is
  where the user's cost win lands first (OM runs constantly). Runs on the
  pi-packages 1.10.0 line from Phase A0.
- **Phase D — main-loop session routing**: opt-in downshift extension +
  status-line surfacing + config plumbing (local + `CLOUD_ROUTING_CONFIG`).
- **Phase E — subagent perKind routing** in pi-packages workers extension
  (pi-packages 1.10.0 line).

## Risks / open questions

1. **Capability misprediction**: routing on estimated context may pick a model
   whose real fit is worse. Mitigation: tiers are operator-declared, ceiling
   respected, per-turn boundary switching only; never mid-turn.
2. **TeamoRouter Claude models via Anthropic-native endpoint**: the descriptor
   carries a separate `anthropicBaseUrl`, but pi-ai's model objects need the
   api+baseUrl pairing resolved per model family, not per provider. Existing
   gateways handle this (`supportsAnthropicMessages`); verify how
   `mapTeamoRouterEntry` should set `api` per model (owned_by == anthropic →
   anthropic api at the no-/v1 base; else [OI] completions/responses).
3. **Free-tier models** (`-free` suffixes): preferred within a tier (cheapest
   by definition) but bounded — see risk 6 / Phase B: on rate-limit or
   timeout the router falls through to the tier's paid candidates for that
   request, and a short cooldown stops re-picking a saturated free model.
   `-free` is never the only candidate in a tier definition.
4. **Price volatility**: cached catalogs only (see risk 7): TTL-cached
   pricing, stale-cache selection marked `stale: true`, hard-fail pins the
   tier's declared order. pi-ai already reports billed-vs-estimated cost in
   usage, so a mis-priced selection is observable after the fact.
5. **Version alignment (updated — plan now includes the rebase)**: the
   original `pi-blackhole@0.5.20` (latest) pins the **pi 1.6.1** line in its
   devDeps (peer range `>=0.85.1 <2.0.0` still permits newer). As of
   2026-12 the Pi line is at **1.10.0**; Phase A0 below rebases ALL packages
   (this repo 1.5.0 → 1.10.0, pi-packages and gkgoat-worker 1.7.0 → 1.10.0)
   so every consumer — and a 0.5.20-baseline blackhole refresh, if wanted —
   sits on the same newest line the original supports.
6. **Free-tier models**: `-free` models (e.g. `gemini-4-hydrogen-free`,
   `deepseek-flash-free`, `glm-5.3-flash-free`) are PREFERRED within their
   tier (price ≈ 0) but have real capacity/queue limits. The router must
   treat them as best-effort: on rate-limit (429/quota) or timeout, fall
   through to the tier's paid candidates for that request — never fail the
   request when a paid fallback exists. A per-model cooldown (reuse the
   blackhole per-cause cooldown shape: short for rate-limit, longer for
   repeated hard failures) stops hammering a saturated free tier.
7. **Price volatility**: catalog prices move in real time. Cache the pricing
   catalogs with a TTL (TeamoRouter's `/v/models/pricing` is unauthenticated
   and cheap to poll; other gateways' catalog endpoints follow the existing
   discovery retry/TTL patterns). All selection math reads ONLY the cached
   catalog — no per-request pricing fetches. Stale-cache fallback: when a
   catalog fetch fails, select from last-known prices and mark the decision
   `stale: true`; a hard-failed catalog (never fetched) pins the tier's
   declared model order instead of aborting.

## Success criteria

- OM workers (observer/reflector/dropper) default to the cheapest live
  eligible model across all configured gateways without per-session config.
- A tiered policy demonstrably cuts cost on a long agentic session (measured
  via pi-ai usage cost totals, before/after) without changing capability
  outcomes the operator asked for.
- TeamoRouter appears as a first-class provider with correct Claude handling
  and exact savings accounting from `list_cost`.
