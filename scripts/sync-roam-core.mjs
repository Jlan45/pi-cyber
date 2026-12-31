// Vendors the canonical pure cores from src/shared into roam/lib/core so Pi Roam's plugin folder `roam/` is
// self-contained (Chord forbids facet scripts from importing files outside the plugin folder root).
// One-way sync: edit the canonical files in src/shared, then run `npm run sync:roam-core`.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.cwd();
const outDir = join(root, "roam", "lib", "core");
mkdirSync(outDir, { recursive: true });

const banner = "// AUTO-SYNCED from src/shared by scripts/sync-roam-core.mjs — edit the canonical source and re-run `npm run sync:roam-core`.\n\n";

const jobs = [
  { src: "src/shared/path-utils.ts", dst: "path-utils.ts", map: (s) => s },
  { src: "src/shared/scope-core.ts", dst: "scope-core.ts", map: (s) => s },
  {
    src: "src/shared/workspace-model.ts",
    dst: "workspace-model.ts",
    map: (s) =>
      s.replace(
        'import type { CyberModeId } from "./mode.ts";',
        'type CyberModeId = "pentest" | "reverse" | "attribution" | "remediation";',
      ),
  },
  {
    src: "src/shared/pentest-guard.ts",
    dst: "pentest-guard.ts",
    map: (s) => s.replaceAll('from "./scope.ts"', 'from "./scope-core.ts"'),
  },
  { src: "src/shared/swarm/types.ts", dst: "swarm-types.ts", map: (s) => s },
  { src: "src/shared/swarm/semaphore.ts", dst: "semaphore.ts", map: (s) => s },
  {
    src: "src/shared/swarm/role-core.ts",
    dst: "role-core.ts",
    map: (s) =>
      s
        .replaceAll('from "../scope-core.ts"', 'from "./scope-core.ts"')
        .replaceAll('from "../pentest-guard.ts"', 'from "./pentest-guard.ts"')
        .replaceAll('from "./types.ts"', 'from "./swarm-types.ts"'),
  },
  {
    src: "src/shared/swarm/blackboard-core.ts",
    dst: "blackboard-core.ts",
    map: (s) => s.replaceAll('from "./types.ts"', 'from "./swarm-types.ts"'),
  },
];

for (const job of jobs) {
  const raw = readFileSync(join(root, job.src), "utf8");
  writeFileSync(join(outDir, job.dst), banner + job.map(raw));
  console.log(`synced ${job.src} -> roam/lib/core/${job.dst}`);
}
