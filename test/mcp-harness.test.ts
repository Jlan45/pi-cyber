import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import type { MachineId } from "@earendil-works/pi-roam/v1/environments";
import {
	builtInPlugin,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	thingsStore,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const HARNESS_BUILTINS = [builtInPlugin("tools"), builtInPlugin("environments")];

let t: TestServer | undefined;
let h: TestHarness | undefined;
let tempRoot = "";
let stageRoot = "";

afterEach(async () => {
	try {
		await h?.close(context);
	} finally {
		try {
			await t?.close(context);
		} finally {
			if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
			if (stageRoot) rmSync(stageRoot, { recursive: true, force: true });
			h = undefined;
			t = undefined;
		}
	}
});

it("starts a real stdio MCP server through MachineProcesses and calls its tool in code mode", async () => {
	tempRoot = mkdtempSync(join(tmpdir(), "pi-cyber-mcp-e2e-"));
	const wsDir = join(tempRoot, "rev-mcp");
	const scriptPath = join(tempRoot, "tiny-mcp.mjs");
	writeFileSync(scriptPath, `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined || m.id === null) return;
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params?.protocolVersion || "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "tiny-test", version: "1.0.0" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "ping_test", description: "Echo", inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } }] } });
  else if (m.method === "tools/call") send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "PONG:" + (m.params?.arguments?.value ?? "") }], isError: false } });
});
`);
	mkdirSync(join(wsDir, ".cyber"), { recursive: true });
	writeFileSync(join(wsDir, ".cyber", "tools.json"), JSON.stringify({
		tools: [{ name: "tiny-test", description: "Tiny MCP", command: process.execPath, args: [scriptPath], mcp: { timeout: 30, startupTimeoutSec: 30 } }],
	}));

	stageRoot = mkdtempSync(join(tmpdir(), "pi-cyber-mcp-stage-"));
	const staged = join(stageRoot, "pi-cyber");
	mkdirSync(staged, { recursive: true });
	cpSync(join(ROOT, "package.json"), join(staged, "package.json"));
	cpSync(join(ROOT, "roam"), join(staged, "roam"), { recursive: true });
	mkdirSync(join(staged, "src"), { recursive: true });
	cpSync(join(ROOT, "src/shared"), join(staged, "src/shared"), { recursive: true });
	mkdirSync(join(staged, "node_modules"), { recursive: true });
	cpSync(join(ROOT, "node_modules/typebox"), join(staged, "node_modules/typebox"), { recursive: true });

	t = await testServer({ plugins: [staged, TEST_MODEL_PROVIDER] }, context);
	const store = await thingsStore(t.host, context);
	const thisDevice = (await store.placesIn(store.pi, context)).find((r) => r.kind === "pi.environments.this-device");
	assert.ok(thisDevice);

	h = await testHarness(
		t,
		{ plugins: [staged, ...HARNESS_BUILTINS], location: { machine: thisDevice.thing as unknown as MachineId, folder: tempRoot as never } },
		context,
	);

	h.respond([
		fauxAssistantMessage([fauxToolCall("cyber_enter", { mode: "reverse", workspace_dir: wsDir })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("In reverse.")]),
	]);
	assert.equal((await h.ask("Enter reverse", context)).status, "done");

	h.respond([
		fauxAssistantMessage([fauxToolCall("reverse_tool", { action: "start", name: "tiny-test" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Started or failed as reported.")]),
	]);
	// The custom MCP start asks the session's person first (CyberBashApproval, covered in guard-hardening.test.ts);
	// this end-to-end run pre-approves the entry by configuration instead of parking on the question.
	process.env.PI_CYBER_PREAPPROVED_MCP = "tiny-test";
	h.respond([
		fauxAssistantMessage([fauxToolCall("reverse_tool", { action: "start", name: "tiny-test" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Started or failed as reported.")]),
	]);
	const r2 = await h.ask("Start tiny MCP", context);
	assert.equal(r2.status, "done");
	const startOut = h.results().map((r) => r.text).join("\n");
	assert.ok(startOut.includes("tiny-test") && !startOut.includes("启动失败"), `MCP started cleanly: ${startOut.slice(0, 800)}`);

	// After pool refresh, code mode script can call mcp__tiny_test__ping_test.
	h.respond([
		fauxAssistantMessage([fauxToolCall("codemode", { code: "const r = await tools.mcp__tiny_test__ping_test({ value: 'hello-pi-roam' }); return JSON.stringify(r);" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Called ping.")]),
	]);
	const r3 = await h.ask("Call ping_test", context);
	assert.equal(r3.status, "done");
	const pingOut = h.results().map((r) => r.text).join("\n");
	assert.ok(pingOut.includes("PONG:hello-pi-roam"), `MCP tool call returned PONG: ${pingOut.slice(0, 1000)}`);

	// Clean stop
	h.respond([
		fauxAssistantMessage([fauxToolCall("reverse_tool", { action: "stop", name: "tiny-test" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Stopped.")]),
	]);
	assert.equal((await h.ask("Stop tiny MCP", context)).status, "done");
});
