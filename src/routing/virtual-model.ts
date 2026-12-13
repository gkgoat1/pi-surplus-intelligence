/**
 * Phase D: main-loop session routing as a PI VIRTUAL MODEL.
 *
 * `pi.registerVirtualModel()` (pi-coding-agent 1.10) registers a selectable
 * catalog entry that routes each request to a physical model. That is the
 * correct primitive for price-aware routing — far better than a
 * turn_end/setModel approach:
 *
 * - routing is PER REQUEST, by the harness, with retry/continuation/user/direct
 *   reasons available (a failed request re-routes on retry — cooldowns apply);
 * - router state persists on the session branch (`state`, JSON-serializable);
 * - the selection names the virtual model in the UI; assistant messages record
 *   the physical model actually used;
 * - no mid-turn setModel races, no cache-hostile switching: the route
 *   function runs before every provider request.
 *
 * Selection semantics (plan: docs/plans/price-routing-and-teamorouter.md):
 * - the virtual model is the CEILING: it routes to itself or cheaper tiers —
 *   never a dearer one, never up;
 * - sticky cache window: keep the previous physical model while warm
 *   (router state carries it across requests on the branch);
 * - failures: a `failed` route request (rate limit / timeout shape) records a
 *   cooldown for the physical model so the retry picks another candidate.
 *
 * Registered only when PI_ROUTING=true/1/yes AND a policy exists (fail-closed,
 * package invariant: installing must not change model selection by default).
 */
import type { ExtensionAPI, ModelRoute, ModelRouteRequest, VirtualModelDefinition } from "@earendil-works/pi-coding-agent";
import {
	chooseModel,
	createCatalogCache,
	createCooldownMap,
	createFailureCounter,
	parseRoutingPolicy,
	fetchTeamoRouterCatalog,
	type CatalogFetch,
	type ModelRef,
	type PriceCatalog,
	type RouteRequest,
	type RoutingPolicy,
} from "./index.ts";

export type RoutingRouterState = {
	/** Tier of the physical model used last (sticky window anchor). */
	lastTier: number | undefined;
	/** When the last routing decision happened (epoch ms) — sticky window. */
	lastChosenAt: number;
};

export type RoutingExtensionOptions = {
	/**
	 * Routing policy (parsed object or raw JSON string). The virtual model
	 * routes within this policy; its tiers define the ceiling semantics.
	 */
	policy: RoutingPolicy | string;
	/** Virtual model id (default "auto"). */
	id?: string;
	/** Provider the virtual model lists under (default the first surplus gateway). */
	provider?: string;
	/** Display name (default "Price-routed auto"). */
	name?: string;
	/**
	 * Catalog fetchers per provider id; TeamoRouter's is built in (its pricing
	 * endpoint needs no key). Others: pass a fetch for their catalogs.
	 */
	catalogFetches?: Record<string, CatalogFetch>;
	/** Cache TTL ms (default 300000). */
	catalogTtlMs?: number;
	/**
	 * Resolve a routed ref to the physical pi-ai Model object. Required for
	 * installRoutingVirtualModel (the ExtensionAPI carries the registry);
	 * createRoutingRouter alone works without it (the route returns refs).
	 */
	findModel?: (ref: ModelRef) => import("@earendil-works/pi-ai").Model<import("@earendil-works/pi-ai").Api> | undefined;
};

export function createRoutingRouter(options: RoutingExtensionOptions) {
	const policy = parsePolicyOption(options.policy);
	const id = options.id ?? "auto";
	const provider = options.provider ?? "surplus-intelligence";

	// The catalog cache: TeamoRouter's fetch is built in (unauthenticated);
	// other providers only refresh when a fetch is supplied.
	const fetches: Record<string, CatalogFetch> = {
		teamorouter: fetchTeamoRouterCatalog,
		...(options.catalogFetches ?? {}),
	};
	const cache = createCatalogCache(
		async (p) => {
			const fetch = fetches[p];
			if (!fetch) throw new Error(`no catalog fetch for provider ${p}`);
			return fetch(p);
		},
		{ ttlMs: options.catalogTtlMs },
	);
	const cooldowns = createCooldownMap();
	const failures = createFailureCounter();

	/** The read path into chooseModel: sync, cache-only. */
	const catalog: PriceCatalog = (ref) => cache.lookup(ref);

	const refOf = (model: { provider: string; id: string }): ModelRef => ({ provider: model.provider, id: model.id });

	/** Prime every provider catalog that has a fetcher (call at session start). */
	const prime = async (): Promise<void> => {
		await Promise.all(Object.keys(fetches).map((p) => cache.prime(p)));
	};

	/**
	 * The route function. Fails closed: routing errors leave the virtual model
	 * on the message (Pi surfaces the failure) rather than degrading silently.
	 */
	const route = async (request: ModelRouteRequest<RoutingRouterState>): Promise<ModelRoute<RoutingRouterState>> => {
		if (!policy) throw new Error("routing policy missing");

		// Estimate input tokens from the conversation (chars / 4 heuristic —
		// the pi-ai estimators live behind the harness, not here).
		const estimatedInputTokens = Math.ceil(
			request.messages.reduce((sum, m) => sum + (typeof m.content === "string" ? m.content.length : JSON.stringify(m.content ?? "").length), 0) / 4,
		);

		// Failed request → cooldown the failed physical model (rate limit /
		// timeout shapes re-route on the automatic retry).
		if (request.failed?.message) {
			const failedRef = refOf(request.failed.model);
			const cause = /rate|429|quota|capacity/i.test(request.failed.message.errorMessage ?? "") ? "rate_limit" : "hard_failure";
			const n = failures.bump(failedRef, cause);
			cooldowns.record(failedRef, cause, n);
		}

		const previous = request.previous ? refOf(request.previous.model) : undefined;
		const requested: RouteRequest = {
			kind: request.reason === "direct" ? "classifier" : "main-loop",
			estimatedInputTokens,
			estimatedOutputTokens: 2_000, // conservative main-loop estimate
			cacheHitFraction: undefined,
			needs: { tools: true, thinking: (request.thinkingLevel ?? "off") !== "off" },
			requested: request.model && !isVirtual(request.model) ? refOf(request.model) : previous,
		};

		const decision = chooseModel(policy, requested, catalog, cooldowns.map);
		if (!decision) throw new Error("no eligible routed model (check the policy tiers + catalogs)");

		// Sticky window: keep the previous physical model while warm, unless
		// it failed (already cooled above) or the decision is a tier change.
		const state: RoutingRouterState = request.state ?? { lastTier: undefined, lastChosenAt: 0 };
		const stickyMs = policy.stickyCacheWindowMs ?? 120_000;
		if (
			previous &&
			state.lastTier !== undefined &&
			Date.now() - state.lastChosenAt < stickyMs &&
			cooldowns.map(previous) === 0
		) {
			const model = findPhysical(previous);
			if (model) {
				return { model, thinkingLevel: request.thinkingLevel, state: request.state };
			}
		}

		const physical = findPhysical(decision);
		if (!physical) throw new Error(`routed model ${decision.provider}/${decision.id} not in the registry`);
		return {
			model: physical,
			thinkingLevel: request.thinkingLevel,
			state: { lastTier: decision.tier, lastChosenAt: Date.now() },
		};
	};

	/** Find the physical pi-ai model object for a routed ref. */
	function findPhysical(ref: ModelRef) {
		// The registry is the host's; the virtual-model route receives models
		// through the harness. This adapter takes the finder at construction.
		return options.findModel?.(ref) ?? undefined;
	}

	const isVirtual = (model: { provider: string; id: string }): boolean =>
		model.provider === provider && model.id === id;

	return { route, prime, cache, cooldowns, failures, enabled: () => policy !== undefined };
}

/** Parse a policy from options (object wins over JSON string). Fail-closed. */
function parsePolicyOption(policy: RoutingPolicy | string | undefined): RoutingPolicy | undefined {
	if (policy === undefined) return undefined;
	if (typeof policy === "string") return parseRoutingPolicy(policy);
	return parseRoutingPolicy(JSON.stringify(policy));
}

/** Install the virtual model on the Pi extension API (opt-in gated). */
export function installRoutingVirtualModel(pi: ExtensionAPI, options: RoutingExtensionOptions): void {
	const router = createRoutingRouter(options);
	if (!router.enabled()) return;
	const definition: VirtualModelDefinition<RoutingRouterState> = {
		provider: options.provider ?? "surplus-intelligence",
		id: options.id ?? "auto",
		name: options.name ?? "Price-routed auto",
		thinkingLevels: ["off", "minimal", "low", "medium", "high"],
		route: (request) => router.route(request),
	};
	pi.registerVirtualModel(definition as never);
	void router.prime();
}
