import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
const HARNESS_BUILTINS = [builtInPlugin("tools"), builtInPlugin("environments"), builtInPlugin("subagents")];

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

it("dispatches a subagent swarm run via built-in subagents, reads board, and cancels it from a top-level session", async () => {
	tempRoot = mkdtempSync(join(tmpdir(), "pi-cyber-swarm-e2e-"));
	const wsDir = join(tempRoot, "rev-1");
	stageRoot = mkdtempSync(join(tmpdir(), "pi-cyber-swarm-stage-"));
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
		{
			plugins: [staged, ...HARNESS_BUILTINS],
			location: { machine: thisDevice.thing as unknown as MachineId, folder: tempRoot as never },
			settings: "agent thing",
		},
		context,
	);

	// Enter reverse mode first.
	h.respond([
		fauxAssistantMessage([fauxToolCall("cyber_enter", { mode: "reverse", workspace_dir: wsDir })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("In reverse mode.")]),
	]);
	assert.equal((await h.ask("Enter reverse", context)).status, "done");

	// Call each coordinator tool as the model's own direct tool call; give spare text responses in case a spawned
// worker also requests from the shared faux queue.
h.respond([
  fauxAssistantMessage([fauxToolCall("swarm_dispatch", { goal: "swarm-e2e", max_concurrency: 1, tasks: [{ role: "triage-scout", title: "t", prompt: "noop" }] })], { stopReason: "toolUse" }),
  fauxAssistantMessage([fauxText("Dispatched.")]),
  fauxAssistantMessage([fauxText("Spare worker response 1.")]),
  fauxAssistantMessage([fauxText("Spare worker response 2.")]),
]);
const rd = await h.ask("Dispatch one worker", context);
assert.equal(rd.status, "done");
const dText = h.results().map((r) => r.text).join("\n");
assert.ok(dText.includes("Swarm Run:"), "dispatch produced a run: " + dText.slice(0, 600));

h.respond([
  fauxAssistantMessage([fauxToolCall("swarm_blackboard", {})], { stopReason: "toolUse" }),
  fauxAssistantMessage([fauxText("Read board.")]),
  fauxAssistantMessage([fauxText("Spare 3.")]),
]);
const rb = await h.ask("Read board", context);

h.respond([
  fauxAssistantMessage([fauxToolCall("swarm_cancel", {})], { stopReason: "toolUse" }),
  fauxAssistantMessage([fauxText("Cancelled.")]),
  fauxAssistantMessage([fauxText("Spare 4.")]),
]);
const rc = await h.ask("Cancel swarm", context);
assert.equal(rc.status, "done");
});
