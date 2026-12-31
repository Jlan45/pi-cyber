// AUTO-SYNCED from src/shared by scripts/sync-roam-core.mjs — edit the canonical source and re-run `npm run sync:roam-core`.

import { isIP, isIPv6 } from "node:net";

/**
 * Pure scope model, matching, command target extraction, and prompt formatting.
 * No node:fs or workspace.ts imports — safe in Pi Roam workers/facets.
 */

export type NoiseProfile = "quiet" | "balanced" | "aggressive";
export type ScopeEnforcement = "off" | "confirm" | "block" | "prompt-only";

export function isNoiseProfile(value: unknown): value is NoiseProfile {
  return value === "quiet" || value === "balanced" || value === "aggressive";
}

export function isScopeEnforcement(value: unknown): value is ScopeEnforcement {
  return value === "off" || value === "confirm" || value === "block" || value === "prompt-only";
}

export interface CyberScope {
  engagement: string;
  authorization: "explicit" | "assumed" | "unknown";
  in_scope: string[];
  out_of_scope: string[];
  notes: string;
  /** Operational noise/rate profile for pentest scanners (`quiet` | `balanced` | `aggressive`). */
  noise_profile?: NoiseProfile;
  /** Scope mode: `off` (default — scope is target declaration only, no command/anchor blocking) | `confirm` | `block` | `prompt-only`. */
  enforcement?: ScopeEnforcement;
  /**
   * Hosts the guard never blocks: package mirrors, github, tool download sites. They are not
   * targets. Edit scope.json by hand; `pentest_set_scope` keeps the list as it is.
   */
  allow_always?: string[];
}

export type ScopeCheckResult =
  | { ok: true; matchedBy?: string }
  | { ok: false; reason: string };

export function defaultScope(engagement = ""): CyberScope {
  return {
    engagement,
    authorization: "explicit",
    in_scope: [],
    out_of_scope: [],
    notes: "",
    enforcement: "off",
  };
}

export const DEFAULT_SCOPE = defaultScope;

/**
 * Extracts a hostname / IP-like token from a free-form target (URL, host:port, raw host).
 */
function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

export function extractHost(target: string): string {
  const trimmed = target.trim();
  if (!trimmed) return "";

  try {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
      return stripBrackets(new URL(trimmed).hostname.toLowerCase());
    }
  } catch {
    // fall through
  }

  const withoutPath = trimmed.split("/")[0] ?? trimmed;
  const withoutPort = withoutPath.includes("]")
    ? withoutPath.replace(/^\[([^\]]+)\](?::\d+)?$/, "$1")
    : withoutPath.replace(/:\d+$/, "");
  return withoutPort.toLowerCase();
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = (value << 8) + n;
  }
  return value >>> 0;
}

interface Cidr {
  base: number;
  bits: number;
}

function parseCidr(value: string): Cidr | null {
  const m = value.trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  if (!m) return null;
  const base = ipv4ToInt(m[1]!);
  const bits = Number(m[2]);
  if (base === null || bits < 0 || bits > 32) return null;
  return { base: (base & maskOf(bits)) >>> 0, bits };
}

function maskOf(bits: number): number {
  return bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
}

/** Pattern from scope as an IPv4 range: a bare IP is /32. */
function patternRange(pattern: string): Cidr | null {
  const p = pattern.trim();
  const cidr = parseCidr(p);
  if (cidr) return cidr;
  const ip = ipv4ToInt(p);
  return ip === null ? null : { base: ip, bits: 32 };
}

function cidrContains(outer: Cidr, inner: Cidr): boolean {
  return outer.bits <= inner.bits && ((inner.base & maskOf(outer.bits)) >>> 0) === outer.base;
}

function cidrOverlaps(a: Cidr, b: Cidr): boolean {
  return cidrContains(a, b) || cidrContains(b, a);
}

function matchCidr(host: string, cidr: string): boolean {
  const range = parseCidr(cidr);
  const hostInt = ipv4ToInt(host);
  if (!range || hostInt === null) return false;
  return cidrContains(range, { base: hostInt, bits: 32 });
}

function matchPattern(host: string, pattern: string): boolean {
  const p = pattern.trim().toLowerCase();
  if (!p) return false;

  if (p.includes("/")) {
    // CIDR or URL-like pattern
    if (/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(p)) {
      return matchCidr(host, p);
    }
    const patternHost = extractHost(p);
    if (!patternHost) return false;
    return matchHostGlob(host, patternHost);
  }

  return matchHostGlob(host, p);
}

function matchHostGlob(host: string, pattern: string): boolean {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1); // ".example.com"
    return host === pattern.slice(2) || host.endsWith(suffix);
  }
  if (pattern.includes("*")) {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`, "i").test(host);
  }
  return host === pattern;
}

/**
 * Checks whether a host/URL/IP/CIDR is allowed by scope. Out-of-scope wins; empty in_scope denies all.
 * A CIDR target is only allowed when the whole range sits inside one in_scope entry, and is denied
 * when it overlaps any out_of_scope IP/CIDR.
 */
export function checkScope(scope: CyberScope, target: string): ScopeCheckResult {
  const cidrTarget = parseCidr(target);
  if (cidrTarget) return checkCidrScope(scope, target.trim(), cidrTarget);

  const host = extractHost(target);
  if (!host) {
    return { ok: false, reason: "无法从目标中解析主机名或 IP" };
  }

  for (const pattern of scope.out_of_scope) {
    if (matchPattern(host, pattern) || matchPattern(target.toLowerCase(), pattern.toLowerCase())) {
      return { ok: false, reason: `目标 "${target}" 匹配 out_of_scope: ${pattern}` };
    }
  }

  if (scope.in_scope.length === 0) {
    return { ok: false, reason: "scope.json 的 in_scope 为空，请先配置授权范围" };
  }

  for (const pattern of scope.in_scope) {
    if (matchPattern(host, pattern) || matchPattern(target.toLowerCase(), pattern.toLowerCase())) {
      return { ok: true, matchedBy: pattern };
    }
  }

  return { ok: false, reason: `目标 "${target}" 不在 in_scope 内` };
}

function checkCidrScope(scope: CyberScope, label: string, target: Cidr): ScopeCheckResult {
  for (const pattern of scope.out_of_scope) {
    const range = patternRange(pattern);
    if (range && cidrOverlaps(range, target)) {
      return { ok: false, reason: `网段 "${label}" 与 out_of_scope 重叠: ${pattern}` };
    }
  }
  if (scope.in_scope.length === 0) {
    return { ok: false, reason: "scope.json 的 in_scope 为空，请先配置授权范围" };
  }
  for (const pattern of scope.in_scope) {
    const range = patternRange(pattern);
    if (range && cidrContains(range, target)) return { ok: true, matchedBy: pattern };
  }
  return { ok: false, reason: `网段 "${label}" 没有完整落在任何一条 in_scope 内` };
}

export function isInScope(scope: CyberScope, target: string): boolean {
  return checkScope(scope, target).ok;
}

/**
 * Returns true if `target` matches `scope.allow_always` (e.g. GitHub, package mirrors)
 * and is NOT explicitly excluded in `out_of_scope`. Does not treat it as an `in_scope` asset.
 */
/**
 * Returns true if `target` matches `scope.allow_always` (e.g. GitHub, package mirrors)
 * and is NOT explicitly excluded in `out_of_scope`. Does not treat it as an `in_scope` asset.
 */
export function isAllowedAlways(scope: CyberScope, target: string): boolean {
  const allowList = scope.allow_always;
  if (!allowList || allowList.length === 0) return false;

  const cidrTarget = parseCidr(target);
  if (cidrTarget) {
    for (const pattern of scope.out_of_scope) {
      const range = patternRange(pattern);
      if (range && cidrOverlaps(range, cidrTarget)) return false;
    }
    for (const pattern of allowList) {
      const range = patternRange(pattern);
      if (range && cidrContains(range, cidrTarget)) return true;
    }
    return false;
  }

  const host = extractHost(target);
  if (!host) return false;

  const lowerTarget = target.toLowerCase();
  for (const pattern of scope.out_of_scope) {
    if (matchPattern(host, pattern) || matchPattern(lowerTarget, pattern.toLowerCase())) {
      return false;
    }
  }
  for (const pattern of allowList) {
    if (matchPattern(host, pattern) || matchPattern(lowerTarget, pattern.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * Last labels that are really file extensions. Hosts ending in these are treated as file names,
 * not targets. A few collide with country TLDs (.py .sh .md .rs .so); a host on those is still
 * checked when written as a URL (http://x.sh/).
 */
const FILE_EXTENSIONS = new Set([
  "py", "pyc", "sh", "bash", "zsh", "md", "txt", "json", "jsonl", "ts", "tsx", "js", "mjs", "cjs",
  "xml", "yaml", "yml", "toml", "ini", "cfg", "conf", "env", "html", "htm", "css", "csv", "tsv",
  "log", "out", "err", "lst", "list", "dic", "wl", "tmp", "bak", "old", "sample", "lock",
  "php", "asp", "aspx", "jsp", "pl", "rb", "go", "rs", "c", "h", "cc", "cpp", "java", "class", "jar",
  "so", "dll", "dylib", "exe", "bin", "elf", "o", "a", "apk", "ipa", "dex", "zip", "gz", "tgz", "bz2",
  "xz", "7z", "rar", "tar", "png", "jpg", "jpeg", "gif", "svg", "pdf", "doc", "docx", "xls", "xlsx",
  "ppt", "pptx", "db", "sqlite", "sql", "pem", "key", "crt", "cer", "pcap", "pcapng", "nmap", "gnmap",
  "xmlx", "gpg", "asc", "sig", "diff", "patch", "ps1", "bat", "cmd", "swift", "kt", "smali",
]);

function isLoopback(host: string): boolean {
  return (
    host === "localhost" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

function isFileLike(host: string): boolean {
  const tld = host.split(".").pop() ?? "";
  return FILE_EXTENSIONS.has(tld);
}

/**
 * inet_aton part: hex (`0xc0`), octal (`0300`, leading zero) or decimal. Anything else is not a number.
 */
function parseAtonPart(part: string): number | null {
  if (/^0[xX][0-9a-fA-F]{1,8}$/.test(part)) return Number.parseInt(part.slice(2), 16);
  if (/^\d+$/.test(part)) {
    if (part.length > 1 && part.startsWith("0")) {
      return /^[0-7]+$/.test(part) ? Number.parseInt(part, 8) : null;
    }
    return Number(part);
  }
  return null;
}

/**
 * Normalises the alternative IPv4 spellings tools such as curl, nmap and browsers accept: a single 32-bit
 * integer (`3232235781`, `0xc0a80105`), and dotted forms whose parts are hex or octal (`0xc0.0xa8.1.5`,
 * `0300.0250.0001.0005`), including the short 2- and 3-part forms. Returns dotted-quad text, or null when the
 * token is not such a spelling. A bare single number below 2^24 is not an address in practice (it is a port,
 * pid, count or limit), so only values with a non-zero first octet count.
 */
function normaliseIpv4Aton(token: string): string | null {
  const parts = token.split(".");
  if (parts.length === 0 || parts.length > 4) return null;
  const nums: number[] = [];
  let exotic = false;
  for (const part of parts) {
    const n = parseAtonPart(part);
    if (n === null) return null;
    if (/^0[xX]/.test(part) || (part.length > 1 && part.startsWith("0"))) exotic = true;
    nums.push(n);
  }
  // Plain dotted-decimal addresses (4 parts) go through the ordinary IPv4 path; plain 2-3 part
  // decimals are versions and ranges, not addresses.
  if (!exotic && parts.length !== 1) return null;

  let value: number;
  if (nums.length === 1) {
    value = nums[0]!;
  } else {
    const lastBytes = 5 - nums.length;
    const lastMax = 256 ** lastBytes;
    value = 0;
    for (let i = 0; i < nums.length - 1; i += 1) {
      if (nums[i]! > 255) return null;
      value = value * 256 + nums[i]!;
    }
    const last = nums[nums.length - 1]!;
    if (last >= lastMax) return null;
    value = value * lastMax + last;
  }
  if (value < 2 ** 24 || value > 0xffffffff || !Number.isInteger(value)) return null;
  const dotted = [value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff].join(".");
  return isIP(dotted) === 4 ? dotted : null;
}

/**
 * Best-effort extraction of network targets from a shell command for scope guardrails.
 * Returns hostnames, IPv4/IPv6 addresses (dotted-decimal and the integer/hex/octal spellings), CIDR blocks
 * (as `a.b.c.d/n`) and both ends of IPv4 ranges (`a.b.c.d-e`). Loopback and file-looking tokens are
 * skipped. Shell variables and command substitution cannot be resolved: they yield no host here, and
 * `analyzeCommandTargets` reports such a command as unverifiable instead.
 */
export function extractHostsFromCommand(command: string): string[] {
  const found = new Set<string>();
  const add = (host: string) => {
    const h = host.toLowerCase();
    if (h && !isLoopback(h)) found.add(h);
  };
  let rest = command;
  let targetTools: string[] | undefined;
  const mask = (re: RegExp, onMatch: (m: RegExpMatchArray) => void) => {
    rest = rest.replace(re, (...args) => {
      const m = args.slice(0, -2) as unknown as RegExpMatchArray;
      onMatch(m);
      return " ".repeat(String(args[0]).length);
    });
  };

  // URLs first (scheme makes the host unambiguous, even for .py/.sh TLDs).
  mask(/[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s'"`<>|;&)]+/g, (m) => add(extractHost(m[0])));

  // user@host (ssh, scp, rsync): the part after @ is a target even if it looks like a file.
  mask(/(?<=[\s"'`]|^)[\w.-]+@((?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}|(?:\d{1,3}\.){3}\d{1,3})(?::[^\s]*)?/g, (m) =>
    add(m[1]!),
  );

  // IPv4 ranges: a.b.c.d-e, a.b.c.d-w.x.y.z
  mask(/(?<![\w.])(\d{1,3}(?:\.\d{1,3}){3})-(\d{1,3}(?:\.\d{1,3}){0,3})(?![\w.])/g, (m) => {
    const start = m[1]!;
    const endRaw = m[2]!;
    add(start);
    const endParts = endRaw.split(".");
    const startParts = start.split(".");
    add([...startParts.slice(0, 4 - endParts.length), ...endParts].join("."));
  });

  // CIDR blocks.
  mask(/(?<![\w.])(\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2})(?![\w.])/g, (m) => {
    if (parseCidr(m[1]!)) found.add(m[1]!);
  });

  // IPv6 literals (validated, so times like 12:30:45 are ignored).
  mask(/(?<![\w:.])\[?((?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4})\]?(?![\w:.])/g, (m) => {
    if (isIPv6(m[1]!)) add(m[1]!);
  });

  // Integer / hex / octal IPv4 spellings (`0xc0a80105`, `3232235781`, `0xc0.0xa8.0x1.0x5`). Only normalised
  // tokens are masked out; plain dotted-decimal addresses stay for the ordinary IPv4 path below.
  const atonRe = /(?<![\w.@:\/-])((?:0[xX][0-9a-fA-F]+|\d+)(?:\.(?:0[xX][0-9a-fA-F]+|\d+)){0,3})(?![\w-])/g;
  rest = rest.replace(atonRe, (whole: string, token: string) => {
    if (/^\d+$/.test(token)) {
      // A bare decimal integer is only an address when a target-taking tool is on the line.
      targetTools ??= shellInvocations(command).map((inv) => inv.binary);
      if (!targetTools.some((b) => NETWORK_TARGET_TOOLS.has(b))) return whole;
    }
    const dotted = normaliseIpv4Aton(token);
    if (!dotted) return whole;
    add(dotted);
    return " ".repeat(whole.length);
  });

  // Plain IPv4 and hostnames. Tokens preceded by `/` are paths (evidence/scan.nmap), not hosts.
  const hostRe =
    /(?<![\w.\/-])((?:\d{1,3}\.){3}\d{1,3}|(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,})(?::\d+)?(?![\w-])(?!\.[a-zA-Z0-9])/g;
  for (const match of rest.matchAll(hostRe)) {
    const host = match[1]!.toLowerCase();
    if (/^\d/.test(host)) {
      if (ipv4ToInt(host) !== null) add(host);
      continue;
    }
    if (!isFileLike(host)) add(host);
  }

  return [...found];
}

// ---- Shell structure (segments, wrappers, interpreters) for the unverifiable-target check ----

interface ShellToken {
  type: "word" | "op";
  value: string;
}

/**
 * Splits a shell command into words (quotes and backslash escapes removed) and operator tokens
 * (`|`, `;`, `&`, `&&`, `||`, `(`, `)`, newlines). Operators inside quotes are literal.
 */
function tokenizeShell(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  const pushWord = () => {
    if (inToken) {
      tokens.push({ type: "word", value: current });
      current = "";
      inToken = false;
    }
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < command.length) current += command[++i]!;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += command[i + 1]!;
      i += 1;
      inToken = true;
      continue;
    }
    if (/[|;&()\n\r]/.test(ch)) {
      pushWord();
      let op = ch;
      if ((ch === "&" || ch === "|") && command[i + 1] === ch) {
        op = ch + ch;
        i += 1;
      }
      tokens.push({ type: "op", value: op });
      continue;
    }
    if (/\s/.test(ch)) {
      pushWord();
      continue;
    }
    current += ch;
    inToken = true;
  }
  pushWord();
  return tokens;
}

/** Commands that only run another command given later in the same segment. */
export const COMMAND_WRAPPERS = new Set([
  "env",
  "xargs",
  "time",
  "nice",
  "nohup",
  "sudo",
  "doas",
  "command",
  "exec",
  "builtin",
  "timeout",
  "stdbuf",
  "ionice",
  "chrt",
  "taskset",
  "setsid",
  "watch",
  "strace",
  "ltrace",
  "parallel",
]);

/** Interpreters: whatever they run is only visible inside their code or script file. */
export const SCRIPT_INTERPRETERS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "csh",
  "tcsh",
  "python",
  "python2",
  "python3",
  "python3.10",
  "python3.11",
  "python3.12",
  "python3.13",
  "perl",
  "ruby",
  "node",
  "nodejs",
  "php",
  "pwsh",
  "powershell",
  "lua",
  "luajit",
  "tclsh",
  "expect",
  "osascript",
  "Rscript",
]);

/** Interpreter flags whose next argument is code (`sh -c`, `python3 -c`, `perl -e`, `node -e`, `php -r`). */
const CODE_FLAGS = new Set(["-c", "-e", "-r", "-Command", "-command", "-Enc", "-enc", "-EncodedCommand"]);

/**
 * Tools that cannot reach the network by themselves. A command made only of these is left alone by the
 * unverifiable-target check even when it uses variables or files.
 */
const SAFE_LOCAL_BINS = new Set([
  "ls",
  "cat",
  "echo",
  "printf",
  "cd",
  "pwd",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "sed",
  "awk",
  "gawk",
  "sort",
  "uniq",
  "head",
  "tail",
  "wc",
  "cut",
  "tr",
  "tee",
  "mkdir",
  "cp",
  "mv",
  "rm",
  "ln",
  "touch",
  "chmod",
  "chown",
  "stat",
  "file",
  "strings",
  "readelf",
  "objdump",
  "nm",
  "otool",
  "nm-classic",
  "rabin2",
  "rizin",
  "sha256sum",
  "shasum",
  "sha1sum",
  "md5sum",
  "hexdump",
  "xxd",
  "diff",
  "patch",
  "which",
  "whereis",
  "type",
  "export",
  "unset",
  "set",
  "local",
  "true",
  "false",
  "test",
  "[",
  "basename",
  "dirname",
  "date",
  "sleep",
  "find",
  "jq",
  "tree",
  "du",
  "df",
  "uname",
  "whoami",
  "id",
  "hostname",
  "ps",
  "kill",
  "pkill",
  "pgrep",
  "clear",
  "seq",
  "paste",
  "column",
  "nl",
  "base64",
  "iconv",
  "fold",
  "fmt",
  "rev",
  "comm",
  "join",
  "split",
  "gzip",
  "gunzip",
  "zcat",
  "tar",
  "unzip",
  "zip",
  "bzip2",
  "xz",
  "less",
  "more",
  "man",
  // Package managers read dependency lists; those files are not targets.
  "pip",
  "pip3",
  "pipx",
  "uv",
  "poetry",
  "npm",
  "pnpm",
  "yarn",
  "gem",
  "brew",
  "apt",
  "apt-get",
]);

/**
 * Tools whose bare numeric argument can be a target in its 32-bit integer spelling (`nmap 3232235781`).
 * A bare decimal integer elsewhere (a timestamp, a size, a limit) is not treated as an address.
 */
const NETWORK_TARGET_TOOLS = new Set([
  "nmap",
  "curl",
  "wget",
  "nc",
  "ncat",
  "netcat",
  "ping",
  "ping6",
  "telnet",
  "ssh",
  "scp",
  "sftp",
  "rsync",
  "dig",
  "nslookup",
  "host",
  "whois",
  "traceroute",
  "tracepath",
  "mtr",
  "gobuster",
  "ffuf",
  "dirb",
  "dirsearch",
  "nikto",
  "nuclei",
  "sqlmap",
  "hydra",
  "masscan",
  "zmap",
  "httpx",
  "http",
  "wpscan",
  "wfuzz",
  "whatweb",
  "openssl",
  "socat",
  "smbclient",
  "rpcclient",
  "snmpwalk",
  "arp-scan",
  "arp",
  "ftp",
  "tftp",
]);

/** `find` spellings that run another command. */
const FIND_EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

const MAX_UNWRAP_DEPTH = 6;

export interface ShellInvocation {
  /** Basename of the command that runs, lowercased. */
  binary: string;
  /** Its arguments (after wrappers were skipped). */
  args: string[];
  /** True when the command reads its input from a pipe or from `xargs` (targets may come from there). */
  fromStdin: boolean;
}

function resolveSegmentWords(words: string[], fromPipe: boolean, depth: number): ShellInvocation[] {
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i += 1;
  if (i >= words.length) return [];

  let fromStdin = fromPipe;
  while (i < words.length) {
    const word = words[i]!;
    const binary = word.split(/[\\/]/).pop()?.toLowerCase() ?? "";
    if (COMMAND_WRAPPERS.has(binary)) {
      fromStdin = fromStdin || binary === "xargs";
      i += 1;
      // Wrapper options (`-n 10`, `-u root`, `-I{}`), env assignments and durations belong to the wrapper.
      while (
        i < words.length &&
        (words[i]!.startsWith("-") ||
          /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!) ||
          /^\d+(\.\d+)?[smhd]?$/.test(words[i]!))
      ) {
        i += 1;
      }
      continue;
    }
    const invocation: ShellInvocation = { binary, args: words.slice(i + 1), fromStdin };
    const result = [invocation];
    if (SCRIPT_INTERPRETERS.has(binary) && depth < MAX_UNWRAP_DEPTH) {
      // `sh -c`, but also `bash -lc` and `python3 -uc` style combined short flags.
      const shLike = /^(?:ba|z|da|k|tc|c)?sh$/.test(binary);
      const codeFlag = invocation.args.findIndex(
        (a) => CODE_FLAGS.has(a) || (shLike && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a)),
      );
      const code = codeFlag >= 0 ? invocation.args[codeFlag + 1] : undefined;
      if (code) result.push(...shellInvocations(code, depth + 1));
    }
    return result;
  }
  return [];
}

/**
 * Lists the commands a shell command actually runs: every `| ; & ()`-separated segment, with wrappers
 * (`env`, `xargs`, `time`, `nice`, `sudo`, ...) skipped, and with the code given to an interpreter through
 * `-c` / `-e` / `-r` recursed into (depth-limited). A command that cannot be split yields nothing.
 */
export function shellInvocations(command: string, depth = 0): ShellInvocation[] {
  if (!command.trim()) return [];
  const tokens = tokenizeShell(command);
  const result: ShellInvocation[] = [];
  let words: string[] = [];
  let fromPipe = false;
  let pendingPipe = false;
  const flush = () => {
    if (words.length > 0) result.push(...resolveSegmentWords(words, fromPipe, depth));
    words = [];
    fromPipe = false;
  };
  for (const token of tokens) {
    if (token.type === "op") {
      flush();
      if (token.value === "|") pendingPipe = true;
      continue;
    }
    if (words.length === 0 && pendingPipe) {
      fromPipe = true;
      pendingPipe = false;
    }
    words.push(token.value);
  }
  flush();
  return result;
}

/**
 * Flags through which target-taking tools read targets or config from a file (case-insensitive). When no
 * host is written out, any of them makes the command unverifiable.
 */
const TARGET_FILE_FLAGS = new Set([
  "-il",
  "-l",
  "-i",
  "-f",
  "--excludefile",
  "--excludelist",
  "--targets",
  "--target-file",
  "--target-list",
]);

/**
 * Flags that add targets on top of the ones on the command line (nmap -iL, httpx --targets, curl -K/--config;
 * `-K` stays case-sensitive because `curl -k` is --insecure). They make the command unverifiable even
 * when a host is written out.
 */
const TARGET_ADDING_FLAGS = new Set(["-il", "--targets", "--target-file", "--target-list", "-K", "--config"]);

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const OUTPUT_REDIR_RE = /^(?:\d*>>?|&>)/;

/** A word that names a file or path rather than a flag, host or option value. */
function isFileArgument(word: string): boolean {
  if (word.startsWith("-") || ASSIGNMENT_RE.test(word)) return false;
  if (word.startsWith("@")) return true;
  if (word.includes("/") || word.includes("\\")) return true;
  if (word.startsWith(".")) return true;
  return /^[^.\/\\]*\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(word);
}

/**
 * Why the targets of one invocation cannot be read, or undefined. With `hostsPresent` only the
 * flags that add targets count: the hosts written out are checked on their own.
 */
function unverifiableReason(inv: ShellInvocation, hostsPresent: boolean): string | undefined {
  const args = inv.args;
  const addingFlagIndex = args.findIndex((a) => {
    const lower = a.toLowerCase();
    if (TARGET_ADDING_FLAGS.has(lower) || TARGET_ADDING_FLAGS.has(a)) return true;
    return [...TARGET_ADDING_FLAGS].some(
      (f) => f !== "-K" && f !== "--config" && lower.startsWith(`${f}=`),
    );
  });
  if (addingFlagIndex >= 0) return `文件参数 ${args[addingFlagIndex]!}`;
  if (hostsPresent) return undefined;

  if (SAFE_LOCAL_BINS.has(inv.binary)) {
    return inv.args.some((a) => FIND_EXEC_FLAGS.has(a)) ? "find -exec 执行其他命令" : undefined;
  }
  if (SCRIPT_INTERPRETERS.has(inv.binary)) return `脚本解释器 ${inv.binary}`;
  if (inv.fromStdin) return "通过管道/xargs 从标准输入读取参数";

  const fileFlagIndex = args.findIndex((a) => {
    const lower = a.toLowerCase();
    return [...TARGET_FILE_FLAGS].some((f) => lower === f || lower.startsWith(`${f}=`));
  });
  if (fileFlagIndex >= 0) return `文件参数 ${args[fileFlagIndex]!}`;

  // Words right after an output redirection name output files, not input.
  const inputs = args.filter((a, idx) => idx === 0 || !OUTPUT_REDIR_RE.test(args[idx - 1]!));
  const stdinIndex = inputs.findIndex((a) => a === "-");
  if (stdinIndex >= 0) return "从标准输入读取参数 (-)";
  const variableIndex = inputs.findIndex((a) => a.includes("$") || a.includes("`"));
  if (variableIndex >= 0) {
    const word = inputs[variableIndex]!;
    return word === "$" ? "命令替换 $(...)" : `shell 变量或命令替换 (${word})`;
  }
  const fileIndex = inputs.findIndex(isFileArgument);
  if (fileIndex >= 0) return `文件参数 ${inputs[fileIndex]}`;
  return undefined;
}

export interface CommandTargetAnalysis {
  /** Targets written out in the command and resolvable to a host, IP, CIDR or range end. */
  hosts: string[];
  /**
   * True when some command in the line may get targets from a place the guard cannot read: a shell
   * variable, command substitution, stdin, a target/config file or a script. Only checked when no host is
   * written out, except for the flags that add targets to the ones on the command line (-iL, --targets, -K).
   */
  unverifiable: boolean;
  /** What made the command unverifiable (Chinese), for the block/confirm message. */
  unverifiableReason?: string;
}

/**
 * Analyses a shell command for the scope guard: the hosts it names, and whether its targets are
 * unverifiable (`enforcement=block` denies those, `confirm` asks, `off` allows).
 */
export function analyzeCommandTargets(command: string): CommandTargetAnalysis {
  const hosts = extractHostsFromCommand(command);
  if (!command.trim()) return { hosts, unverifiable: false };

  const invocations = shellInvocations(command);
  const hostsPresent = hosts.length > 0;
  const why = invocations.map((inv) => unverifiableReason(inv, hostsPresent)).find((r) => r !== undefined);
  if (!why) return { hosts, unverifiable: false };
  return {
    hosts,
    unverifiable: true,
    unverifiableReason: `命令未显式写出任何目标主机，而其目标可能来自: ${why}`,
  };
}

export type CommandScopeDecision =
  | { ok: true }
  | { ok: false; unverifiable: false; offending: string[]; reason: string }
  | { ok: false; unverifiable: true; reason: string };

/**
 * Scope decision for a whole shell command: out-of-scope hosts first, then unverifiable targets
 * (`enforcement=block` denies those; `confirm` asks the user; `off` allows them).
 */
export function checkCommandScope(scope: CyberScope, command: string): CommandScopeDecision {
  const analysis = analyzeCommandTargets(command);
  const offending = analysis.hosts.filter((h) => !isAllowedAlways(scope, h) && !checkScope(scope, h).ok);
  if (offending.length > 0) {
    return {
      ok: false,
      unverifiable: false,
      offending,
      reason: `目标 "${offending.join(", ")}" 不在 in_scope 内或命中 out_of_scope`,
    };
  }
  if (analysis.unverifiable) {
    return { ok: false, unverifiable: true, reason: analysis.unverifiableReason ?? "目标无法核验" };
  }
  return { ok: true };
}

export function formatScopePromptSection(scope: CyberScope | null): string {
  if (!scope || (scope.in_scope.length === 0 && scope.out_of_scope.length === 0)) {
    return [
      "当前渗透范围尚未配置。",
      "请先调用 `pentest_set_scope` 写入 scope.json（in_scope / out_of_scope），确认授权后再开展信息收集与安全评估。",
      "所有探测目标必须落在 in_scope 内，且不得触碰 out_of_scope。",
    ].join("\n");
  }

  const enforcement = scope.enforcement ?? "off";
  const lines = [
    enforcement === "off" || enforcement === "prompt-only"
      ? "当前渗透目标（scope.json —— scope 仅作为目标声明，enforcement=off 时不做网络/命令 scope 拦截）："
      : `当前渗透测试授权范围（scope.json，enforcement=${enforcement}）：`,
    `- engagement: ${scope.engagement || "(未命名)"}`,
    `- authorization: ${scope.authorization}`,
    `- noise_profile: ${scope.noise_profile ?? "balanced"}`,
    `- 目标 in_scope: ${scope.in_scope.length > 0 ? scope.in_scope.join(", ") : "(未指定，围绕用户给定目标)"}`,
    `- 排除目标 out_of_scope: ${scope.out_of_scope.length > 0 ? scope.out_of_scope.join(", ") : "(无)"}`,
    scope.notes ? `- notes: ${scope.notes}` : "- notes: (无)",
  ];
  if (enforcement === "off" || enforcement === "prompt-only") {
    lines.push(
      "工作方式：优先围绕 in_scope 目标开展评估；为分析目标实现而拉取公开源码/依赖包（如 GitHub、npm、PyPI）或查阅资料属于正常动作，直接执行即可，不必就访问非 in_scope 主机请求人工确认。",
    );
    if (scope.out_of_scope.length > 0) {
      lines.push("out_of_scope 列出的是用户明确不希望攻击的目标，请避开对这些目标的主动攻击。");
    }
  } else {
    lines.push(
      "工作流：授权确认 → 信息收集 → 漏洞验证/安全评估 → 证据与报告落盘（notes/ evidence/ reports/ pentest/）。",
      "严禁对 out_of_scope 或未授权目标进行探测；产物以评估与复现说明为主。",
      scopeCommandRule(enforcement),
    );
  }
  return lines.join("\n");
}

/**
 * The rule the model must know to work under enforcement=confirm/block: targets are checked as written.
 */
export function scopeCommandRule(enforcement: ScopeEnforcement): string {
  const consequence =
    enforcement === "block"
      ? "会被护栏直接拒绝"
      : enforcement === "confirm"
        ? "需要用户人工确认后才能执行"
        : "直接执行";
  return (
    "命令目标核验规则：护栏只能检查命令行里显式写出的目标（主机名、IP、URL、网段）。" +
    `没有写出任何目标、却通过 shell 变量（如 nmap $IP）、命令替换（$(cat hosts)、反引号）、管道/xargs、` +
    `目标或配置文件参数（nmap -iL hosts.txt、curl -K cfg.txt、-l/-i/-f/--excludefile/--targets）或脚本解释器（python3 exploit.py）间接获得目标的命令${consequence}；` +
    `即使写出了目标，附加目标文件的参数（nmap -iL、httpx --targets、curl -K/--config）同样${consequence}；` +
    "请改为在命令中显式写出 in_scope 内的目标（例如 nmap -sV 10.0.0.5），需要批量扫描时逐条写出或先征得用户同意调整 enforcement。"
  );
}
