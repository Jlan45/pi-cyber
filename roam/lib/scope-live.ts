// Live scope merging so enforcement / scope edits take effect immediately (GUI state, scope.json on disk, or workers).

import type { CyberScope } from "./core/scope-core.ts";

/**
 * Overlays fields from on-disk scope.json raw text onto `base` scope.
 * Returns `base` unchanged when text is null/empty/invalid JSON/non-object.
 */
export function mergeScopeOverride(base: CyberScope, rawJsonText: string | null): CyberScope {
	if (!rawJsonText || rawJsonText.trim() === "") return base;
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawJsonText);
	} catch {
		return base;
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return base;
	const rec = parsed as Record<string, unknown>;
	const has = (k: string) => Object.hasOwn(rec, k);
	const strArr = (v: unknown): string[] | null =>
		Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null;

	const merged: CyberScope = { ...base, in_scope: [...base.in_scope], out_of_scope: [...base.out_of_scope] };
	if (typeof rec.engagement === "string" && rec.engagement) merged.engagement = rec.engagement;
	if (rec.authorization === "explicit" || rec.authorization === "assumed" || rec.authorization === "unknown") {
		merged.authorization = rec.authorization;
	}
	if (has("in_scope")) {
		const v = strArr(rec.in_scope);
		if (v) merged.in_scope = [...v];
	}
	if (has("out_of_scope")) {
		const v = strArr(rec.out_of_scope);
		if (v) merged.out_of_scope = [...v];
	}
	if (typeof rec.notes === "string") merged.notes = rec.notes;
	if (rec.noise_profile === "quiet" || rec.noise_profile === "balanced" || rec.noise_profile === "aggressive") {
		merged.noise_profile = rec.noise_profile;
	}
	if (
		rec.enforcement === "off" ||
		rec.enforcement === "confirm" ||
		rec.enforcement === "block" ||
		rec.enforcement === "prompt-only"
	) {
		merged.enforcement = rec.enforcement;
	}
	if (has("allow_always")) {
		const v = strArr(rec.allow_always);
		if (v) merged.allow_always = [...v];
	}
	return merged;
}

/** Small TTL cache for raw file reads so per-tool hooks don't hit disk on every single call. */
export function createRawTextCache(
	ttlMs = 1500,
): (key: string, load: () => Promise<string | null>) => Promise<string | null> {
	const map = new Map<string, { text: string | null; at: number }>();
	return async (key, load) => {
		const now = Date.now();
		const hit = map.get(key);
		if (hit && now - hit.at < ttlMs) return hit.text;
		try {
			const text = await load();
			map.set(key, { text, at: now });
			if (map.size > 200) {
				for (const [k, v] of map) if (now - v.at > ttlMs * 20) map.delete(k);
			}
			return text;
		} catch {
			return null;
		}
	};
}
