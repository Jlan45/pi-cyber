import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { NodeExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import { DEFAULT_CYBER_STATE } from "../roam/contract.ts";
import { buildCyberPromptSection, formatWorkspaceSummary } from "../roam/lib/prompt-text.ts";
import { sessionLocationOutcome } from "../roam/lib/tools-enter.ts";
import { defaultWorkspaceRoot, ensureEngagementWorkspace } from "../roam/lib/workspace-env.ts";

// Parity between classic Pi and Pi Roam when entering a Cyber engagement: where a new workspace is created, and what the
// enter reply and the prompt say about the session's working folder.

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A real local env whose shell sees `home` as HOME (and no inherited PI_CYBER_ROOT unless given). */
function envWithHome(home: string, shellEnv: NodeJS.ProcessEnv = {}): NodeExecutionEnv {
	return new NodeExecutionEnv({ cwd: home, shellEnv: { ...shellEnv, HOME: home, PI_CYBER_ROOT: shellEnv.PI_CYBER_ROOT ?? "" } });
}

const ENSURED = {
	workspaceDir: "/eng/ws-1",
	engagementName: "demo",
	manifest: { targets: [] as Array<{ name: string; path: string }> },
	scope: {
		engagement: "demo",
		authorization: "explicit" as const,
		in_scope: [],
		out_of_scope: [],
		notes: "",
		noise_profile: "balanced" as const,
		enforcement: "off" as const,
		allow_always: [],
	},
};

test("workspace root: PI_CYBER_ROOT, then settings.json workspaceRoot, then ~/cyber-workspaces, all on the session machine", async () => {
	const home = mkdtempSync(join(tmpdir(), "pi-cyber-home-"));
	tempDirs.push(home);
	const settingsPath = join(home, ".pi", "agent", "pi-cyber", "settings.json");

	// No settings file: ~/cyber-workspaces under the session machine's home.
	assert.equal(await defaultWorkspaceRoot(envWithHome(home), context), join(home, "cyber-workspaces"));

	// A settings file with workspaceRoot wins over the default; `~` and relative values resolve against that home.
	mkdirSync(join(settingsPath, ".."), { recursive: true });
	writeFileSync(settingsPath, JSON.stringify({ workspaceRoot: "~/engagements" }));
	assert.equal(await defaultWorkspaceRoot(envWithHome(home), context), join(home, "engagements"));
	writeFileSync(settingsPath, JSON.stringify({ workspaceRoot: "relative-root" }));
	assert.equal(await defaultWorkspaceRoot(envWithHome(home), context), join(home, "relative-root"));

	// An unusable settings file falls back instead of failing.
	writeFileSync(settingsPath, "{ not json");
	assert.equal(await defaultWorkspaceRoot(envWithHome(home), context), join(home, "cyber-workspaces"));
	writeFileSync(settingsPath, JSON.stringify({ workspaceRoot: "   " }));
	assert.equal(await defaultWorkspaceRoot(envWithHome(home), context), join(home, "cyber-workspaces"));

	// PI_CYBER_ROOT in the session machine's shell comes first, as in classic Pi.
	writeFileSync(settingsPath, JSON.stringify({ workspaceRoot: "~/engagements" }));
	assert.equal(await defaultWorkspaceRoot(envWithHome(home, { PI_CYBER_ROOT: "/from/env" }), context), "/from/env");
});

test("ensureEngagementWorkspace creates under the settings root, an explicit workspace_root still wins, and binding a dir is unchanged", async () => {
	const home = mkdtempSync(join(tmpdir(), "pi-cyber-home-"));
	tempDirs.push(home);
	mkdirSync(join(home, ".pi", "agent", "pi-cyber"), { recursive: true });
	writeFileSync(
		join(home, ".pi", "agent", "pi-cyber", "settings.json"),
		JSON.stringify({ workspaceRoot: "~/engagements" }),
	);
	const env = envWithHome(home);

	const fromSettings = await ensureEngagementWorkspace(env, { mode: "pentest", name: "demo" }, context);
	tempDirs.push(fromSettings.workspaceDir);
	assert.equal(fromSettings.created, true);
	assert.equal(join(fromSettings.workspaceDir, ".."), join(home, "engagements"));
	assert.ok(readFileSync(join(fromSettings.workspaceDir, ".cyber", "manifest.json"), "utf8").includes("demo"));

	const explicit = await ensureEngagementWorkspace(
		env,
		{ mode: "pentest", name: "demo", workspaceRoot: "~/explicit" },
		context,
	);
	tempDirs.push(explicit.workspaceDir);
	assert.equal(join(explicit.workspaceDir, ".."), join(home, "explicit"));

	const bound = await ensureEngagementWorkspace(env, { mode: "reverse", workspaceDir: "~/existing" }, context);
	assert.equal(bound.workspaceDir, join(home, "existing"));
	assert.equal(bound.created, true);
});

test("sessionLocationOutcome reads the folder the configure tool reports, its refusal, or nothing", () => {
	assert.deepEqual(sessionLocationOutcome({ isError: true, output: [{ text: "no Work there" }] }), {
		status: "failed",
		reason: "no Work there",
	});
	assert.deepEqual(sessionLocationOutcome({ isError: true }), { status: "failed", reason: "权限或位置限制" });
	assert.deepEqual(
		sessionLocationOutcome({ output: [{ text: "{}" }], structuredOutput: { location: { folder: "/eng/ws-1" } } }),
		{ status: "moved", folder: "/eng/ws-1" },
	);
	// Hosts that answer with JSON text only.
	assert.deepEqual(
		sessionLocationOutcome({ output: [{ type: "text", text: JSON.stringify({ location: { folder: "/eng/ws-1" } }) }] }),
		{ status: "moved", folder: "/eng/ws-1" },
	);
	assert.deepEqual(sessionLocationOutcome({ output: [{ text: "{}" }], structuredOutput: { location: null } }), {
		status: "unconfirmed",
	});
	assert.deepEqual(sessionLocationOutcome(undefined), { status: "unconfirmed" });
});

test("enter reply names the workspace directory and only claims a switched session directory when confirmed", () => {
	const moved = formatWorkspaceSummary(ENSURED, "渗透", { status: "moved", folder: "/eng/ws-1" });
	assert.ok(moved.includes(`- 工作区目录 (已切换为当前会话目录): /eng/ws-1`));
	assert.ok(!moved.includes("注意："), moved);

	const failed = formatWorkspaceSummary(ENSURED, "渗透", { status: "failed", reason: "no Work there" });
	assert.ok(failed.includes("- 工作区目录: /eng/ws-1"));
	assert.ok(!failed.includes("已切换为当前会话目录"), failed);
	assert.ok(failed.includes("注意：自动切换会话目录未生效（no Work there），命令请显式使用工作区路径 /eng/ws-1。"), failed);

	const elsewhere = formatWorkspaceSummary(ENSURED, "渗透", { status: "moved", folder: "/other/place" });
	assert.ok(!elsewhere.includes("已切换为当前会话目录"), elsewhere);
	assert.ok(elsewhere.includes("注意：会话目录为 /other/place，与工作区不同，命令请显式使用工作区路径 /eng/ws-1。"), elsewhere);

	const unconfirmed = formatWorkspaceSummary(ENSURED, "渗透");
	assert.ok(!unconfirmed.includes("已切换为当前会话目录"), unconfirmed);
	assert.ok(unconfirmed.includes("注意：未能确认会话目录是否已切换到工作区，命令请以工作区绝对路径 /eng/ws-1 为准。"), unconfirmed);
});

test("prompt section agrees with the enter reply on the directory and does not claim relative paths resolve there unless confirmed", () => {
	const state = { ...DEFAULT_CYBER_STATE, mode: "reverse" as const, workspaceDir: "/eng/ws-1", engagementName: "demo" };

	const defaultSection = buildCyberPromptSection(state, null);
	assert.ok(defaultSection.includes("- 工作区目录: /eng/ws-1"), defaultSection);
	assert.ok(!defaultSection.includes("已指向此处"), defaultSection);
	assert.ok(defaultSection.includes("请以工作区绝对路径为准"), defaultSection);

	const movedSection = buildCyberPromptSection(state, null, "moved");
	assert.ok(movedSection.includes("- 工作区目录: /eng/ws-1（当前相对路径与命令执行目录已指向此处）"), movedSection);

	// After a refused move the reply and the prompt name the same absolute workspace path.
	const failedReply = formatWorkspaceSummary(ENSURED, "逆向", { status: "failed", reason: "no Work there" });
	assert.ok(failedReply.includes("/eng/ws-1") && defaultSection.includes("/eng/ws-1"));
	assert.ok(!defaultSection.includes("/other/place") && !failedReply.includes("/other/place"));
});
