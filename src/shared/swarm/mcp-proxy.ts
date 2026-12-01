import { defineTool, type ExtensionToolContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { AsyncSemaphore } from "./semaphore.ts";

export const DEFAULT_MCP_SERVER_CONCURRENCY: Record<string, number> = {
  ida_pro: 1,
  ghidra: 1,
  rizin: 2,
  jadx: 2,
  apk: 2,
  ipa: 2,
};

const MUTATING_MCP_PATTERNS: readonly RegExp[] = [
  /(?:^|_)rename(?:_|$)/i,
  /(?:^|_)set_/i,
  /(?:^|_)create_/i,
  /(?:^|_)delete(?:_|$)/i,
  /(?:^|_)remove_/i,
  /(?:^|_)patch(?:_|$)/i,
  /(?:^|_)write(?:_|$)/i,
  /(?:^|_)edit(?:_|$)/i,
  /(?:^|_)modify(?:_|$)/i,
  /(?:^|_)update_/i,
  /(?:^|_)undefine(?:_|$)/i,
  /(?:^|_)define_/i,
  /(?:^|_)make_/i,
  /(?:^|_)apply_/i,
  /(?:^|_)import_/i,
  /(?:^|_)clear_/i,
  /(?:^|_)add_comment/i,
  /(?:^|_)retype/i,
  /(?:^|_)execute(?:_|$)/i,
  /(?:^|_)run_script/i,
  /(?:^|_)eval(?:_|$)/i,
  /(?:^|_)exec(?:_|$)/i,
  /(?:^|_)save(?:_|$)/i,
  /(?:^|_)close(?:_|$)/i,
  /(?:^|_)kill(?:_|$)/i,
  /(?:^|_)stop(?:_|$)/i,
  /(?:^|_)start(?:_|$)/i,
  /(?:^|_)attach(?:_|$)/i,
  /(?:^|_)resume(?:_|$)/i,
  /(?:^|_)step(?:_|$)/i,
  /(?:^|_)breakpoint/i,
  /(?:^|_)upload(?:_|$)/i,
  /(?:^|_)install(?:_|$)/i,
  /(?:^|_)uninstall(?:_|$)/i,
  /(?:^|_)push(?:_|$)/i,
  /(?:^|_)decode_apk(?:_|$)/i,
  /(?:^|_)load_apk(?:_|$)/i,
];

export interface McpToolAccessDecision {
  isMcp: boolean;
  server?: string;
  method?: string;
  allowed: boolean;
  reason?: string;
}

export function isMutatingMcpMethod(methodName: string): boolean {
  return MUTATING_MCP_PATTERNS.some((re) => re.test(methodName));
}

/**
 * Classifies an MCP tool name (`mcp__<server>__<method>`) for Swarm worker read-only safety.
 */
export function classifyMcpToolAccess(toolName: string): McpToolAccessDecision {
  if (!toolName.startsWith("mcp__")) {
    return { isMcp: false, allowed: false };
  }
  const rest = toolName.slice("mcp__".length);
  const sepIdx = rest.indexOf("__");
  if (sepIdx <= 0) {
    return { isMcp: true, allowed: false, reason: "invalid_mcp_tool_name" };
  }
  const server = rest.slice(0, sepIdx);
  const method = rest.slice(sepIdx + 2);
  if (!method) {
    return { isMcp: true, server, allowed: false, reason: "missing_mcp_method" };
  }
  if (isMutatingMcpMethod(method)) {
    return {
      isMcp: true,
      server,
      method,
      allowed: false,
      reason: "mutating/unsafe MCP tool blocked for worker; submit a blackboard proposal instead",
    };
  }
  return { isMcp: true, server, method, allowed: true };
}

export function createMcpServerSemaphores(
  overrides?: Record<string, number>,
): Map<string, AsyncSemaphore> {
  const map = new Map<string, AsyncSemaphore>();
  const merged = { ...DEFAULT_MCP_SERVER_CONCURRENCY, ...(overrides ?? {}) };
  for (const [server, limit] of Object.entries(merged)) {
    map.set(server, new AsyncSemaphore(limit));
  }
  return map;
}

function getOrCreateServerSemaphore(
  semaphores: Map<string, AsyncSemaphore>,
  server: string,
): AsyncSemaphore {
  let sem = semaphores.get(server);
  if (!sem) {
    const limit = DEFAULT_MCP_SERVER_CONCURRENCY[server] ?? 2;
    sem = new AsyncSemaphore(limit);
    semaphores.set(server, sem);
  }
  return sem;
}

function buildIdaReadonlyPythonCode(
  action: "info" | "list_functions" | "decompile" | "disassemble" | "xrefs_to" | "strings",
  target: string,
  limit: number,
): string {
  const targetJson = JSON.stringify(target);
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  return [
    "import json, idaapi, idautils, idc",
    `ACTION = ${JSON.stringify(action)}`,
    `TARGET = ${targetJson}`,
    `LIMIT = ${safeLimit}`,
    "def _resolve_ea(t):",
    "  if not t: return idc.BADADDR",
    "  t = t.strip()",
    "  try:",
    "    return int(t, 16) if t.lower().startswith('0x') else int(t)",
    "  except Exception:",
    "    return idc.get_name_ea_simple(t)",
    "if ACTION == 'info':",
    "  out = {'input_file': idaapi.get_input_file_path(), 'imagebase': hex(idaapi.get_imagebase()), 'entry': hex(idc.get_inf_attr(idc.INF_START_EA)), 'proc': idaapi.get_inf_structure().procname, 'funcs': len(list(idautils.Functions()))}",
    "  print(json.dumps(out, ensure_ascii=False))",
    "elif ACTION == 'list_functions':",
    "  needle = TARGET.lower()",
    "  res = []",
    "  for ea in idautils.Functions():",
    "    nm = idc.get_func_name(ea) or hex(ea)",
    "    if needle and needle not in nm.lower() and needle not in hex(ea).lower(): continue",
    "    res.append({'ea': hex(ea), 'name': nm})",
    "    if len(res) >= LIMIT: break",
    "  print(json.dumps(res, ensure_ascii=False))",
    "elif ACTION == 'decompile':",
    "  import ida_hexrays",
    "  ea = _resolve_ea(TARGET)",
    "  if ea == idc.BADADDR: raise ValueError(f'Unknown target: {TARGET}')",
    "  cf = ida_hexrays.decompile(ea)",
    "  print(str(cf))",
    "elif ACTION == 'disassemble':",
    "  ea = _resolve_ea(TARGET)",
    "  if ea == idc.BADADDR: raise ValueError(f'Unknown target: {TARGET}')",
    "  f = idaapi.get_func(ea)",
    "  start = f.start_ea if f else ea",
    "  end = f.end_ea if f else (ea + 0x100)",
    "  lines = []",
    "  for insn_ea in idautils.Heads(start, end):",
    "    lines.append(f'{hex(insn_ea)}: {idc.generate_disasm_line(insn_ea, 0)}')",
    "    if len(lines) >= LIMIT: break",
    "  print('\\n'.join(lines))",
    "elif ACTION == 'xrefs_to':",
    "  ea = _resolve_ea(TARGET)",
    "  if ea == idc.BADADDR: raise ValueError(f'Unknown target: {TARGET}')",
    "  res = []",
    "  for xr in idautils.XrefsTo(ea, 0):",
    "    res.append({'from': hex(xr.frm), 'func': idc.get_func_name(xr.frm) or '', 'type': xr.type})",
    "    if len(res) >= LIMIT: break",
    "  print(json.dumps(res, ensure_ascii=False))",
    "elif ACTION == 'strings':",
    "  needle = TARGET.lower()",
    "  res = []",
    "  for s in idautils.Strings():",
    "    val = str(s)",
    "    if needle and needle not in val.lower(): continue",
    "    res.append({'ea': hex(s.ea), 'value': val[:200]})",
    "    if len(res) >= LIMIT: break",
    "  print(json.dumps(res, ensure_ascii=False))",
  ].join("\n");
}

/**
 * Wraps the Coordinator session's live read-only MCP tools (`mcp__*`) into serialized/queued
 * proxy ToolDefinitions for Reverse workers — zero duplicate Ghidra/IDA/jadx processes spawned.
 */
export function buildReverseMcpProxyTools(
  parentCtx: Pick<ExtensionToolContext, "tools" | "executeTool"> | undefined,
  semaphores: Map<string, AsyncSemaphore>,
  options?: {
    allowedServers?: string[];
    onToolCall?: (toolName: string) => void;
  },
): {
  tools: ToolDefinition[];
  attachedNames: string[];
  blockedNames: string[];
} {
  const tools: ToolDefinition[] = [];
  const attachedNames: string[] = [];
  const blockedNames: string[] = [];

  if (!parentCtx?.tools || !parentCtx.executeTool) {
    return { tools, attachedNames, blockedNames };
  }

  const allowedServers = options?.allowedServers
    ? new Set(options.allowedServers.map((s) => s.toLowerCase()))
    : null;

  let hasIdaExecutePython = false;

  for (const parentTool of parentCtx.tools) {
    const decision = classifyMcpToolAccess(parentTool.name);
    if (!decision.isMcp) continue;
    if (allowedServers && decision.server && !allowedServers.has(decision.server.toLowerCase())) {
      continue;
    }
    if (parentTool.name === "mcp__ida_pro__execute_python") {
      hasIdaExecutePython = true;
    }
    if (!decision.allowed || !decision.server) {
      blockedNames.push(parentTool.name);
      continue;
    }

    const sem = getOrCreateServerSemaphore(semaphores, decision.server);
    const executeTool = parentCtx.executeTool;
    const toolName = parentTool.name;

    const proxy = defineTool({
      name: toolName,
      defaultActive: true,
      label: parentTool.label || toolName,
      description: `[Shared Read-Only MCP Proxy via Coordinator] ${parentTool.description}`,
      parameters: parentTool.parameters as TSchema,
      async execute(_toolCallId, params, signal) {
        options?.onToolCall?.(toolName);
        const outcome = await sem.run(
          () => executeTool(toolName, params, { signal }),
          signal,
        );
        if (outcome.isError) {
          const errText =
            outcome.result?.content
              ?.filter((c): c is { type: "text"; text: string } => c.type === "text")
              .map((c) => c.text)
              .join("\n") || "MCP tool error";
          throw new Error(errText);
        }
        return {
          content: outcome.result.content,
          details: outcome.result.details,
        };
      },
    });

    tools.push(proxy as unknown as ToolDefinition);
    attachedNames.push(toolName);
  }

  if (hasIdaExecutePython && (!allowedServers || allowedServers.has("ida_pro"))) {
    const sem = getOrCreateServerSemaphore(semaphores, "ida_pro");
    const executeTool = parentCtx.executeTool;
    const idaReadonlyName = "mcp__ida_pro__readonly_query";
    const idaReadonlyTool = defineTool({
      name: idaReadonlyName,
      defaultActive: true,
      label: "IDA Pro Read-Only Query",
      description:
        "[Shared Read-Only IDA Proxy] 固定模板只读查询 IDA 数据库（info / list_functions / decompile / disassemble / xrefs_to / strings），禁止修改 IDB。",
      parameters: Type.Object({
        action: Type.Union([
          Type.Literal("info"),
          Type.Literal("list_functions"),
          Type.Literal("decompile"),
          Type.Literal("disassemble"),
          Type.Literal("xrefs_to"),
          Type.Literal("strings"),
        ]),
        target: Type.Optional(
          Type.String({ description: "函数名、十六进制地址（如 0x401000）或过滤子串" }),
        ),
        limit: Type.Optional(Type.Number({ minimum: 1, maximum: 200 })),
      }),
      async execute(_toolCallId, params, signal) {
        options?.onToolCall?.(idaReadonlyName);
        const code = buildIdaReadonlyPythonCode(
          params.action,
          params.target ?? "",
          params.limit ?? 50,
        );
        const outcome = await sem.run(
          () => executeTool("mcp__ida_pro__execute_python", { code }, { signal }),
          signal,
        );
        if (outcome.isError) {
          const errText =
            outcome.result?.content
              ?.filter((c): c is { type: "text"; text: string } => c.type === "text")
              .map((c) => c.text)
              .join("\n") || "IDA Pro readonly query error";
          throw new Error(errText);
        }
        return {
          content: outcome.result.content,
          details: outcome.result.details,
        };
      },
    });
    tools.push(idaReadonlyTool as unknown as ToolDefinition);
    attachedNames.push(idaReadonlyName);
  }

  return { tools, attachedNames, blockedNames };
}
