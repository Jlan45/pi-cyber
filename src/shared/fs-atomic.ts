import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Atomically writes UTF-8 text via a temporary sibling file and `renameSync`,
 * preventing partial/corrupted JSON reads under concurrent writers.
 */
export function writeTextAtomic(
  filePath: string,
  content: string,
  options?: { mode?: number },
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(
      tmpPath,
      content,
      options?.mode !== undefined ? { encoding: "utf8", mode: options.mode } : "utf8",
    );
    if (options?.mode !== undefined) {
      try {
        chmodSync(tmpPath, options.mode);
      } catch {
        // best effort (e.g. Windows)
      }
    }
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}
