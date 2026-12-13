/**
 * Per-cause cooldown map (Phase B) — same shape as pi-blackhole's OM
 * cooldowns: each model carries a cause → epoch-ms-until map, and a shorter
 * cooldown never cuts a longer one. select.ts consults this before ranking.
 */
import type { CooldownMap, ModelRef } from "./policy.ts";

export type CooldownCause = "rate_limit" | "timeout" | "hard_failure";

export type CooldownDurationsMs = {
	/** Default: rate_limit 30s (free tiers recover fast), timeout 60s, hard_failure 10m. */
	rate_limit?: number;
	timeout?: number;
	hard_failure?: number;
};

const DEFAULTS: Required<CooldownDurationsMs> = {
	rate_limit: 30_000,
	timeout: 60_000,
	hard_failure: 10 * 60_000,
};

export function createCooldownMap(durations: CooldownDurationsMs = {}, now: () => number = () => Date.now()) {
	const limits = { ...DEFAULTS, ...durations };
	/** "provider/id" → (cause → until epoch ms). */
	const store = new Map<string, Map<CooldownCause, number>>();

	const key = (ref: ModelRef) => `${ref.provider}/${ref.id}`;

	const record = (ref: ModelRef, cause: CooldownCause, failuresInRow = 1): number => {
		const base = limits[cause];
		// Repeated failures in a row back off (×4 per repeat, capped ×64).
		const ms = Math.min(base * 4 ** Math.max(0, failuresInRow - 1), base * 64);
		const until = now() + ms;
		const entry = store.get(key(ref)) ?? new Map<CooldownCause, number>();
		const current = entry.get(cause) ?? 0;
		// A shorter cooldown never cuts a longer one (blackhole rule).
		entry.set(cause, Math.max(current, until));
		store.set(key(ref), entry);
		return entry.get(cause)!;
	};

	const clear = (ref: ModelRef, cause?: CooldownCause): void => {
		const entry = store.get(key(ref));
		if (!entry) return;
		if (cause === undefined) store.delete(key(ref));
		else entry.delete(cause);
	};

	const map: CooldownMap = (ref) => {
		const entry = store.get(key(ref));
		if (!entry || entry.size === 0) return 0;
		let until = 0;
		for (const value of entry.values()) until = Math.max(until, value);
		return until > now() ? until : 0;
	};

	return { map, record, clear, failures: (ref: ModelRef, cause: CooldownCause) => 0 /* tracked by caller */ };
}

/** Count consecutive failures per model+cause (caller-owned; feeds backoff). */
export function createFailureCounter() {
	const counts = new Map<string, number>();
	return {
		count: (ref: ModelRef, cause: CooldownCause) => counts.get(`${ref.provider}/${ref.id}#${cause}`) ?? 0,
		bump: (ref: ModelRef, cause: CooldownCause) => {
			const k = `${ref.provider}/${ref.id}#${cause}`;
			const next = (counts.get(k) ?? 0) + 1;
			counts.set(k, next);
			return next;
		},
		reset: (ref: ModelRef, cause: CooldownCause) => counts.delete(`${ref.provider}/${ref.id}#${cause}`),
	};
}
