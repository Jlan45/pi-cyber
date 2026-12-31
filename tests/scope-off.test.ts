import assert from "node:assert/strict";
import test from "node:test";
import { formatScopePromptSection, defaultScope, type CyberScope } from "../src/shared/scope-core.ts";
import { evaluatePentestWorkerBashGuard } from "../src/shared/swarm/role-core.ts";

test("default scope is off: worker bash guard only treats scope as target declaration and does not block", () => {
	const scope = defaultScope("ctf");
	scope.in_scope = ["target.ctf.example"];
	assert.equal(scope.enforcement, "off");

	const cmd = 'curl -sS "https://raw.githubusercontent.com/sanic-org/sanic/main/sanic/request.py"';
	assert.equal(evaluatePentestWorkerBashGuard({ command: cmd, scope }).allowed, true);
	// Even a scanner outside in_scope is not hard-blocked in off mode (noise_profile still independent)
	assert.equal(evaluatePentestWorkerBashGuard({ command: "nmap -T4 unrelated-host.org", scope }).allowed, true);

	// Explicit block/confirm still enforce scope on workers
	const blockScope: CyberScope = { ...scope, enforcement: "block" };
	assert.equal(evaluatePentestWorkerBashGuard({ command: cmd, scope: blockScope }).allowed, false);
	assert.equal(evaluatePentestWorkerBashGuard({ command: "curl https://target.ctf.example/", scope: blockScope }).allowed, true);
	assert.match(formatScopePromptSection(scope), /scope 仅作为目标声明/);
});
