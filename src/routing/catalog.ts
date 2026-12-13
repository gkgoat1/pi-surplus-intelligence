/**
 * TTL price cache over per-provider catalog fetches (Phase B). All selection
 * reads go through this cache; fetches happen only on expiry, never per
 * request. Stale-on-error: a failed refresh keeps serving last-known prices
 * (marked stale by select.ts via fetchedAt); a never-fetched catalog yields
 * nothing, and callers fall back to declared tier order.
 */
import type { CatalogEntry, CatalogPrice, ModelRef, PriceCatalog } from "./policy.ts";

export type CatalogFetch = (provider: string) => Promise<Array<ModelRef & { entry: CatalogEntry }>>;

export type CatalogCacheOptions = {
	/** Cache lifetime ms. Default 300000 (5 min). */
	ttlMs?: number;
	/** Clock (injectable for tests). Default Date.now. */
	now?: () => number;
};

export function createCatalogCache(fetchCatalog: CatalogFetch, options: CatalogCacheOptions = {}) {
	const ttlMs = options.ttlMs ?? 300_000;
	const now = options.now ?? (() => Date.now());
	/** provider → (modelId → price) */
	const cache = new Map<string, Map<string, CatalogEntry>>();
	/** provider → in-flight refresh (dedup concurrent misses). */
	const refreshing = new Map<string, Promise<void>>();
	let lastError: unknown;

	const refresh = (provider: string): Promise<void> => {
		const existing = refreshing.get(provider);
		if (existing) return existing;
		const task = (async () => {
			try {
				const entries = await fetchCatalog(provider);
				const map = new Map<string, CatalogEntry>();
				for (const { id, entry } of entries) {
					const price: CatalogPrice = { ...entry.price, fetchedAt: now() };
					map.set(id, { ...entry, price });
				}
				// Replace wholesale: a full successful fetch supersedes stale rows.
				cache.set(provider, map);
			} catch (error) {
				// Keep last-known rows; record the error for diagnostics.
				lastError = error;
			} finally {
				refreshing.delete(provider);
			}
		})();
		refreshing.set(provider, task);
		return task;
	};

	/** The read path used by select.ts: sync, cache-only, TTL-checked. */
	const lookup: PriceCatalog = (ref) => {
		const rows = cache.get(ref.provider);
		const entry = rows?.get(ref.id);
		if (entry === undefined) {
			// Unknown: kick a background refresh (deduped) and miss this call.
			void refresh(ref.provider);
			return undefined;
		}
		if (now() - (entry.price.fetchedAt ?? 0) > ttlMs) void refresh(ref.provider);
		return entry; // expired rows still answer (stale) until replaced
	};

	return {
		lookup,
		/** Prime the cache for one provider (await in startup paths). */
		prime: (provider: string) => refresh(provider),
		/** Diagnostics: last fetch error, for status surfaces. */
		lastError: () => lastError,
	};
}
