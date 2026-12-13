/**
 * Routing policy types + fail-closed parsing (Phase B, plan:
 * docs/plans/price-routing-and-teamorouter.md).
 *
 * Tier membership is operator policy; selection within a tier is always
 * price-driven from a cached catalog. All types are plain JSON so a policy can
 * live in providers.json locally or CLOUD_ROUTING_CONFIG in a worker.
 */

/** A concrete model reference as the rest of the system names models. */
export type ModelRef = { provider: string; id: string };

/** What a request needs; a tier lacking any requested capability is ineligible. */
export type CapabilitySet = {
	/** The request carries tool definitions and the model must support them. */
	tools?: boolean;
	/** The request carries images. */
	vision?: boolean;
	/** The request sets a non-off thinking level. */
	thinking?: boolean;
};

/** One price tier: models are alternatives (same capability class), best-first by operator judgment. */
export type RouteTier = {
	/** Tier number; lower = higher quality/cost ceiling. */
	tier: number;
	/** Candidate models, allowed-downshift order is decided by price, not this order. */
	models: ModelRef[];
	/** Minimum context window any request routed into this tier may assume. */
	minContextWindow?: number;
	/**
	 * Free/zero-price models are auto-preferred inside a tier; list them here
	 * ONLY to exempt specific ids from that preference (they still rank as
	 * ordinary paid candidates).
	 */
	excludeFreePreference?: string[];
};

/** Request kinds for per-kind tier pinning ("main-loop", "om-worker:observer", "classifier", "subagent:<tag>"). */
export type RequestKind = string;

export type RoutingPolicy = {
	/** Tiers, any order internally; sorted by tier number on parse. */
	tiers: RouteTier[];
	/** Tier used when a kind has no perKind entry and no kind was given. */
	defaultTier?: number;
	/** Per-kind tier pin (or a concrete model override). */
	perKind?: Record<RequestKind, number | { tier: number; model?: ModelRef }>;
	/** Stay on the same model for cache warmth within this window (ms). Default 120000. */
	stickyCacheWindowMs?: number;
	/** Never route below this tier when the request's context exceeds `tokens`. */
	minTierAboveTokens?: { tokens: number; tier: number };
};

/** Everything the chooser knows about the request. */
export type RouteRequest = {
	/** "main-loop", "om-worker:observer", "classifier", "subagent:<tag>", ... */
	kind: RequestKind;
	estimatedInputTokens?: number;
	estimatedOutputTokens?: number;
	/** Expected share of input served from prompt cache, 0..1. */
	cacheHitFraction?: number;
	needs?: CapabilitySet;
	/** Models requested-but-outside-policy are ignored; policy is the ceiling. */
	requested?: ModelRef;
};

export type RouteDecision = {
	provider: string;
	id: string;
	tier: number;
	/** Why this model won (stable tokens for tests + logs). */
	reason: string;
	/** Estimated cost in USD from the catalog prices used. */
	estCost?: number;
	/** True when the price catalog used was past its TTL. */
	stale?: boolean;
	/** True when the request was NOT free-preferred because of a cooldown. */
	fallbackFromFree?: ModelRef;
};

/** Catalog price entry (per-token, matching pi-ai ModelCost). */
export type CatalogPrice = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** When the entry was fetched; absent = declared (never network-priced). */
	fetchedAt?: number;
};

/** What the catalog knows about a model beyond its price. */
export type CatalogEntry = {
	price: CatalogPrice;
	/** Declared capabilities; absent fields are UNFILTERED (assume yes) — only a declared `false` disqualifies. */
	capabilities?: CapabilitySet;
	/** Model context window; requests above it never route to this model. */
	contextWindow?: number;
};

/** Read-only catalog lookup: `undefined` = unknown model (not routable). */
export type PriceCatalog = (ref: ModelRef) => CatalogEntry | undefined;

/** Cooldown query: epoch ms until which a model is skipped, 0 = available. */
export type CooldownMap = (ref: ModelRef) => number;

const isModelRef = (v: unknown): v is ModelRef =>
	typeof v === "object" && v !== null &&
	typeof (v as ModelRef).provider === "string" &&
	/^[a-z0-9-]{1,64}$/.test((v as ModelRef).provider) &&
	typeof (v as ModelRef).id === "string" &&
	(v as ModelRef).id.length > 0 && (v as ModelRef).id.length <= 200;

/**
 * Parse a RoutingPolicy, failing closed (undefined) on any malformation —
 * mirrors CLOUD_CLASSIFIER_CONFIG's parser contract. Empty tiers → undefined
 * (a policy with no tiers cannot route).
 */
export function parseRoutingPolicy(json: string | undefined): RoutingPolicy | undefined {
	if (json === undefined || json.trim().length === 0) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(json);
	} catch {
		return undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	const obj = value as Record<string, unknown>;
	if (!Array.isArray(obj.tiers) || obj.tiers.length === 0) return undefined;
	const tiers: RouteTier[] = [];
	for (const raw of obj.tiers) {
		if (typeof raw !== "object" || raw === null) return undefined;
		const t = raw as Record<string, unknown>;
		if (typeof t.tier !== "number" || !Number.isInteger(t.tier) || t.tier < 0) return undefined;
		if (!Array.isArray(t.models) || t.models.length === 0 || !t.models.every(isModelRef)) return undefined;
		if (t.minContextWindow !== undefined && (typeof t.minContextWindow !== "number" || t.minContextWindow <= 0)) return undefined;
		if (t.excludeFreePreference !== undefined &&
			(!Array.isArray(t.excludeFreePreference) || !t.excludeFreePreference.every((s) => typeof s === "string"))) return undefined;
		tiers.push({
			tier: t.tier,
			models: t.models.map((m) => ({ provider: m.provider, id: m.id })),
			...(typeof t.minContextWindow === "number" ? { minContextWindow: t.minContextWindow } : {}),
			...(Array.isArray(t.excludeFreePreference) ? { excludeFreePreference: t.excludeFreePreference as string[] } : {}),
		});
	}
	if (new Set(tiers.map((t) => t.tier)).size !== tiers.length) return undefined;
	const policy: RoutingPolicy = { tiers: tiers.sort((a, b) => a.tier - b.tier) };
	if (obj.defaultTier !== undefined) {
		if (typeof obj.defaultTier !== "number" || !Number.isInteger(obj.defaultTier)) return undefined;
		if (!tiers.some((t) => t.tier === obj.defaultTier)) return undefined;
		policy.defaultTier = obj.defaultTier;
	}
	if (obj.perKind !== undefined) {
		if (typeof obj.perKind !== "object" || obj.perKind === null) return undefined;
		const perKind: Record<string, number | { tier: number; model?: ModelRef }> = {};
		for (const [kind, pin] of Object.entries(obj.perKind)) {
			if (typeof pin === "number") {
				if (!Number.isInteger(pin) || !tiers.some((t) => t.tier === pin)) return undefined;
				perKind[kind] = pin;
			} else if (typeof pin === "object" && pin !== null) {
				const p = pin as Record<string, unknown>;
				if (typeof p.tier !== "number" || !tiers.some((t) => t.tier === p.tier)) return undefined;
				if (p.model !== undefined && !isModelRef(p.model)) return undefined;
				perKind[kind] = { tier: p.tier, ...(isModelRef(p.model) ? { model: p.model } : {}) };
			} else return undefined;
		}
		policy.perKind = perKind;
	}
	if (obj.stickyCacheWindowMs !== undefined) {
		if (typeof obj.stickyCacheWindowMs !== "number" || obj.stickyCacheWindowMs < 0) return undefined;
		policy.stickyCacheWindowMs = obj.stickyCacheWindowMs;
	}
	if (obj.minTierAboveTokens !== undefined) {
		if (typeof obj.minTierAboveTokens !== "object" || obj.minTierAboveTokens === null) return undefined;
		const m = obj.minTierAboveTokens as Record<string, unknown>;
		if (typeof m.tokens !== "number" || typeof m.tier !== "number" || !tiers.some((t) => t.tier === m.tier)) return undefined;
		policy.minTierAboveTokens = { tokens: m.tokens, tier: m.tier };
	}
	return policy;
}

/** The tier a request kind resolves to (perKind pin → requested tier → default), or undefined when unpinnable. */
export function tierForRequest(
	policy: RoutingPolicy,
	request: RouteRequest,
): { tier: number; pinnedModel?: ModelRef } | undefined {
	const pin = policy.perKind?.[request.kind];
	if (typeof pin === "number") return { tier: pin };
	if (pin && typeof pin === "object") return { tier: pin.tier, pinnedModel: pin.model };
	if (request.requested) {
		const tier = policy.tiers.find((t) =>
			t.models.some((m) => m.provider === request.requested!.provider && m.id === request.requested!.id)
		);
		if (tier) return { tier: tier.tier };
	}
	if (policy.defaultTier !== undefined) return { tier: policy.defaultTier };
	return undefined;
}
