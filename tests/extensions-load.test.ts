import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import attribution from "../extensions/attribution/index.ts";
import core from "../extensions/core/index.ts";
import pentest from "../extensions/pentest/index.ts";
import remediation from "../extensions/remediation/index.ts";
import reverse from "../extensions/reverse/index.ts";
import swarm from "../extensions/swarm/index.ts";
import {
	CYBER_ONLY_COMMANDS,
	CYBER_STATUS_KEY,
	CYBER_TOOLS_BY_MODE,
	getActiveCyberMode,
	SWARM_COORDINATOR_TOOLS,
	switchCyberMode,
} from "../src/shared/mode.ts";
import { createFakeCtx, createFakeExtensionAPI } from "./helpers/fake-extension-api.ts";

const EXTENSIONS = { core, pentest, reverse, swarm, attribution, remediation };

test("every classic extension loads against a bare ExtensionAPI and together register /cyber plus the mode-only commands", () => {
	const fake = createFakeExtensionAPI();
	for (const [name, load] of Object.entries(EXTENSIONS)) {
		assert.equal(typeof load, "function", `${name} extension default export`);
		load(fake.pi);
	}

	// The only always-visible entry is /cyber; everything else stays hidden until a mode is active.
	assert.deepEqual([...fake.commands.keys()].sort(), ["cyber", ...CYBER_ONLY_COMMANDS].sort());

	// Each extension takes part in the session lifecycle and the cross-extension event bus.
	for (const name of Object.keys(EXTENSIONS)) {
		assert.ok(fake.handlers.get("session_start")?.length, `${name} listens to session_start`);
	}
	assert.ok(fake.busHandlers.get("pi-cyber:mode-change")?.length);
	assert.ok(fake.busHandlers.get("pi-cyber:workspace-change")?.length);

	// Tools: one always-on entry tool, then exactly the per-mode tool sets.
	const toolNames = [...fake.tools.keys()];
	assert.ok(toolNames.includes("cyber_enter"));
	for (const mode of ["pentest", "reverse"] as const) {
		for (const tool of CYBER_TOOLS_BY_MODE[mode]) {
			assert.ok(toolNames.includes(tool), `${tool} is registered`);
		}
	}
	assert.ok(toolNames.includes("bash"), "pentest replaces the built-in bash");
	for (const tool of SWARM_COORDINATOR_TOOLS) {
		assert.ok(toolNames.includes(tool), `${tool} is registered`);
	}

	// Startup flags and keyboard shortcuts of the core extension.
	assert.equal(fake.flags.get("cyber")?.type, "string");
	assert.equal(fake.flags.get("cyber-target")?.type, "string");
	assert.deepEqual([...fake.shortcuts.keys()].sort(), ["alt+c", "alt+m", "alt+r"]);
});

test("/cyber is registered with its subcommands in the description and handles off, unimplemented modes and no workspace", async () => {
	const fake = createFakeExtensionAPI();
	core(fake.pi);
	const command = fake.commands.get("cyber");
	assert.ok(command, "/cyber registered");
	assert.equal(typeof command.handler, "function");
	// The description is what Pi shows next to the command in the slash menu, so it spells out the arguments.
	for (const word of ["pentest", "reverse", "off"]) {
		assert.ok(command.description?.includes(word), `description mentions ${word}`);
	}
	assert.match(command.description ?? "", /<样本路径>/);

	const cwd = mkdtempSync(join(tmpdir(), "pi-cyber-cmd-"));
	try {
		const ctx = createFakeCtx({ cwd });

		// Without a bound workspace a mode switch is refused and nothing is written.
		await command.handler("pentest", ctx as never);
		assert.equal(ctx.ui.notices.at(-1)?.type, "warning");
		assert.match(ctx.ui.notices.at(-1)?.message ?? "", /尚未绑定 Cyber 工作区/);
		assert.equal(getActiveCyberMode(), null);

		// Placeholder modes say so instead of switching.
		await command.handler("attribution", ctx as never);
		assert.match(ctx.ui.notices.at(-1)?.message ?? "", /「溯源」模式还没有实现/);
		assert.equal(getActiveCyberMode(), null);

		// `off` (also `none`) leaves the working mode and clears the footer status.
		await switchCyberMode(fake.pi, ctx as never, "pentest", { silent: true });
		assert.equal(getActiveCyberMode(), "pentest");
		await command.handler("off", ctx as never);
		assert.equal(getActiveCyberMode(), null);
		assert.equal(ctx.ui.statuses.get(CYBER_STATUS_KEY), undefined);
		assert.match(ctx.ui.notices.at(-1)?.message ?? "", /已退出网络安全工作模式/);
	} finally {
		await switchCyberMode(fake.pi, createFakeCtx({ cwd }) as never, null, { silent: true });
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("mode commands registered through registerModeModule refuse to run outside a working mode", async () => {
	const fake = createFakeExtensionAPI();
	for (const load of Object.values(EXTENSIONS)) load(fake.pi);
	const ctx = createFakeCtx({ cwd: tmpdir() });

	for (const name of ["pentest", "reverse", "runtime", "reverse-tools", "swarm"]) {
		const command = fake.commands.get(name);
		assert.ok(command, `/${name} registered`);
		const before = ctx.ui.notices.length;
		await command.handler("", ctx as never);
		assert.ok(ctx.ui.notices.length > before, `/${name} explains itself outside a mode`);
		assert.match(ctx.ui.notices.at(-1)?.message ?? "", /\/cyber/);
	}
	// Unimplemented modes never switch, even with the command spelled out.
	await fake.commands.get("attribution")?.handler("", ctx as never);
	assert.match(ctx.ui.notices.at(-1)?.message ?? "", /还没有实现/);
});
