// Tool path discovery on the session's ExecutionEnv (PATH lookup + workspace .cyber/tool-paths.json overrides).

import { posix } from "node:path";
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { readJsonEnv, writeJsonEnv } from "./env-fs.ts";

async function whichOnEnv(env: ExecutionEnv, bin: string, context: Context): Promise<string> {
	let out = "";
	const res = await env.exec(
		`command -v ${bin.replace(/[^a-zA-Z0-9._-]/g, "")} 2>/dev/null`,
		{
			timeout: 15,
			onOutput: (chunk) => {
				out += chunk;
			},
		},
		context,
	);
	if (!res.ok || res.value.exitCode !== 0) return "";
	return out.trim().split(/\r?\n/)[0]?.trim() ?? "";
}

export function workspaceToolPathsFile(workspaceDir: string): string {
	return posix.join(workspaceDir, ".cyber", "tool-paths.json");
}

export async function resolveToolPathsEnv(
	env: ExecutionEnv,
	workspaceDir: string,
	context: Context,
	extra?: Record<string, string>,
): Promise<Record<string, string>> {
	const overrides = await readJsonEnv<Record<string, unknown>>(env, workspaceToolPathsFile(workspaceDir), {}, context);
	const paths: Record<string, string> = {};
	const clean = (obj: Record<string, unknown>) => {
		for (const [k, v] of Object.entries(obj)) {
			if (typeof v === "string" && v.trim()) paths[k] = v.trim();
		}
	};
	const probe = async (key: string, bin: string) => {
		if (paths[key]) return;
		const p = await whichOnEnv(env, bin, context);
		if (p) paths[key] = p;
	};
	await Promise.all([probe("uv", "uv"), probe("uvx", "uvx"), probe("javaBin", "java"), probe("rizinBin", "rizin")]);
	if (!paths.uvx && paths.uv) paths.uvx = posix.join(posix.dirname(paths.uv), "uvx");
	if (paths.rizinBin && !paths.binDir) paths.binDir = posix.dirname(paths.rizinBin);
	if (paths.javaBin && !paths.javaHome) {
		let realJava = paths.javaBin;
		try {
			let target = "";
			const res = await env.exec(
				`readlink -f '${realJava.replace(/'/g, "")}' 2>/dev/null || echo '${realJava.replace(/'/g, "")}'`,
				{
					timeout: 10,
					onOutput: (c) => {
						target += c;
					},
				},
				context,
			);
			if (res.ok && target.trim()) realJava = target.trim();
		} catch {
			// use bin path as-is
		}
		paths.javaHome = posix.dirname(posix.dirname(realJava));
	}
	// Workspace file overrides PATH probes; inline arguments win last.
	clean(overrides);
	if (extra) clean(extra);
	return paths;
}

export async function writeToolPathOverrideEnv(
	env: ExecutionEnv,
	workspaceDir: string,
	patch: Record<string, string>,
	context: Context,
): Promise<string> {
	const existing = await readJsonEnv<Record<string, unknown>>(env, workspaceToolPathsFile(workspaceDir), {}, context);
	const next = { ...existing };
	for (const [k, v] of Object.entries(patch)) {
		if (v.trim()) next[k] = v.trim();
		else delete next[k];
	}
	await writeJsonEnv(env, workspaceToolPathsFile(workspaceDir), next, context);
	return workspaceToolPathsFile(workspaceDir);
}
