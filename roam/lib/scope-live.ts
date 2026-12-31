// Live scope merging so enforcement / scope edits take effect immediately (GUI state, scope.json on disk, or workers).

import type { CyberScope } from "./core/scope-core.ts";
import { normalizeScope } from "./scope-io.ts";

/**
 * Overlays fields from on-disk scope.json raw text onto `base` scope.
 * Returns `base` unchanged when text is null/empty/invalid JSON/non-object.
 */
export function mergeScopeOverride(base: CyberScope, rawJsonText: string | null): CyberScope {
	if (!rawJsonText || rawJsonText.trim() === "") return base;
	try {
		const parsed: unknown = JSON.parse(rawJsonText);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return base;
		const disk = normalizeScope(parsed, base.engagement);
		return {
			...base,
			engagement: disk.engagement || base.engagement,
			authorization: disk.authorization,
			in_scope: [...disk.in_scope],
			out_of_scope: [...disk.out_of_scope],
			notes: disk.notes,
			...(disk.noise_profile ? { noise_profile: disk.noise_profile } : {}),
			...(disk.enforcement ? { enforcement: disk.enforcement } : {}),
			allow_always: [...(disk.allow_always ?? base.allow_always ?? [])],
		};
	} catch {
		return base;
	}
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
