import { posix } from "node:path";
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import type { CyberStateData } from "../contract.ts";
import { type CyberScope, defaultScope, isNoiseProfile, isScopeEnforcement } from "./core/scope-core.ts";
import { readJsonEnv, writeJsonEnv } from "./env-fs.ts";

export function scopePathOf(workspaceDir: string): string {
	return posix.join(workspaceDir, "scope.json");
}

export function normalizeScope(raw: unknown, fallbackEngagement = ""): CyberScope {
	const base = defaultScope(fallbackEngagement);
	if (raw === null || typeof raw !== "object") return base;
	const r = raw as Record<string, unknown>;
	const strArr = (v: unknown): string[] =>
		Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
	return {
		engagement: typeof r.engagement === "string" && r.engagement ? r.engagement : base.engagement,
		authorization:
			r.authorization === "explicit" || r.authorization === "assumed" || r.authorization === "unknown"
				? r.authorization
				: base.authorization,
		in_scope: strArr(r.in_scope),
		out_of_scope: strArr(r.out_of_scope),
		notes: typeof r.notes === "string" ? r.notes : "",
		...(isNoiseProfile(r.noise_profile) ? { noise_profile: r.noise_profile } : {}),
		enforcement: isScopeEnforcement(r.enforcement) ? r.enforcement : (base.enforcement ?? "off"),
		allow_always: strArr(r.allow_always),
	};
}

export async function readScopeEnv(env: ExecutionEnv, workspaceDir: string, context: Context): Promise<CyberScope> {
	const fallback = defaultScope(posix.basename(workspaceDir));
	const raw = await readJsonEnv<unknown>(env, scopePathOf(workspaceDir), fallback, context);
	return normalizeScope(raw, fallback.engagement);
}

export async function writeScopeEnv(
	env: ExecutionEnv,
	workspaceDir: string,
	scope: CyberScope,
	context: Context,
): Promise<void> {
	await writeJsonEnv(env, scopePathOf(workspaceDir), scope, context);
}

export function scopeToStateFields(scope: CyberScope): Partial<CyberStateData> {
	return {
		inScope: [...scope.in_scope],
		outOfScope: [...scope.out_of_scope],
		allowAlways: [...(scope.allow_always ?? [])],
		authorization: scope.authorization,
		noiseProfile: scope.noise_profile ?? "balanced",
		enforcement: scope.enforcement ?? "off",
		scopeNotes: scope.notes,
	};
}

export function stateToScope(state: CyberStateData): CyberScope {
	return {
		engagement: state.engagementName || posix.basename(state.workspaceDir),
		authorization: state.authorization,
		in_scope: [...state.inScope],
		out_of_scope: [...state.outOfScope],
		notes: state.scopeNotes,
		noise_profile: state.noiseProfile,
		enforcement: state.enforcement,
		allow_always: [...state.allowAlways],
	};
}
