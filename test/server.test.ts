import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer } from "@earendil-works/pi-roam/v1/testing";
import { CyberSessionKind } from "../roam/contract.ts";
import { cyberPlugin } from "../roam/plugin.ts";
import cyberServer from "../roam/server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let k: KindServer<typeof CyberSessionKind>;
beforeEach(async () => {
	k = await kindServer({ name: cyberPlugin.name, root: ROOT, server: cyberServer }, CyberSessionKind, context);
});
afterEach(() => k.close());

it("stores session cyber state, mode, scope and targets via methods and making input", async () => {
	const ann = await k.person("Ann");
	const thing = await k.thingIn(k.pi, "eng", { mode: "pentest", workspaceDir: "/tmp/eng", engagementName: "eng" });
	await k.role(k.pi, thing, { kind: "person", person: ann.person }, "editor");
	await k.holding(ann, k.pi, thing, async (ref, ctx) => {
		assert.equal(ref.cyber?.value.mode, "pentest");
		assert.equal(ref.cyber?.value.workspaceDir, "/tmp/eng");
		await ref.setScope?.(
			{ inScope: ["example.com"], noiseProfile: "quiet", enforcement: "block", notes: "authorized" },
			ctx,
		);
		assert.equal(ref.cyber?.value.noiseProfile, "quiet");
		assert.deepEqual(ref.cyber?.value.inScope, ["example.com"]);
		await ref.addTarget?.(
			{ target: { name: "app.apk", path: "/tmp/eng/targets/app.apk", addedAt: "2026-01-01T00:00:00Z" } },
			ctx,
		);
		assert.equal(ref.cyber?.value.targets.length, 1);
		await ref.enter?.({ mode: "reverse", workspaceDir: "/tmp/eng", engagementName: "eng" }, ctx);
		assert.equal(ref.cyber?.value.mode, "reverse");
		await ref.off?.({}, ctx);
		assert.equal(ref.cyber?.value.mode, "off");
	});
});

it("lets a Viewer read cyber state but withholds edit methods", async () => {
	const ann = await k.person("Ann");
	const thing = await k.thingIn(k.pi);
	await k.role(k.pi, thing, { kind: "person", person: ann.person }, "viewer");
	await k.holding(ann, k.pi, thing, async (ref) => {
		assert.equal(ref.cyber?.value.mode, "off");
		assert.equal(ref.setScope, undefined);
		assert.equal(ref.setMode, undefined);
	});
});
