import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatMcpCheckReport, checkCyberTools } from "../src/shared/mcp-check.ts";

interface CliOptions {
  names: string[];
  timeoutSec?: number;
  targetPath?: string;
  json: boolean;
  help: boolean;
}

function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { names: [], json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--timeout" && i + 1 < argv.length) {
      const val = Number(argv[++i]);
      if (!Number.isFinite(val) || val <= 0) {
        throw new Error(`无效的 --timeout 参数: ${argv[i]}`);
      }
      opts.timeoutSec = val;
    } else if (arg.startsWith("--timeout=")) {
      const val = Number(arg.slice("--timeout=".length));
      if (!Number.isFinite(val) || val <= 0) {
        throw new Error(`无效的 --timeout 参数: ${arg}`);
      }
      opts.timeoutSec = val;
    } else if (arg === "--target" && i + 1 < argv.length) {
      opts.targetPath = resolve(argv[++i]!);
    } else if (arg.startsWith("--target=")) {
      opts.targetPath = resolve(arg.slice("--target=".length));
    } else if (arg.startsWith("-")) {
      throw new Error(`未知参数: ${arg}`);
    } else {
      opts.names.push(arg);
    }
  }
  return opts;
}

function printHelp(): void {
  console.log(
    [
      "用法: node scripts/check-reverse-mcp.ts [工具名...] [选项]",
      "",
      "真实拉起 extensions/reverse/tools.json 中配置的逆向 MCP 并执行 JSON-RPC 握手检查。",
      "",
      "选项:",
      "  --timeout <秒>   单个工具的检查超时上限（默认取配置与 90s 的较小值）",
      "  --target <路径>  指定探测用的二进制目标（默认使用临时生成的最小 ELF64）",
      "  --json           以 JSON 输出检查结果",
      "  -h, --help       显示帮助",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const configPath = join(rootDir, "extensions", "reverse", "tools.json");

  const controller = new AbortController();
  const onSignal = () => {
    controller.abort();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    const report = await checkCyberTools({
      configPath,
      names: opts.names.length > 0 ? opts.names : undefined,
      targetPath: opts.targetPath,
      timeoutSec: opts.timeoutSec,
      signal: controller.signal,
      onProgress: opts.json
        ? undefined
        : (ev) => {
            if (ev.phase === "start") {
              process.stderr.write(`[${ev.index}/${ev.total}] 检查 ${ev.name} ...\n`);
            }
          },
    });

    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatMcpCheckReport(report.results, { toolPathsFile: report.toolPathsFile }));
    }

    const allOk = report.results.every((r) => r.ok);
    process.exitCode = allOk ? 0 : 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`检查失败: ${msg}`);
  process.exitCode = 1;
});
