import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  classifyReverseSample,
  detectSampleDrop,
  extractExistingFilePaths,
} from "../src/shared/intent.ts";
import { writeMinimalElf64 } from "../src/shared/mcp-check.ts";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pi-cyber-intent-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

test("classifyReverseSample detects magic bytes and extensions while ignoring normal source files", async () => {
  await withTempDir((dir) => {
    // ELF without extension
    const elfNoExt = join(dir, "payload");
    writeMinimalElf64(elfNoExt);
    assert.deepEqual(classifyReverseSample(elfNoExt), {
      isSample: true,
      kind: "elf",
      recommendedMcp: "ghidra",
      reason: "ELF 魔数",
    });

    // PE without extension (>= 64 bytes)
    const peNoExt = join(dir, "dropper");
    const peBuf = Buffer.alloc(128, 0);
    peBuf[0] = 0x4d;
    peBuf[1] = 0x5a;
    writeFileSync(peNoExt, peBuf);
    assert.equal(classifyReverseSample(peNoExt).kind, "pe");
    assert.equal(classifyReverseSample(peNoExt).recommendedMcp, "ghidra");

    // Mach-O 64-bit magic
    const macho = join(dir, "macho_bin");
    const machoBuf = Buffer.alloc(16, 0);
    machoBuf.writeUInt32BE(0xcffaedfe, 0);
    writeFileSync(macho, machoBuf);
    assert.equal(classifyReverseSample(macho).kind, "macho");
    assert.equal(classifyReverseSample(macho).recommendedMcp, "ghidra");

    // 0xCAFEBABE disambiguation: Mach-O Fat (nfat_arch = 2) vs JVM .class (major_version = 61)
    const fatMacho = join(dir, "fat_macho");
    const fatBuf = Buffer.alloc(16, 0);
    fatBuf.writeUInt32BE(0xcafebabe, 0);
    fatBuf.writeUInt32BE(2, 4);
    writeFileSync(fatMacho, fatBuf);
    assert.equal(classifyReverseSample(fatMacho).kind, "macho");
    assert.equal(classifyReverseSample(fatMacho).recommendedMcp, "ghidra");

    const jvmNoExt = join(dir, "jvm_blob");
    const classBuf = Buffer.alloc(16, 0);
    classBuf.writeUInt32BE(0xcafebabe, 0);
    classBuf.writeUInt16BE(0, 4);
    classBuf.writeUInt16BE(61, 6);
    writeFileSync(jvmNoExt, classBuf);
    assert.equal(classifyReverseSample(jvmNoExt).kind, "class");
    assert.equal(classifyReverseSample(jvmNoExt).recommendedMcp, "jadx");

    const jvmExt = join(dir, "Main.class");
    writeFileSync(jvmExt, classBuf);
    assert.equal(classifyReverseSample(jvmExt).kind, "class");
    assert.equal(classifyReverseSample(jvmExt).recommendedMcp, "jadx");

    // DEX magic
    const dexNoExt = join(dir, "classes_blob");
    writeFileSync(dexNoExt, Buffer.from([0x64, 0x65, 0x78, 0x0a, 0x30, 0x33, 0x35, 0x00]));
    assert.equal(classifyReverseSample(dexNoExt).kind, "dex");
    assert.equal(classifyReverseSample(dexNoExt).recommendedMcp, "jadx");

    // Extension-based samples & .app bundle
    const apk = join(dir, "demo.apk");
    writeFileSync(apk, "fake");
    assert.equal(classifyReverseSample(apk).kind, "apk");
    assert.equal(classifyReverseSample(apk).recommendedMcp, "jadx");

    const ipa = join(dir, "demo.ipa");
    writeFileSync(ipa, "fake");
    assert.equal(classifyReverseSample(ipa).kind, "ipa");
    assert.equal(classifyReverseSample(ipa).recommendedMcp, "ipa");

    const appDir = join(dir, "Demo.app");
    mkdirSync(appDir);
    assert.equal(classifyReverseSample(appDir).kind, "ipa");
    assert.equal(classifyReverseSample(appDir).recommendedMcp, "ipa");

    const soFile = join(dir, "libnative.so");
    writeFileSync(soFile, "fake");
    assert.equal(classifyReverseSample(soFile).kind, "so");
    assert.equal(classifyReverseSample(soFile).recommendedMcp, "ghidra");

    // Normal source / config / doc files must not trigger
    for (const name of ["index.ts", "README.md", "package.json", "notes.txt"]) {
      const p = join(dir, name);
      writeFileSync(p, "console.log('hi');\n");
      assert.equal(classifyReverseSample(p).isSample, false, `${name} should not be a sample`);
    }
  });
});

test("extractExistingFilePaths and detectSampleDrop handle quotes, escaped spaces, and punctuation", async () => {
  await withTempDir((dir) => {
    const spaced = join(dir, "my sample.apk");
    writeFileSync(spaced, "apk");
    const elf = join(dir, "chal_bin");
    writeMinimalElf64(elf);
    const tsFile = join(dir, "main.ts");
    writeFileSync(tsFile, "export {};\n");

    const escaped = spaced.replace(/ /g, "\\ ");
    const paths1 = extractExistingFilePaths(`请帮我分析 ${escaped}，看看签名`, dir);
    assert.deepEqual(paths1, [spaced]);

    const drop1 = detectSampleDrop(`分析 "${spaced}" 的登录逻辑`, dir);
    assert.equal(drop1?.path, spaced);
    assert.equal(drop1?.classification.kind, "apk");

    const drop2 = detectSampleDrop(`帮我看看 ./chal_bin！`, dir);
    assert.equal(drop2?.path, elf);
    assert.equal(drop2?.classification.kind, "elf");

    assert.equal(detectSampleDrop(`帮我改一下 ${tsFile} 和 /nonexistent/foo.apk`, dir), null);
  });
});
