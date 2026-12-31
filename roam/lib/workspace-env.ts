// Engagement workspace creation, target registration and mode-skill deployment on an ExecutionEnv.

import { posix } from "node:path";
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { formatLocalDateTag, sanitizeWorkspaceName } from "./core/path-utils.ts";
import { type CyberScope, defaultScope } from "./core/scope-core.ts";
import { type CyberManifest, parseCyberManifest } from "./core/workspace-model.ts";
import {
	copyIntoDirEnv,
	ensureDirEnv,
	existsEnv,
	readJsonEnv,
	resolveEnvPath,
	writeJsonEnv,
	writeTextEnv,
} from "./env-fs.ts";
import { SKILL_PENTEST_MD, SKILL_REVERSE_MD } from "./generated-assets.ts";
import { readScopeEnv, writeScopeEnv } from "./scope-io.ts";

const ALL_SUBDIRS = [
	"targets",
	"notes",
	"evidence",
	"evidence/raw",
	"reports",
	"pentest",
	"reverse",
	"attribution",
	"remediation",
	".cyber",
];

/** Classic Pi's Cyber settings file (src/shared/workspace.ts getCyberSettingsPath), relative to the agent home. */
const CYBER_SETTINGS_RELATIVE_PATH = ".pi/agent/pi-cyber/settings.json";

const homeCache = new WeakMap<ExecutionEnv, string>();

/** Home directory on the machine the ExecutionEnv belongs to (not the Pi server's home for SSH machines). */
export async function machineHome(env: ExecutionEnv, context: Context): Promise<string> {
	const cached = homeCache.get(env);
	if (cached) return cached;
	let home = env.cwd;
	const captured = await captureShell(env, 'printf %s "$HOME"', context);
	if (captured.trim()) home = captured.trim();
	homeCache.set(env, home);
	return home;
}

async function captureShell(env: ExecutionEnv, command: string, context: Context): Promise<string> {
	let text = "";
	const res = await env.exec(
		command,
		{
			timeout: 15,
			onOutput: (chunk) => {
				text += chunk;
			},
		},
		context,
	);
	if (!res.ok || res.value.exitCode !== 0) return "";
	return text;
}

export async function expandRemotePath(
	env: ExecutionEnv,
	raw: string,
	baseCwd: string,
	context: Context,
): Promise<string> {
	const trimmed = raw.trim().replace(/^(['"])(.*)\1$/, "$2");
	if (trimmed === "~") return machineHome(env, context);
	if (trimmed.startsWith("~/")) return posix.join(await machineHome(env, context), trimmed.slice(2));
	return posix.resolve(baseCwd, trimmed);
}

/**
 * Parent directory for a new engagement workspace when the caller gave none, with classic Pi's order
 * (src/shared/workspace.ts getCyberWorkspaceRoot): `PI_CYBER_ROOT` in the session machine's shell, then
 * `workspaceRoot` in ~/.pi/agent/pi-cyber/settings.json on that machine, then ~/cyber-workspaces there.
 * Relative values resolve against that machine's home, as classic Pi resolves them.
 */
export async function defaultWorkspaceRoot(env: ExecutionEnv, context: Context): Promise<string> {
	const home = await machineHome(env, context);
	const fromShell = (await captureShell(env, 'printf %s "$PI_CYBER_ROOT"', context)).trim();
	if (fromShell) return expandRemotePath(env, fromShell, home, context);
	try {
		const settings = await readJsonEnv<{ workspaceRoot?: unknown }>(
			env,
			posix.join(home, CYBER_SETTINGS_RELATIVE_PATH),
			{},
			context,
		);
		if (typeof settings.workspaceRoot === "string" && settings.workspaceRoot.trim()) {
			return expandRemotePath(env, settings.workspaceRoot, home, context);
		}
	} catch {
		// Unreadable settings fall back to the default, as classic Pi does.
	}
	return posix.join(home, "cyber-workspaces");
}

export interface EnsureWorkspaceInput {
	workspaceDir?: string;
	name?: string;
	mode?: "pentest" | "reverse" | "attribution" | "remediation" | "off";
	targetPath?: string;
	workspaceRoot?: string;
}

export interface EnsuredWorkspace {
	workspaceDir: string;
	engagementName: string;
	created: boolean;
	manifest: CyberManifest;
	scope: CyberScope;
	target?: CyberManifest["targets"][number];
}

export async function ensureEngagementWorkspace(
	env: ExecutionEnv,
	input: EnsureWorkspaceInput,
	context: Context,
): Promise<EnsuredWorkspace> {
	let workspaceDir = "";
	let created = false;
	if (input.workspaceDir?.trim()) {
		workspaceDir = await expandRemotePath(env, input.workspaceDir, env.cwd, context);
	} else if (input.mode && input.mode !== "off") {
		const root = input.workspaceRoot?.trim()
			? await expandRemotePath(env, input.workspaceRoot, env.cwd, context)
			: await defaultWorkspaceRoot(env, context);
		const safeName = sanitizeWorkspaceName(
			input.name?.trim() || input.targetPath?.split("/").filter(Boolean).pop() || "cyber",
		);
		const prefix = `${safeName}-${formatLocalDateTag()}`;
		let candidate = posix.join(root, prefix);
		let suffix = 2;
		while (await existsEnv(env, candidate, context)) {
			candidate = posix.join(root, `${prefix}-${suffix}`);
			suffix += 1;
		}
		workspaceDir = candidate;
		created = true;
	} else {
		throw new Error("请提供 workspace_dir 或 mode，以便创建 Cyber 工作区");
	}

	for (const sub of ALL_SUBDIRS) await ensureDirEnv(env, posix.join(workspaceDir, sub), context);

	const manifestPath = posix.join(workspaceDir, ".cyber", "manifest.json");
	let manifest = parseCyberManifest(await readJsonEnv<unknown>(env, manifestPath, null, context));
	if (!manifest) {
		created = true;
		manifest = {
			id: Math.random().toString(36).slice(2, 10),
			name: input.name?.trim() || sanitizeWorkspaceName(posix.basename(workspaceDir)),
			createdAt: new Date().toISOString(),
			activeMode: input.mode && input.mode !== "off" ? input.mode : null,
			targets: [],
		};
	}
	if (input.mode !== undefined) manifest.activeMode = input.mode === "off" ? null : input.mode;

	let scope = await readScopeEnv(env, workspaceDir, context);
	if (created && scope.in_scope.length === 0 && scope.out_of_scope.length === 0 && !scope.notes) {
		scope = defaultScope(manifest.name);
	}

	let target: CyberManifest["targets"][number] | undefined;
	if (input.targetPath?.trim()) {
		const targetPath = await expandRemotePath(env, input.targetPath, env.cwd, context);
		const copied = await copyIntoDirEnv(env, targetPath, env.cwd, posix.join(workspaceDir, "targets"), context);
		target = {
			name: copied.name,
			path: copied.path,
			kind: copied.kind,
			sourcePath: copied.sourcePath,
			addedAt: new Date().toISOString(),
		};
		manifest.targets.push(target);
	}

	await writeJsonEnv(env, manifestPath, manifest, context);
	await writeScopeEnv(env, workspaceDir, scope, context);
	if (input.mode !== undefined) await deployModeSkill(env, workspaceDir, input.mode, context);

	return {
		workspaceDir,
		engagementName: manifest.name,
		created,
		manifest,
		scope,
		...(target ? { target } : {}),
	};
}

/** Installs the active mode's SKILL.md into project skills and removes the other Cyber mode's skill. */
export async function deployModeSkill(
	env: ExecutionEnv,
	workspaceDir: string,
	mode: "pentest" | "reverse" | "attribution" | "remediation" | "off",
	context: Context,
): Promise<void> {
	const pentestDir = posix.join(workspaceDir, ".pi", "skills", "pentest");
	const reverseDir = posix.join(workspaceDir, ".pi", "skills", "reverse");
	if (mode !== "pentest") await env.remove(pentestDir, { recursive: true, force: true }, context);
	if (mode !== "reverse") await env.remove(reverseDir, { recursive: true, force: true }, context);
	if (mode === "pentest") await writeTextEnv(env, posix.join(pentestDir, "SKILL.md"), SKILL_PENTEST_MD, context);
	if (mode === "reverse") await writeTextEnv(env, posix.join(reverseDir, "SKILL.md"), SKILL_REVERSE_MD, context);
}

export function isCyberWorkspaceManifest(value: unknown): value is CyberManifest {
	return parseCyberManifest(value) !== null;
}

export { resolveEnvPath };
