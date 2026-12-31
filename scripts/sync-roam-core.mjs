// Vendors the canonical pure cores from src/shared into roam/lib/core so Pi Roam's plugin folder `roam/` is
// self-contained (Chord forbids facet scripts from importing files outside the plugin folder root).
// One-way sync: edit the canonical files in src/shared, then run `npm run sync:roam-core`.
// `--check` (run by `npm run check`) writes nothing and fails when a vendored file differs from its source, or when a
// mapping's text to replace is no longer there (the copy would then import a path that does not exist).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

const check = process.argv.includes("--check");
let stale = 0;
for (const job of jobs) {
  const raw = readFileSync(join(root, job.src), "utf8");
  const mapped = job.map(raw);
  // A mapping that finds nothing to replace leaves an import the plugin folder cannot resolve.
  for (const mustGo of ['from "./mode.ts"', 'from "../scope-core.ts"', 'from "../pentest-guard.ts"', 'from "./types.ts"', 'from "./scope.ts"']) {
    if (raw.includes(mustGo) && mapped.includes(mustGo)) {
      console.error(`${job.src}: expected the mapping to rewrite "${mustGo}" but it did not; update scripts/sync-roam-core.mjs`);
      stale += 1;
    }
  }
  const next = banner + mapped;
  const outPath = join(outDir, job.dst);
  if (check) {
    const current = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
    if (current !== next) {
      console.error(`roam/lib/core/${job.dst} is out of date with ${job.src}: run npm run sync:roam-core`);
      stale += 1;
    }
    continue;
  }
  writeFileSync(outPath, next);
  console.log(`synced ${job.src} -> roam/lib/core/${job.dst}`);
}
if (check && stale > 0) process.exit(1);
if (check) console.log("roam/lib/core matches src/shared");
