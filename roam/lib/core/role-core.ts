// AUTO-SYNCED from src/shared by scripts/sync-roam-core.mjs — edit the canonical source and re-run `npm run sync:roam-core`.

import {
  detectNoisyCommandInQuietMode,
  formatDataEnvelopePromptRule,
  parseSimpleCommandArgv,
} from "./pentest-guard.ts";
import {
  analyzeCommandTargets,
  checkScope,
  isAllowedAlways,
  scopeCommandRule,
  type CyberScope,
} from "./scope-core.ts";
import type {
  PentestWorkerRole,
  ReverseWorkerRole,
  SwarmMode,
  SwarmWorkerRole,
} from "./swarm-types.ts";

/**
 * Pure role metadata, worker bash guards, and Pi Roam worker prompt builder.
 * No host package imports, no fs imports, and no imports from profiles.ts / blackboard.ts.
 */

export interface RoleProfileMeta {
  role: SwarmWorkerRole;
  mode: SwarmMode;
  label: string;
  description: string;
  defaultTopics: readonly string[];
  defaultMaxTurns: number;
  instructions: string;
}

export const PENTEST_ROLE_PROFILES: Record<PentestWorkerRole, RoleProfileMeta> = {
  "recon-network": {
    role: "recon-network",
    mode: "pentest",
    label: "网络侦察兵",
    description: "负责端口扫描、服务识别、ASN/CIDR 测绘与资产去重入账",
    defaultTopics: ["network", "infra", "directive"],
    defaultMaxTurns: 12,
    instructions:
      "聚焦端口、协议栈与基础设施指纹；先用 `board_claim` 锁住子网/主机再扫，发现写入 `pentest_record_assets` 并发布 `fact`（topic=`network`, key=`port:<host>:<port>`）和给 web/vuln 的 `lead`。",
  },
  "recon-web": {
    role: "recon-web",
    mode: "pentest",
    label: "Web 测绘兵",
    description: "负责 HTTP 指纹、虚拟主机、目录路由与接口端点发现",
    defaultTopics: ["web", "network", "directive"],
    defaultMaxTurns: 14,
    instructions:
      "聚焦 HTTP 响应头、WAF 指纹、隐藏路由与 API 端点；严格遵守限速与噪音档位；将存活站点写入 `pentest_record_assets` 并通过 `board_post` 发布高价值接口 `lead`。",
  },
  "surface-analyst": {
    role: "surface-analyst",
    mode: "pentest",
    label: "攻击面分析员",
    description: "负责梳理参数、认证鉴权边界、上传点、SSRF/SQLi/IDOR 高风险点",
    defaultTopics: ["web", "surface", "vuln", "directive"],
    defaultMaxTurns: 14,
    instructions:
      "基于已有证据或轻量化 HTTP 请求枚举输入参数、会话逻辑与权限模型，按攻击面生成精准验证假设（`lead` targetRole=`vuln-verifier`）并记录 `pentest_record_coverage`。",
  },
  "vuln-verifier": {
    role: "vuln-verifier",
    mode: "pentest",
    label: "漏洞验证员",
    description: "执行最小化 PoC 复现、5 轴证伪核验与结构化漏洞登记",
    defaultTopics: ["vuln", "surface", "web", "directive"],
    defaultMaxTurns: 14,
    instructions:
      "仅对已有高价值线索做最小无害验证；先 `board_claim` 再验证；将完整请求/响应证据保存后调用 `pentest_record_finding`（附逐字 quote 与 5 轴证伪）及 `pentest_record_coverage`。",
  },
  "evidence-auditor": {
    role: "evidence-auditor",
    mode: "pentest",
    label: "复核审计员",
    description: "交叉复核候选漏洞、核对证据真实性与补充覆盖度缺口",
    defaultTopics: ["*"],
    defaultMaxTurns: 10,
    instructions:
      "针对黑板上的 `candidate` 或冲突事实独立复核证据文件与响应原文，发现误报及时用 `board_post` 标出冲突并更新 `pentest_record_finding`。",
  },
};

export const REVERSE_ROLE_PROFILES: Record<ReverseWorkerRole, RoleProfileMeta> = {
  "triage-scout": {
    role: "triage-scout",
    mode: "reverse",
    label: "分诊侦察员",
    description: "负责样本格式、架构、加壳检测、导入导出表与可疑字符串初筛",
    defaultTopics: ["triage", "directive"],
    defaultMaxTurns: 10,
    instructions:
      "完成文件头/节区/导入表/字符串与打包特征分诊；通过 `board_post` 发布 fact（key 如 `bin:arch`, `bin:packer`, `strings:ioc`）并为协议/加密子系统发出 `lead`。",
  },
  "layer-analyst": {
    role: "layer-analyst",
    mode: "reverse",
    label: "跨层分析员",
    description: "负责 APK Java/Smali ↔ native .so 或 IPA Mach-O 分层边界映射",
    defaultTopics: ["triage", "layer", "subsystem", "directive"],
    defaultMaxTurns: 14,
    instructions:
      "追踪 JNI 注册、Flutter/Unity 边界、资源与配置加载点；通过只读 MCP 代理与静态搜索串联跨层调用链，发现符号重命名建议通过 `board_post` kind=`proposal` 提交。",
  },
  "subsystem-analyst": {
    role: "subsystem-analyst",
    mode: "reverse",
    label: "子系统剖析员",
    description: "深度逆向指定模块（加解密、授权校验、网络协议、核心状态机）",
    defaultTopics: ["*"],
    defaultMaxTurns: 16,
    instructions:
      "聚焦分配的 `focusArea`（函数地址/类/子系统），通过 `board_claim` 认领目标后用只读 MCP 代理反编译分析；禁止直接改 IDB/Ghidra，函数重命名/注释一律以 `board_post` kind=`proposal` 提交。",
  },
  "algo-verifier": {
    role: "algo-verifier",
    mode: "reverse",
    label: "算法还原验证员",
    description: "在 reverse/scripts/ 下编写离线 Python/Node 还原脚本验证加解密/签名算法",
    defaultTopics: ["crypto", "subsystem", "directive"],
    defaultMaxTurns: 12,
    instructions:
      "基于子系统分析结果编写离线验证脚本（仅写入 `reverse/scripts/`），严禁运行工作区 `targets/` 中的原始未知样本；把验证通过的密钥、常量和脚本路径发布到黑板。",
  },
};

export function getRolesForMode(mode: SwarmMode): RoleProfileMeta[] {
  return mode === "pentest"
    ? Object.values(PENTEST_ROLE_PROFILES)
    : Object.values(REVERSE_ROLE_PROFILES);
}

export function isValidRoleForMode(mode: SwarmMode, role: string): role is SwarmWorkerRole {
  return mode === "pentest" ? role in PENTEST_ROLE_PROFILES : role in REVERSE_ROLE_PROFILES;
}

export function getRoleMeta(mode: SwarmMode, role: SwarmWorkerRole): RoleProfileMeta {
  if (mode === "pentest") {
    return PENTEST_ROLE_PROFILES[role as PentestWorkerRole];
  }
  return REVERSE_ROLE_PROFILES[role as ReverseWorkerRole];
}

/**
 * Hard worker-side bash guardrail for pentest mode: verifies workspace scope, optional worker
 * subScope, and quiet noise-profile command restrictions. Under enforcement=confirm/block a command
 * whose targets cannot be read (variables, files, scripts) is denied too: a worker cannot ask the user.
 */
export function evaluatePentestWorkerBashGuard(input: {
  command: string;
  scope: CyberScope;
  subScope?: readonly string[];
}): { allowed: boolean; reason?: string } {
  const enforcement = input.scope.enforcement ?? "confirm";

  if (enforcement !== "off" && enforcement !== "prompt-only") {
    const analysis = analyzeCommandTargets(input.command);
    const offending = analysis.hosts.filter(
      (host) => !isAllowedAlways(input.scope, host) && !checkScope(input.scope, host).ok,
    );
    if (offending.length > 0) {
      return {
        allowed: false,
        reason: `Swarm 越界拦截: 目标 "${offending.join(", ")}" 不在 in_scope 内或命中 out_of_scope`,
      };
    }
    if (analysis.unverifiable) {
      return {
        allowed: false,
        reason: `Swarm 目标无法核验拦截: ${analysis.unverifiableReason ?? ""} worker 无法请求用户确认，请在命令中显式写出 in_scope 内的目标。`,
      };
    }

    if (input.subScope && input.subScope.length > 0) {
      for (const host of analysis.hosts) {
        if (isAllowedAlways(input.scope, host)) continue;
        const narrowedScope: CyberScope = {
          ...input.scope,
          in_scope: [...input.subScope],
        };
        const subRes = checkScope(narrowedScope, host);
        if (!subRes.ok) {
          return {
            allowed: false,
            reason: `Swarm subScope 拦截: 目标 "${host}" 不在本 worker 分配的 subScope (${input.subScope.join(", ")}) 内。`,
          };
        }
      }
    }
  }

  if (input.scope.noise_profile === "quiet") {
    const noisy = detectNoisyCommandInQuietMode(input.command);
    if (noisy.risky) {
      return {
        allowed: false,
        reason: `Swarm quiet 模式拦截高噪音扫描 (${noisy.binary ?? "scanner"})；请改用低噪探测或联系 Coordinator 调整 noise_profile。`,
      };
    }
  }

  return { allowed: true };
}

const SAFE_STATIC_TARGET_BINS = new Set([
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
  "md5sum",
  "hexdump",
  "xxd",
  "ls",
  "stat",
  "wc",
  "head",
  "tail",
  "grep",
  "rg",
  "unzip",
  "javap",
]);

/**
 * Hard worker-side bash guardrail for reverse mode: blocks mutations to `targets/` and blocks
 * executing unknown target binaries or dynamic instrumentation inside parallel swarm workers.
 */
export function evaluateReverseWorkerBashGuard(input: {
  command: string;
  workspaceDir: string;
}): { allowed: boolean; reason?: string } {
  const cmd = input.command.trim();
  if (!cmd) return { allowed: true };

  const dynamicPattern = /(?:^|[;&|]\s*)(?:frida|gdb|lldb|strace|ltrace|wine|qemu-[^\s]+)\b/i;
  if (dynamicPattern.test(cmd)) {
    return {
      allowed: false,
      reason: "Swarm reverse worker 禁止并行执行动态调试/插桩命令（请由 Coordinator 串行推进）。",
    };
  }

  const destructiveTargetsPattern =
    /(?:^|[;&|]\s*)(?:rm|mv|chmod|chown|dd|truncate|shred)\b[^\n;]*\btargets(?:\/|\b)|>\s*[^\s]*\btargets\//i;
  if (destructiveTargetsPattern.test(cmd)) {
    return {
      allowed: false,
      reason: "Swarm reverse worker 禁止修改或删除 `targets/` 下的原始样本。",
    };
  }

  const directExecTargetsPattern =
    /(?:^|[;&|\s'"])(?:\.\/)?targets\/[^\s'"]+|\btmp\/targets\//i;
  const escapedWsTargets = input.workspaceDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const absExecPattern = new RegExp(`(?:^|[;&|\\s'"])${escapedWsTargets}\\/targets\\/[^\\s'"]+`, "i");

  if (directExecTargetsPattern.test(cmd) || absExecPattern.test(cmd)) {
    const argv = parseSimpleCommandArgv(cmd);
    if (!argv) {
      return {
        allowed: false,
        reason: "Swarm reverse worker 禁止在复合命令/重定向中引用 `targets/` 样本（仅允许单一只读静态检查命令）。",
      };
    }
    const bin = argv[0]!.split(/[\\/]/).pop()?.toLowerCase() ?? "";
    const rizinMutating = bin === "rizin" && argv.some((a) => a === "-w" || a === "-oo");
    if (!SAFE_STATIC_TARGET_BINS.has(bin) || rizinMutating) {
      return {
        allowed: false,
        reason: "Swarm reverse worker 禁止直接运行 `targets/` 中的样本文件（仅允许静态只读命令检查）。",
      };
    }
  }

  return { allowed: true };
}

/**
 * Host-independent worker system prompt builder for Pi Roam subagents / worker sessions.
 * Pure: takes preformatted scope text (or raw scope fields via caller) and emits role, scope/noise,
 * subScope, blackboard collaboration, and untrusted-data-envelope instructions.
 */
export function buildRoamWorkerPrompt(input: {
  mode: "pentest" | "reverse";
  role: string;
  title?: string;
  instructions?: string;
  workspaceDir: string;
  scopeText?: string;
  subScope?: readonly string[];
  targetName?: string;
  focusArea?: string;
  boardHint?: string;
  enforcement?: CyberScope["enforcement"];
}): string {
  const knownRole = isValidRoleForMode(input.mode, input.role)
    ? getRoleMeta(input.mode, input.role as SwarmWorkerRole)
    : undefined;
  const label = knownRole?.label ?? input.role;
  const instructions = input.instructions?.trim() || knownRole?.instructions || "按 Coordinator 分配的任务完成专项分析并回报结论。";
  const workerIdHint = input.title?.trim() ? `，任务：${input.title.trim()}` : "";

  const scopeAndNoise =
    input.mode === "pentest"
      ? [
          "【授权范围与噪音红线】",
          input.scopeText?.trim() ||
            "所有探测目标必须严格落在工作区 scope.json 的 in_scope 内，且绝不触碰 out_of_scope；行动前先确认授权范围。",
          "严格遵守 scope.json 的 noise_profile 限速与并发约束（默认 balanced；quiet 模式下禁用高噪音扫描/爆破工具，遇 429/503 立即降速退避）。",
          input.scopeText?.trim() ? "" : scopeCommandRule(input.enforcement ?? "confirm"),
          "你没有交互确认权：enforcement=confirm 时，目标无法核验或越界的命令会和越界命令一样被直接拒绝（规则见上方 scope 文本）。",
          "所有发现须去重并写入结构化资产/覆盖/漏洞证据库（资产、覆盖记录与带逐字引证+5轴证伪的漏洞记录），不能只留在对话里。",
        ]
      : [
          "【样本安全与只读红线】",
          "严禁直接运行或动态调试工作区 `targets/` 下的未知样本，严禁修改/移动/删除原始样本。",
          "优先使用只读静态分析工具与只读 MCP 代理（重命名/注释/补丁等写操作只能以 proposal 形式提交 Coordinator 审核）。",
          "离线算法还原脚本只能放在 `reverse/scripts/` 下，验证脚本不得执行原始样本二进制。",
        ];

  const subScopeSection =
    input.subScope && input.subScope.length > 0
      ? `【硬边界 subScope】你只被允许处理/探测以下子范围（越界命令会被底层护栏拒绝）: ${input.subScope.join(", ")}`
      : "";

  return [
    `你是 pi-cyber ${input.mode === "pentest" ? "渗透" : "逆向"}蜂群的专项执行单元 (mode=${input.mode}, role=${input.role} / ${label}${workerIdHint})。`,
    `工作区目录 (workspaceDir): ${input.workspaceDir}`,
    input.targetName ? `指定目标: ${input.targetName}` : "",
    input.focusArea ? `【分配焦点 focusArea】${input.focusArea}` : "",
    "",
    "【角色职责指引】",
    instructions,
    subScopeSection,
    "",
    ...scopeAndNoise,
    "",
    "【黑板协同规则】",
    "- 开始高开销或独占分析前，先调用 `board_claim` 锁定资源（带 TTL，必要时续期），完成或退出时释放，避免重复劳动。",
    "- 通过 `board_post` 及时写回结构化结果：`fact`（已验证事实，key 规范稳定，带证据引用）、`lead`（交给其他角色的高价值线索与 nextAction）、`proposal`（需要 Coordinator 落地的修改建议）。",
    "- 遇到与已有 `fact` 不一致的证据，如实发布新 `fact` 触发冲突标记，不要静默覆盖；定期用 `board_query` 查看队友发现、冲突和 Coordinator 的 `directive`。",
    "- 优先级高或明确要求关注他人/全局指令，留意工具结果中附带的黑板增量信息。",
    input.boardHint?.trim() ? `补充协同提示：${input.boardHint.trim()}` : "",
    "- 你没有交互确认权，不要向用户提问或空等确认；遇到阻塞在黑板记录原因并交付当前证据充分的阶段性成果。",
    "",
    formatDataEnvelopePromptRule(),
  ]
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");
}
