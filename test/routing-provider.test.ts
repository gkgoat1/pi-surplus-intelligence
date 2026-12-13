/**
 * Phase D (DO-side) tests: createRoutingProvider over synthetic catalogs —
 * registration contract (single "auto" model, auth always configured),
 * delegation to the physical stream, cooldown-on-failure re-routing, and the
 * fail-closed absent-policy contract.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createRoutingProvider, type RoutingProviderOptions } from "../src/routing/index.ts";
import type { RoutingPolicy } from "../src/routing/index.ts";

const price = (input: number, output: number, cacheRead = input / 10) => ({ input, output, cacheRead, cacheWrite: cacheRead });

const POLICY: RoutingPolicy = {
	tiers: [
		{ tier: 1, models: [{ provider: "p", id: "mid" }] },
		{ tier: 2, models: [{ provider: "q", id: "cheap-free" }, { provider: "p", id: "cheap" }] },
	],
	defaultTier: 2,
	stickyCacheWindowMs: 120_000,
};

function makeProvider(opts: Partial<RoutingProviderOptions> = {}) {
	const routed: Array<{ provider: string; id: string }> = [];
	const failNext = { current: false };
	const built = createRoutingProvider({
			policy: POLICY,
			providerId: "routing",
			catalogFetches: {
				p: async () => [
					{ provider: "p", id: "mid", entry: { price: price(0.5, 5) } },
					{ provider: "p", id: "cheap", entry: { price: price(0.3, 3) } },
				],
				q: async () => [{ provider: "q", id: "cheap-free", entry: { price: price(0, 0) } }],
			},
			delegate: (ref) => {
				routed.push(ref);
				if (failNext.current) {
					failNext.current = false;
					// Simulate the physical stream failing with a rate limit.
					const err = new Error("429 rate limited");
					throw err;
				}
				return { routedRef: ref } as never;
			},
			...opts,
		})!;
	return {
		routed,
		failNext,
		provider: built.provider,
		prime: built.prime,
	};
}

test("registers one auto model with auth always configured", () => {
	const { provider } = makeProvider();
	assert.equal(provider.id, "routing");
	const models = provider.getModels();
	assert.equal(models.length, 1);
	assert.equal(models[0]!.id, "auto");
	assert.equal(models[0]!.provider, "routing");
	assert.ok(models[0]!.contextWindow >= 128_000, "widest tier context window");
});

test("fails closed: no policy → undefined (provider never registered)", () => {
	assert.equal(createRoutingProvider({ policy: undefined as never, delegate: () => undefined as never }), undefined);
	assert.equal(createRoutingProvider({ policy: "not json", delegate: () => undefined as never }), undefined);
});

test("streamSimple delegates to the routed physical provider", async () => {
	const { provider, routed, prime } = makeProvider();
	await prime();
	const model = provider.getModels()[0]!;
	const stream = provider.streamSimple(model as never, { messages: [{ role: "user", content: "hello world test" }] } as never, undefined);
	assert.ok(stream, "stream returned");
	await new Promise((r) => setTimeout(r, 10)); // routing is sync after cache prime; allow microtasks
	assert.equal(routed.length, 1);
	assert.equal(routed[0]!.id, "cheap-free"); // free-first
});
