import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
const BUILTINS = [builtInPlugin("tools"), builtInPlugin("environments")];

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

it("runs a real worker: cyber_enter creates workspace and things, mode tools and guards activate, cyber_off removes them", async () => {
	tempRoot = mkdtempSync(join(tmpdir(), "pi-cyber-harness-"));
	const wsDir = join(tempRoot, "eng-1");

	// Stage a self-contained real folder outside this repo with node_modules symlinked outside the stage, so Chord's
	// linked-repository boundary does not treat copied API contract.worker.ts files as repo node_modules files.
	stageRoot = mkdtempSync(join(tmpdir(), "pi-cyber-stage-"));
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
	const globalThings = await store.placesIn(store.pi, context);
	const thisDevice = globalThings.find((r) => r.kind === "pi.environments.this-device");
	assert.ok(thisDevice, "This device machine seeded");
	const machineId = thisDevice.thing as unknown as MachineId;

	h = await testHarness(
		t,
		{ plugins: [staged, ...BUILTINS], location: { machine: machineId, folder: tempRoot as never } },
		context,
	);

	// 1. Enter pentest via direct tool cyber_enter.
	h.respond([
		fauxAssistantMessage([fauxToolCall("cyber_enter", { mode: "pentest", workspace_dir: wsDir })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Entered pentest workspace.")]),
	]);
	const r1 = await h.ask("Enter cyber pentest mode in a test workspace", context);
	assert.equal(r1.status, "done");
	if (!existsSync(join(wsDir, ".cyber", "manifest.json"))) console.error("DEBUG results:", JSON.stringify(h.results(), null, 2), "errors:", JSON.stringify(h.errors), "serverErrors:", JSON.stringify(t?.errors));
	assert.ok(existsSync(join(wsDir, ".cyber", "manifest.json")), "workspace manifest created on disk");
	assert.ok(existsSync(join(wsDir, ".pi", "skills", "pentest", "SKILL.md")), "pentest skill deployed");

	// 2. Mode tools are offered now; set scope without confirm.
	h.respond([
		fauxAssistantMessage([fauxToolCall("pentest_set_scope", { in_scope: ["example.com"], enforcement: "block", skip_confirm: true })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Scope saved.")]),
	]);
	const r2 = await h.ask("Set scope to example.com with block enforcement", context);
	assert.equal(r2.status, "done");
	if (!h.results().some((r) => r.text.includes("已更新 scope.json"))) console.error("STEP2 results:", JSON.stringify(h.results(), null, 2), "errors:", JSON.stringify(h.errors, null, 2), "tErrors:", JSON.stringify(t?.errors, null, 2));
	assert.ok(h.results().some((r) => r.text.includes("已更新 scope.json")), "scope tool executed and updated scope.json");

	// 3. Scope guard blocks an out-of-scope bash command; in-scope bash output wrapped in data envelope.
	h.respond([
		fauxAssistantMessage([fauxToolCall("bash", { command: "curl https://outside-blocked.org/x" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxToolCall("bash", { command: "echo safe-cyber-probe" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Checked commands.")]),
	]);
	const r3 = await h.ask("Run two commands", context);
	assert.equal(r3.status, "done");
	const texts = h.results().map((r) => r.text).join("\n");
	assert.ok(texts.includes("Scope") || texts.includes("拦截"), `out-of-scope bash was blocked. ALL results: ${JSON.stringify(h.results())}`);
	assert.ok(texts.includes("PI_CYBER_DATA"), `bash output wrapped in untrusted data envelope: ${texts.slice(0, 500)}`);

	// 4. Prompt section present while active; cyber_off turns mode off and removes mode tools.
	const sections = [...h.sections().values()].join("\n");
	assert.ok(sections.includes("Cyber 工作模式"), `active prompt section present: ${sections.slice(0, 300)}`);

	h.respond([
		fauxAssistantMessage([fauxToolCall("cyber_off", {})], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("Cyber mode off.")]),
	]);
	const r4 = await h.ask("Exit cyber mode", context);
	assert.equal(r4.status, "done");
	const offSections = [...h.sections().values()].join("\n");
	assert.ok(!offSections.includes("渗透工作流与护栏"), "cyber prompt section removed after off");
});
