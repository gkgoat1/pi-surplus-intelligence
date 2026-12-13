/**
 * Price selection (Phase B). Deterministic, catalog-driven: every price read
 * goes through the injected PriceCatalog (TTL-cached by catalog.ts); this
 * module never fetches.
 *
 * Selection order (plan: price-routing-and-teamorouter.md, "Selection
 * algorithm"):
 *   1. resolve the request's tier (perKind pin → requested → default)
 *   2. capability + context-window filter within the tier
 *   3. cooldown filter (cooldowns consulted before every ranking)
 *   4. rank: effective per-request price, free-first with paid fallthrough
 *   5. on a fully-priced-out tier, descend to cheaper tiers
 */
import { tierForRequest, type CatalogPrice, type CooldownMap, type PriceCatalog, type RouteDecision, type RouteRequest, type RoutingPolicy } from "./policy.ts";

const FREE_EPSILON = 1e-9;

export type ChooseModelOptions = {
	/** Epoch ms now (injectable for tests). */
	now?: number;
};

/** Effective price for one request against one price entry (USD). */
export function effectivePrice(
	price: CatalogPrice,
	request: Pick<RouteRequest, "estimatedInputTokens" | "estimatedOutputTokens" | "cacheHitFraction">,
): number {
	const inputTokens = Math.max(0, request.estimatedInputTokens ?? 0);
	const outputTokens = Math.max(0, request.estimatedOutputTokens ?? 0);
	const cached = Math.min(1, Math.max(0, request.cacheHitFraction ?? 0));
	const cachedTokens = inputTokens * cached;
	const freshTokens = inputTokens - cachedTokens;
	return (
		freshTokens * price.input +
		cachedTokens * price.cacheRead +
		outputTokens * price.output
	);
}

const isFree = (price: CatalogPrice): boolean =>
	price.input <= FREE_EPSILON && price.output <= FREE_EPSILON && price.cacheRead <= FREE_EPSILON;

/** Rank one tier's candidates. Returns [] when nothing is eligible. */
function rankTier(
	policy: RoutingPolicy,
	request: RouteRequest,
	tier: number,
	catalog: PriceCatalog,
	cooldowns: CooldownMap,
	now: number,
): Array<{ ref: { provider: string; id: string }; price?: CatalogPrice; cost: number | undefined }> {
	const tierDef = policy.tiers.find((t) => t.tier === tier);
	if (!tierDef) return [];
	const needs = request.needs ?? {};
	const ranked: Array<{ ref: { provider: string; id: string }; price?: CatalogPrice; cost: number | undefined }> = [];
	for (const ref of tierDef.models) {
		const until = cooldowns(ref);
		if (until > now) continue;
		const entry = catalog(ref);
		if (entry === undefined) continue; // unpriced models are unroutable by design
		// Capability filter: only a DECLARED false disqualifies (absent = assume yes).
		const caps = entry.capabilities;
		if (needs.tools && caps?.tools === false) continue;
		if (needs.vision && caps?.vision === false) continue;
		if (needs.thinking && caps?.thinking === false) continue;
		// Context-window filter: requests above the window never route here.
		if (entry.contextWindow !== undefined && (request.estimatedInputTokens ?? 0) + (request.estimatedOutputTokens ?? 0) > entry.contextWindow) {
			continue;
		}
		ranked.push({ ref, price: entry.price, cost: effectivePrice(entry.price, request) });
	}
	return ranked;
}

/**
 * Choose a model. Fails closed: undefined when no tier/candidate is eligible.
 * `reason` names the winning rule; `estCost` is the catalog estimate used.
 */
export function chooseModel(
	policy: RoutingPolicy,
	request: RouteRequest,
	catalog: PriceCatalog,
	cooldowns: CooldownMap,
	options: ChooseModelOptions = {},
): RouteDecision | undefined {
	const now = options.now ?? Date.now();
	const resolved = tierForRequest(policy, request);
	if (!resolved) return undefined;

	// Tier numbers increase downward in quality (0 = best, N = cheapest).
	// The pin (perKind / requested / default) is the TARGET tier — cheap work
	// stays cheap; the router only moves BETTER (lower number) when the target
	// tier cannot serve the request (cooldown / capability / context window).
	// It never moves worse than the pin: the pin is the operator's quality
	// ceiling AND cost target. minTierAboveTokens tightens the pin upward for
	// huge contexts (cheap models with small windows can't serve them).
	const target = resolved.tier;
	let floorQuality = target; // lowest quality (highest number) allowed
	if (policy.minTierAboveTokens && (request.estimatedInputTokens ?? 0) > policy.minTierAboveTokens.tokens) {
		// Huge context: never route worse than this tier, even if pinned there.
		floorQuality = Math.min(floorQuality, policy.minTierAboveTokens.tier);
	}

	// Walk from the BEST tier down to the floor quality, best-first. The
	// target tier and every tier better than it are eligible; nothing worse.
	for (const tierDef of policy.tiers.filter((t) => t.tier <= floorQuality).sort((a, b) => b.tier - a.tier)) {
		const candidates = rankTier(policy, request, tierDef.tier, catalog, cooldowns, now);
		if (candidates.length === 0) continue;
		const stale = candidates.some((c) => c.price?.fetchedAt !== undefined);
		// Free-first: zero-price candidates win unless exempted. An exempted
		// free model is excluded from ordinary selection entirely — it stays as
		// a LAST-RESORT candidate picked up below when nothing else qualifies.
		const freeExempt = new Set(tierDef.excludeFreePreference ?? []);
		const lastResort = candidates.filter((c) => isFree(c.price!) && freeExempt.has(c.ref.id));
		const ordinary = candidates.filter((c) => !isFree(c.price!) || !freeExempt.has(c.ref.id));

		const free = ordinary
			.filter((c) => isFree(c.price!))
			.sort((a, b) => (a.cost ?? 0) - (b.cost ?? 0));
		if (free.length > 0) {
			const win = free[0]!;
			return {
				provider: win.ref.provider,
				id: win.ref.id,
				tier: tierDef.tier,
				reason: "free-preferred",
				estCost: 0,
				stale,
			};
		}

		const priced = ordinary
			.filter((c) => !isFree(c.price!))
			.sort((a, b) => a.cost! - b.cost!);
		if (priced.length === 0) {
			// Nothing ordinary qualified: last resort is an exempted free model
			// (documented availability, degraded quality) or nothing.
			if (lastResort.length === 0) continue;
			const win = lastResort.sort((a, b) => (a.cost ?? 0) - (b.cost ?? 0))[0]!;
			return {
				provider: win.ref.provider,
				id: win.ref.id,
				tier: tierDef.tier,
				reason: "last-resort-free",
				estCost: 0,
				stale,
			};
		}
		const win = priced[0]!;
		return {
			provider: win.ref.provider,
			id: win.ref.id,
			tier: tierDef.tier,
			reason: resolved.pinnedModel ? "pinned" : "cheapest-in-tier",
			estCost: win.cost,
			stale,
			...(resolved.pinnedModel ? { fallbackFromFree: undefined } : {}),
		};
	}
	return undefined;
}

/**
 * Post-flight: record a fallthrough from a free model that failed with a
 * rate-limit/timeout. Returns the cooldown duration to apply (epoch-ms until).
 * Same per-cause shape as the OM cooldowns; SHORT for rate limits so a
 * saturated free tier recovers quickly.
 */
export function freeFallthroughCooldown(now: number, failuresInRow: number): number {
	const attempts = Math.max(1, failuresInRow);
	// 30s, 2m, 8m — capped, rate limits recover.
	const backoffMs = Math.min(30_000 * 4 ** (attempts - 1), 8 * 60_000);
	return now + backoffMs;
}
