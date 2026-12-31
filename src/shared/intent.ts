import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { extname } from "node:path";
import { normalizeInputPath } from "./path-utils.ts";

export type ReverseSampleKind = "apk" | "ipa" | "elf" | "pe" | "macho" | "dex" | "jar" | "so" | "class";

export interface ReverseSampleClassification {
  isSample: boolean;
  kind: ReverseSampleKind | null;
  recommendedMcp: string | null;
  reason?: string;
}

export interface DetectedSampleDrop {
  path: string;
  classification: ReverseSampleClassification;
}

const NON_SAMPLE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".py",
  ".rb",
  ".go",
  ".rs",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".java",
  ".kt",
  ".swift",
  ".sh",
  ".bash",
  ".zsh",
  ".ps1",
  ".md",
  ".txt",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".env",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".sql",
  ".log",
  ".csv",
  ".tsv",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".webp",
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".zip",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".tar",
  ".pcap",
  ".pcapng",
]);

function readMagicBytes(filePath: string): { size: number; head: Buffer } | null {
  let fd: number | undefined;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size < 4) return null;
    const len = Math.min(8, st.size);
    const buf = Buffer.alloc(len);
    fd = openSync(filePath, "r");
    const bytesRead = readSync(fd, buf, 0, len, 0);
    if (bytesRead < 4) return null;
    return { size: st.size, head: bytesRead < len ? buf.subarray(0, bytesRead) : buf };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function classifyByMagic(filePath: string): ReverseSampleClassification | null {
  const probed = readMagicBytes(filePath);
  if (!probed) return null;
  const { size, head } = probed;

  // ELF: 7F 45 4C 46
  if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
    return { isSample: true, kind: "elf", recommendedMcp: "ghidra", reason: "ELF 魔数" };
  }

  // PE / DOS MZ: 4D 5A (require >= 64 bytes to reduce text false positives)
  if (head[0] === 0x4d && head[1] === 0x5a && size >= 64) {
    return { isSample: true, kind: "pe", recommendedMcp: "ghidra", reason: "PE/MZ 魔数" };
  }

  // Mach-O (32/64/fat) vs JVM .class (both share 0xCAFEBABE)
  const be = head.readUInt32BE(0);
  if (
    be === 0xfeedface ||
    be === 0xfeedfacf ||
    be === 0xcefaedfe ||
    be === 0xcffaedfe ||
    be === 0xbebafeca
  ) {
    return { isSample: true, kind: "macho", recommendedMcp: "ghidra", reason: "Mach-O 魔数" };
  }
  if (be === 0xcafebabe) {
    if (head.length >= 8) {
      const nfat = head.readUInt32BE(4);
      const major = head.readUInt16BE(6);
      if (nfat >= 1 && nfat <= 20 && major < 44) {
        return { isSample: true, kind: "macho", recommendedMcp: "ghidra", reason: "Mach-O Fat 魔数" };
      }
      if (major >= 44) {
        return { isSample: true, kind: "class", recommendedMcp: "jadx", reason: "JVM .class 魔数" };
      }
    }
    return { isSample: true, kind: "macho", recommendedMcp: "ghidra", reason: "Mach-O Fat 魔数" };
  }

  // DEX: 64 65 78 0a ("dex\n")
  if (head[0] === 0x64 && head[1] === 0x65 && head[2] === 0x78 && head[3] === 0x0a) {
    return { isSample: true, kind: "dex", recommendedMcp: "jadx", reason: "DEX 魔数" };
  }

  return null;
}

/**
 * Classifies a local file or `.app` directory into a reverse-engineering sample kind and
 * recommends the primary MCP tool. Never throws on missing/unreadable paths.
 */
export function classifyReverseSample(filePath: string): ReverseSampleClassification {
  if (!filePath || !existsSync(filePath)) {
    return { isSample: false, kind: null, recommendedMcp: null };
  }

  const lower = filePath.toLowerCase();
  const ext = extname(lower);

  try {
    const st = statSync(filePath);
    if (st.isDirectory()) {
      if (lower.endsWith(".app")) {
        return { isSample: true, kind: "ipa", recommendedMcp: "ipa", reason: ".app 目录" };
      }
      return { isSample: false, kind: null, recommendedMcp: null };
    }
    if (!st.isFile()) {
      return { isSample: false, kind: null, recommendedMcp: null };
    }
  } catch {
    return { isSample: false, kind: null, recommendedMcp: null };
  }

  if (ext === ".apk" || ext === ".xapk") {
    return { isSample: true, kind: "apk", recommendedMcp: "jadx", reason: `${ext} 安装包` };
  }
  if (ext === ".ipa" || ext === ".app") {
    return { isSample: true, kind: "ipa", recommendedMcp: "ipa", reason: `${ext} 应用包` };
  }
  if (ext === ".dex") {
    return { isSample: true, kind: "dex", recommendedMcp: "jadx", reason: ".dex 字节码" };
  }
  if (ext === ".jar") {
    return { isSample: true, kind: "jar", recommendedMcp: "jadx", reason: ".jar 包" };
  }
  if (ext === ".class") {
    return { isSample: true, kind: "class", recommendedMcp: "jadx", reason: ".class JVM 字节码" };
  }
  if (ext === ".so") {
    return { isSample: true, kind: "so", recommendedMcp: "ghidra", reason: ".so 动态库" };
  }
  if (ext === ".dll" || ext === ".exe") {
    return { isSample: true, kind: "pe", recommendedMcp: "ghidra", reason: `${ext} PE 二进制` };
  }
  if (ext === ".dylib") {
    return { isSample: true, kind: "macho", recommendedMcp: "ghidra", reason: ".dylib Mach-O 库" };
  }
  if (ext === ".elf" || ext === ".o") {
    return { isSample: true, kind: "elf", recommendedMcp: "ghidra", reason: `${ext} ELF 二进制` };
  }

  if (ext && NON_SAMPLE_EXTENSIONS.has(ext)) {
    return { isSample: false, kind: null, recommendedMcp: null };
  }

  return classifyByMagic(filePath) ?? { isSample: false, kind: null, recommendedMcp: null };
}

function trimTrailingPunctuation(token: string): string {
  return token.replace(/[，。；：！？,.;:!?)）\]】>》]+$/g, "");
}

function unescapeShellSpaces(token: string): string {
  return token.replace(/\\ /g, " ");
}

/**
 * Extracts local filesystem paths from free-form user input and returns existing resolved paths.
 */
export function extractExistingFilePaths(text: string, cwd: string): string[] {
  const candidates: string[] = [];

  // 1. Quoted strings (handle dropped paths with spaces).
  const quotedRe = /(["'])([^"'\n]+)\1/g;
  for (const m of text.matchAll(quotedRe)) {
    const inner = m[2]?.trim();
    if (inner && (inner.includes("/") || inner.includes("\\") || inner.startsWith("~") || extname(inner))) {
      candidates.push(inner);
    }
  }

  // 2. Shell-escaped paths like `/Users/foo/my\ app.apk` (stop at CJK prose punctuation too).
  const escapedPathRe = /(?:~\/|\/|\.\.?\/)(?:[^\s\\，。；：！？（）【】《》"']|\\ )+/g;
  for (const m of text.matchAll(escapedPathRe)) {
    const unescaped = unescapeShellSpaces(m[0]);
    if (unescaped) {
      candidates.push(unescaped);
      const trimmed = trimTrailingPunctuation(unescaped);
      if (trimmed && trimmed !== unescaped) candidates.push(trimmed);
    }
  }

  // 3. Bare relative filenames with sample extensions (e.g. "分析 app.apk").
  const bareFileRe = /(?:^|[\s(（【\[])([^\s"'`<>|;&/\\]+?\.(?:apk|xapk|ipa|dex|jar|class|so|dll|exe|dylib|elf|app))(?=$|[\s,，.。;；!！?？)）\]】])/gi;
  for (const m of text.matchAll(bareFileRe)) {
    if (m[1]) candidates.push(m[1]);
  }

  const seen = new Set<string>();
  const existing: string[] = [];
  for (const raw of candidates) {
    try {
      const resolved = normalizeInputPath(raw, cwd);
      if (!seen.has(resolved) && existsSync(resolved)) {
        seen.add(resolved);
        existing.push(resolved);
      }
    } catch {
      // ignore invalid path syntax
    }
  }
  return existing;
}

/**
 * Detects the first existing reverse-engineering sample path mentioned in user input.
 */
export function detectSampleDrop(text: string, cwd: string): DetectedSampleDrop | null {
  for (const filePath of extractExistingFilePaths(text, cwd)) {
    const classification = classifyReverseSample(filePath);
    if (classification.isSample) {
      return { path: filePath, classification };
    }
  }
  return null;
}
