// Creates a self-contained staging copy of the plugin repo outside the repo so Chord's linked-repository
// node_modules boundary lets api-file contracts (/v1/worker/harness etc.) and package imports (typebox) build
// inside testServer / testHarness / openPage. Only typebox is a non-host npm dependency of the plugin's facets.

import { cpSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function stageRoamPlugin(repoRoot: string, prefix = "pi-cyber-stage-"): { stageRoot: string; stagedDir: string } {
	const stageRoot = mkdtempSync(join(tmpdir(), prefix));
	const stagedDir = join(stageRoot, "pi-cyber");
	mkdirSync(stagedDir, { recursive: true });
	cpSync(join(repoRoot, "package.json"), join(stagedDir, "package.json"));
	cpSync(join(repoRoot, "roam"), join(stagedDir, "roam"), { recursive: true });
	mkdirSync(join(stagedDir, "src"), { recursive: true });
	cpSync(join(repoRoot, "src/shared"), join(stagedDir, "src/shared"), { recursive: true });
	mkdirSync(join(stagedDir, "node_modules"), { recursive: true });
	cpSync(join(repoRoot, "node_modules/typebox"), join(stagedDir, "node_modules/typebox"), { recursive: true });
	return { stageRoot, stagedDir };
}
