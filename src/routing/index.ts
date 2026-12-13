/**
 * Routing core entrypoint (Phase B). Exports the policy types + fail-closed
 * parser, the price-driven chooser, the TTL catalog cache, and the cooldown
 * map. No host integration here: callers inject a PriceCatalog, a CooldownMap,
 * and a request; the chooser never fetches and never touches a registry.
 */
export {
	parseRoutingPolicy,
	tierForRequest,
	type CapabilitySet,
	type CatalogEntry,
	type CatalogPrice,
	type CooldownMap,
	type ModelRef,
	type PriceCatalog,
	type RequestKind,
	type RouteDecision,
	type RouteRequest,
	type RouteTier,
	type RoutingPolicy,
} from "./policy.ts";
export { chooseModel, effectivePrice, freeFallthroughCooldown, type ChooseModelOptions } from "./select.ts";
export { createCatalogCache, type CatalogCacheOptions, type CatalogFetch } from "./catalog.ts";
export { fetchTeamoRouterCatalog } from "./teamorouter-catalog.ts";
export { createCooldownMap, createFailureCounter, type CooldownCause, type CooldownDurationsMs } from "./cooldowns.ts";
export { createRoutingRouter, installRoutingVirtualModel, type RoutingExtensionOptions, type RoutingRouterState } from "./virtual-model.ts";
export { createRoutingProvider, type RoutingProviderOptions } from "./routing-provider.ts";
