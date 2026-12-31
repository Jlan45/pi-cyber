import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, test } from "node:test";
import type { AutocompleteProviderFactory } from "@earendil-works/pi-coding-agent";
import core from "../extensions/core/index.ts";
import { setRemoteExecutionActive } from "../src/shared/execution.ts";
import { CYBER_STATUS_KEY, CYBER_WORKSPACE_EVENT, getActiveCyberMode, switchCyberMode } from "../src/shared/mode.ts";
import {
	CYBER_WORKSPACE_ENTRY_TYPE,
	createCyberWorkspace,
	resolvePathInWorkspace,
	setActiveCyberWorkspace,
} from "../src/shared/workspace.ts";
import {
	createFakeCtx,
	createFakeExtensionAPI,
	type FakeCtx,
	type FakeCtxOptions,
	type FakeExtensionAPI,
	staticAutocompleteProvider,
} from "./helpers/fake-extension-api.ts";

const tmpDirs: string[] = [];
afterEach(async () => {
	// Mode and workspace are process-wide; leave nothing behind for the next test.
	setRemoteExecutionActive(false);
	await switchCyberMode(createFakeExtensionAPI().pi, createFakeCtx({ cwd: tmpdir() }) as never, null, {
		silent: true,
	});
	setActiveCyberWorkspace(null);
	for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

/** Loads the core extension and runs its `session_start` the way Pi would. */
async function startSession(options: FakeCtxOptions): Promise<{ fake: FakeExtensionAPI; ctx: FakeCtx }> {
	const fake = createFakeExtensionAPI();
	core(fake.pi);
	const ctx = createFakeCtx(options);
	await fake.emit("session_start", {}, ctx);
	return { fake, ctx };
}

/** Shape of the `tool_call` events the redirect handler reads. */
interface ToolCallEvent {
	toolName: string;
	input: Record<string, unknown>;
}

function workspaceEntry(workspace: unknown) {
	return { type: "custom", customType: CYBER_WORKSPACE_ENTRY_TYPE, data: workspace };
}

function newPromptEvent() {
	return {
		systemPromptOptions: {
			sections: {} as Record<string, string>,
			toolGuidelines: {},
			promptGuidelines: [],
			cwd: undefined as string | undefined,
		},
	};
}

test("isHiddenSuggestion: the slash-menu filter hides cyber-only commands and other modes' skills until a mode is active", async () => {
	const { fake, ctx } = await startSession({ cwd: tempDir("pi-cyber-suggest-"), hasUI: true });
	assert.equal(ctx.ui.autocompleteProviders.length, 1, "filter installed on the first session_start");
	// A later session_start (e.g. /resume) must not install the filter a second time.
	await fake.emit("session_start", {}, ctx);
	assert.equal(ctx.ui.autocompleteProviders.length, 1);
	const filter: AutocompleteProviderFactory = ctx.ui.autocompleteProviders[0]!;
	const suggestions = [
		"cyber",
		"pentest",
		"reverse",
		"runtime",
		"reverse-tools",
		"swarm",
		"skill:pentest",
		"skill:reverse",
		"skill:git",
		"read",
		"bash",
	];
	const visible = async () => {
		const result = await filter(staticAutocompleteProvider(suggestions)).getSuggestions(["/"], 0, 1, {
			signal: new AbortController().signal,
		});
		return result!.items.map((item) => item.value);
	};

	// No mode: only /cyber and ordinary commands / skills are offered.
	assert.equal(getActiveCyberMode(), null);
	assert.deepEqual(await visible(), ["cyber", "skill:git", "read", "bash"]);

	try {
		await switchCyberMode(createFakeExtensionAPI().pi, ctx as never, "pentest", { silent: true });
		// pentest owns /runtime; /reverse-tools and the reverse skill belong to another mode.
		// The mode switches, /swarm (any mode) and non-cyber items stay visible.
		assert.deepEqual(await visible(), [
			"cyber",
			"pentest",
			"reverse",
			"runtime",
			"swarm",
			"skill:pentest",
			"skill:git",
			"read",
			"bash",
		]);

		await switchCyberMode(createFakeExtensionAPI().pi, ctx as never, "reverse", { silent: true });
		assert.deepEqual(await visible(), [
			"cyber",
			"pentest",
			"reverse",
			"reverse-tools",
			"swarm",
			"skill:reverse",
			"skill:git",
			"read",
			"bash",
		]);
	} finally {
		await switchCyberMode(createFakeExtensionAPI().pi, ctx as never, null, { silent: true });
	}
	assert.deepEqual(await visible(), ["cyber", "skill:git", "read", "bash"]);

	// The wrapped provider is returned untouched when there is nothing to hide, so the host keeps its own object.
	const untouched = await filter(staticAutocompleteProvider(["read", "skill:git"])).getSuggestions(["/"], 0, 1, {
		signal: new AbortController().signal,
	});
	assert.equal(untouched!.items.length, 2);
});

test("before_agent_start adds the mode skill and workspace section only while a working mode is active", async () => {
	const root = tempDir("pi-cyber-prompt-root-");
	const workspace = createCyberWorkspace(root, "prompt-demo", new Date(), root);
	const { fake, ctx } = await startSession({
		cwd: tempDir("pi-cyber-prompt-launch-"),
		sessionBranch: [workspaceEntry(workspace)],
	});

	// Outside a working mode the session is a normal one: the prompt is left alone.
	let event = newPromptEvent();
	await fake.emit("before_agent_start", event, ctx);
	assert.deepEqual(Object.keys(event.systemPromptOptions.sections), []);
	assert.equal(getActiveCyberMode(), null);

	try {
		await switchCyberMode(fake.pi, ctx as never, "pentest", { silent: true });
		fake.pi.events.emit(CYBER_WORKSPACE_EVENT, null);
		event = newPromptEvent();
		await fake.emit("before_agent_start", event, ctx);
		// Mode without workspace: the skill still arrives, but there is no workspace to describe.
		assert.deepEqual(Object.keys(event.systemPromptOptions.sections), ["cyber-skills"]);
		assert.match(event.systemPromptOptions.sections["cyber-skills"], /<name>pentest<\/name>/);
		assert.doesNotMatch(event.systemPromptOptions.sections["cyber-skills"], /<name>reverse<\/name>/);

		// Bound workspace: its section names the workspace directory.
		fake.pi.events.emit(CYBER_WORKSPACE_EVENT, workspace);
		event = newPromptEvent();
		await fake.emit("before_agent_start", event, ctx);
		assert.deepEqual(Object.keys(event.systemPromptOptions.sections).sort(), ["cyber-skills", "cyber-workspace"]);
		assert.ok(event.systemPromptOptions.sections["cyber-workspace"].includes(workspace.workspaceDir));

		// The skill follows the mode.
		await switchCyberMode(fake.pi, ctx as never, "reverse", { silent: true });
		event = newPromptEvent();
		await fake.emit("before_agent_start", event, ctx);
		assert.match(event.systemPromptOptions.sections["cyber-skills"], /<name>reverse<\/name>/);
		assert.doesNotMatch(event.systemPromptOptions.sections["cyber-skills"], /<name>pentest<\/name>/);
	} finally {
		await switchCyberMode(fake.pi, ctx as never, null, { silent: true });
	}

	// Back outside: nothing is injected any more.
	event = newPromptEvent();
	await fake.emit("before_agent_start", event, ctx);
	assert.deepEqual(Object.keys(event.systemPromptOptions.sections), []);
});

test("tool_call redirects file tools and bash into the bound workspace, and leaves everything alone without a mode", async () => {
	const root = tempDir("pi-cyber-redirect-root-");
	const workspace = createCyberWorkspace(root, "redirect-demo", new Date(), root);
	const launchDir = tempDir("pi-cyber-redirect-launch-");
	const { fake, ctx } = await startSession({
		cwd: launchDir,
		sessionBranch: [workspaceEntry(workspace)],
	});
	assert.ok(
		ctx.ui.statuses.get(CYBER_STATUS_KEY)?.includes(basename(workspace.workspaceDir)),
		"workspace restored from the session",
	);

	const ws = workspace.workspaceDir;

	// No working mode: the session is a normal one and no path is rewritten.
	let event: ToolCallEvent = { toolName: "read", input: { path: "notes.md" } };
	await fake.emit("tool_call", event, ctx);
	assert.equal(event.input.path, "notes.md");

	try {
		await switchCyberMode(fake.pi, ctx as never, "pentest", { silent: true });

		// Relative paths resolve under the workspace; absolute paths are kept.
		event = { toolName: "read", input: { path: "notes.md" } };
		await fake.emit("tool_call", event, ctx);
		assert.equal(event.input.path, join(ws, "notes.md"));
		assert.equal(event.input.path, resolvePathInWorkspace(ws, "notes.md"));

		event = { toolName: "edit", input: { path: "/etc/hosts" } };
		await fake.emit("tool_call", event, ctx);
		assert.equal(event.input.path, "/etc/hosts");

		// A missing path (grep / find / ls without one) becomes the workspace directory itself.
		event = { toolName: "ls", input: {} };
		await fake.emit("tool_call", event, ctx);
		assert.equal(event.input.path, ws);

		// bash runs inside the workspace.
		event = { toolName: "bash", input: { command: "ls -la" } };
		await fake.emit("tool_call", event, ctx);
		assert.equal(event.input.command, `cd '${ws}' && ls -la`);

		// Tools outside the redirect list keep their input as is.
		event = { toolName: "cyber_enter", input: { target_path: "sample.apk" } };
		await fake.emit("tool_call", event, ctx);
		assert.deepEqual(event.input, { target_path: "sample.apk" });

		// Remote execution (SSH runtime) runs elsewhere with its own paths: no local rewrite.
		setRemoteExecutionActive(true);
		try {
			event = { toolName: "read", input: { path: "notes.md" } };
			await fake.emit("tool_call", event, ctx);
			assert.equal(event.input.path, "notes.md");
		} finally {
			setRemoteExecutionActive(false);
		}

		// A session already rooted in the workspace needs no redirect.
		const inWorkspace = createFakeCtx({ cwd: ws });
		event = { toolName: "read", input: { path: "notes.md" } };
		await fake.emit("tool_call", event, inWorkspace);
		assert.equal(event.input.path, "notes.md");
	} finally {
		await switchCyberMode(fake.pi, ctx as never, null, { silent: true });
	}
	event = { toolName: "bash", input: { command: "ls" } };
	await fake.emit("tool_call", event, ctx);
	assert.equal(event.input.command, "ls");
});
