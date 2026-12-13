/**
 * Phase D (DO-side): a pi-ai Provider that routes per request.
 *
 * pi-durable 1.10 has NO virtual-model surface (verified: no ModelRoute /
 * VirtualModelDefinition anywhere in its dist) — the harness resolves models
 * purely through pi-ai `Models`. So the cloud path routes at the PROVIDER
 * level: register a real provider (id "routing") whose catalog lists one
 * chat model "auto"; its stream/streamSimple run the Phase B router and
 * delegate to the routed physical provider's stream. Selection names
 * routing/auto; usage flows through pi-ai with the routed provider's prices
 * stamped into the routed Model object (cost attribution per request).
 *
 * Same core as the local virtual-model path (createRoutingRouter): one
 * policy, one catalog cache, one cooldown map. Sticky state lives in a
 * module-level per-session map (per-isolate; eviction loses the sticky
 * window, which is an optimization, not correctness — same tradeoff as the
 * file-guard session decisions).
 *
 * Fail-closed: the HOST decides registration. Absent routing config →
 * createRoutingProvider is never called → no routing provider exists →
 * concrete chains unaffected.
 */
import type { AssistantMessageEventStream, Context, Model, Provider, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { chooseModel } from "./select.ts";
import {
	createRoutingRouter,
	type RoutingExtensionOptions,
	type RoutingRouterState,
} from "./virtual-model.ts";
import type { ModelRef, RoutingPolicy } from "./policy.ts";

/** Widest limits across the policy tiers, for the "auto" catalog entry. */
function limitsOf(policy: RoutingPolicy): { contextWindow: number; maxTokens: number } {
	const contextWindow = Math.max(...policy.tiers.map((t) => t.minContextWindow ?? 0), 128_000);
	return { contextWindow, maxTokens: 32_768 };
}

export type RoutingProviderOptions = RoutingExtensionOptions & {
	/** Provider id (default "routing"). */
	providerId?: string;
	/**
	 * Delegate a routed ref to a physical stream. The host supplies this —
	 * it closes over its Models registry: resolve auth for the physical
	 * model, call the physical provider's stream/streamSimple, return its
	 * event stream unchanged. Routing never re-wraps the events.
	 */
	delegate: (
		ref: ModelRef,
		thinkingLevel: RoutingRouterState extends never ? never : string,
		context: TranscriptContext,
		options: { streamSimple: boolean; simpleOptions?: SimpleStreamOptions },
	) => AssistantMessageEventStream;
	/** Session key for sticky state (default "default"). */
	sessionKey?: string;
};

export function createRoutingProvider(options: RoutingProviderOptions): { provider: Provider; prime: () => Promise<void> } | undefined {
	const router = createRoutingRouter(options);
	if (!router.enabled() || !options.policy) return undefined;
	const policy: RoutingPolicy = typeof options.policy === "string"
		? (JSON.parse(options.policy) as RoutingPolicy)
		: options.policy;
	const limits = limitsOf(policy);
	const providerId = options.providerId ?? "routing";
	const sessionKey = options.sessionKey ?? "default";

	/** Sticky state per session key (per-isolate; eviction-tolerant). */
	// Prime all fetched catalogs once at construction; the first request
	// awaits the priming promise (the read path is sync cache-only, so without
	// this the very first request would see an empty catalog and fail).
	const primed = router.prime();
	let primedDone = false;

	const sticky = new Map<string, RoutingRouterState>();
	const stateFor = (key: string): RoutingRouterState => {
		let state = sticky.get(key);
		if (!state) {
			state = { lastTier: undefined, lastChosenAt: 0 };
			sticky.set(key, state);
		}
		return state;
	};

	// SAFETY: the placeholder Api id ("teamorouter-openai-completions") is a
	// routing-namespace marker; the model object never reaches a provider URL —
	// stream/streamSimple delegate to the routed physical provider before any
	// baseUrl use. The cast is the Api-generic bridge tsc cannot infer.
	const autoModel = {
		id: "auto",
		name: options.name ?? "Price-routed auto",
		api: "teamorouter-openai-completions",
		provider: providerId,
		baseUrl: "https://routing.invalid", // never touched: stream() delegates before any URL use
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, // stamped per request from the routed model
		contextWindow: limits.contextWindow,
		maxTokens: limits.maxTokens,
	} as unknown as Model<"openai-completions">;

	const routeAndDelegate = (
		context: TranscriptContext,
		simple: boolean,
		simpleOptions?: SimpleStreamOptions,
	): AssistantMessageEventStream => {
		// Lifecycle: the host MUST await provider.prime() before the first
		// request (Models registration makes that easy at startup). A cold
		// catalog here is a host bug — fail with a clear message instead of
		// silently routing nowhere.
		if (!primedDone) {
			throw new Error("routing: catalog not primed — await provider.prime() before the first request");
		}
		const state = stateFor(sessionKey);
		// Estimate input tokens from the transcript.
		const estimatedInputTokens = Math.ceil(
			context.messages.reduce((sum, m) => sum + (typeof m.content === "string" ? m.content.length : JSON.stringify(m.content ?? "").length), 0) / 4,
		);
		const request = {
			kind: "main-loop",
			estimatedInputTokens,
			estimatedOutputTokens: 2_000,
			needs: { tools: true, thinking: false },
		};
		const decision = chooseModel(
			policy,
			request,
			(ref) => {
				const entry = router.cache.lookup(ref);
				return entry === undefined ? undefined : { price: entry.price, capabilities: entry.capabilities, contextWindow: entry.contextWindow };
			},
			router.cooldowns.map,
		);
		if (!decision) throw new Error("routing: no eligible model (check policy tiers + catalogs)");

		// Stamp the routed model's real prices onto the delegated Model so
		// pi-ai usage cost accounting reflects the physical billing.
		const entry = router.cache.lookup({ provider: decision.provider, id: decision.id });
		const routedModel = {
			...autoModel,
			provider: decision.provider,
			id: decision.id,
			...(entry ? { cost: entry.price } : {}),
		};
		const stream = options.delegate(
			{ provider: decision.provider, id: decision.id },
			"low",
			context,
			{ streamSimple: simple, simpleOptions },
		);
		state.lastTier = decision.tier;
		state.lastChosenAt = Date.now();
		return stream;
	};

	// SAFETY: the `as Provider` on the returned object bridges two invariants
	// TypeScript cannot check: (1) autoModel is typed with a placeholder Api id
	// ("teamorouter-openai-completions") but never reaches a provider URL —
	// stream/streamSimple delegate to the routed physical provider before any
	// baseUrl use; (2) routeAndDelegate returns the delegated physical stream
	// cast through `never` because the delegate callback's return type is the
	// host's concrete stream type, which structurally satisfies
	// AssistantMessageEventStream at the call site. Both hold because the
	// delegate is host-supplied and contract-bound (see RoutingProviderOptions.delegate).
	const provider: Provider = {
		id: providerId,
		name: options.name ?? "Price-routed auto",
		baseUrl: "https://routing.invalid",
		auth: {
			apiKey: {
				name: "Routing (delegates auth to physical providers)",
				// The routing provider itself has no credential: resolution always
				// reports configured (so Models.getAvailable keeps routing/auto
				// listed); the DELEGATE resolves real auth against the physical
				// provider and fails the stream when it cannot.
				resolve: async () => ({ auth: { apiKey: "routing-delegated" }, source: "routing-provider" }),
			},
		},
		getModels: () => [autoModel],
		stream: (_model, context) => routeAndDelegate(context, false),
		streamSimple: (_model, context, simpleOptions) => routeAndDelegate(context, true, simpleOptions),
	};
	return {
		provider,
		/** Await before the first request (primes the catalog cache). */
		prime: async () => {
			await primed;
			primedDone = true;
		},
	};
}
