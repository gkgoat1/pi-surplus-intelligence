/**
 * Catalog adapter: TeamoRouter's unauthenticated pricing endpoint
 * (GET /v1/models/pricing) as a Phase B CatalogFetch — exact per-1M prices
 * (already dollars per million, matching pi-ai ModelCost) plus official
 * list_cost for savings accounting. The routing core reads ONLY through the
 * TTL cache; this module is the fetch that refreshes it.
 *
 * Capabilities from the pricing row: vision from input_modalities; the
 * catalog has no reasoning/thinking fields, so they stay unfiltered (absent
 * = assume yes). Context window rides the row.
 */
import type { CatalogEntry, CatalogPrice, ModelRef } from "./policy.ts";
import { fetchCatalogEntries, mapGatewayModel } from "../models.ts";
import { TEAMOROUTER } from "../constants.ts";

type PricingRow = Record<string, unknown>;

function rowToEntry(row: PricingRow): (ModelRef & { entry: CatalogEntry }) | undefined {
	const mapped = mapGatewayModel(row, TEAMOROUTER);
	if (!mapped || typeof mapped.id !== "string" || mapped.id.length === 0) return undefined;
	const price: CatalogPrice = {
		input: Number(mapped.cost?.input ?? 0),
		output: Number(mapped.cost?.output ?? 0),
		cacheRead: Number(mapped.cost?.cacheRead ?? 0),
		cacheWrite: Number(mapped.cost?.cacheWrite ?? 0),
	};
	const capabilities = {
		// The pricing row marks vision only; reasoning/thinking are unfiltered.
		...(Array.isArray(row.input_modalities) && !(row.input_modalities as string[]).includes("image")
			? { vision: false }
			: {}),
	};
	return {
		provider: TEAMOROUTER.id,
		id: mapped.id,
		entry: {
			price,
			...(Object.keys(capabilities).length > 0 ? { capabilities } : {}),
			contextWindow: typeof mapped.contextWindow === "number" ? mapped.contextWindow : undefined,
		},
	};
}

/**
 * Fetch TeamoRouter's full pricing catalog as routing entries. Throws on
 * network failure (the cache keeps last-known rows and marks them stale).
 */
export async function fetchTeamoRouterCatalog(): Promise<Array<ModelRef & { entry: CatalogEntry }>> {
	const rows = await fetchCatalogEntries(TEAMOROUTER) as PricingRow[];
	const out: Array<ModelRef & { entry: CatalogEntry }> = [];
	for (const row of rows) {
		const entry = rowToEntry(row);
		if (entry) out.push(entry);
	}
	return out;
}
