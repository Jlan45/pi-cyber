// Pure browser-safe role metadata and dispatch presets for the GUI (zero imports, no node builtins).

export interface RoleOption {
	role: string;
	label: string;
	description: string;
	defaultPrompt: string;
}

export const PENTEST_ROLE_OPTIONS: readonly RoleOption[] = [
	{
		role: "recon-network",
		label: "网络侦察兵",
		description: "端口扫描、服务识别、ASN/CIDR 测绘与资产入账",
		defaultPrompt:
			"对授权范围内主机做端口与服务侦察，先 board_claim 再扫描，发现的资产调用 pentest_record_assets 入账并发布 fact/lead。",
	},
	{
		role: "recon-web",
		label: "Web 测绘兵",
		description: "HTTP 指纹、目录路由与 API 端点发现",
		defaultPrompt:
			"发现存活 Web 站点、目录与接口端点，严格控制请求速率与噪音档位，写入证据资产库并发布高价值端点 lead。",
	},
	{
		role: "surface-analyst",
		label: "攻击面分析员",
		description: "参数、认证边界、上传点与高风险攻击面梳理",
		defaultPrompt:
			"基于已有响应/证据梳理参数、会话与权限模型，为 vuln-verifier 生成精准验证假设（lead），记录覆盖度。",
	},
	{
		role: "vuln-verifier",
		label: "漏洞验证员",
		description: "最小化 PoC 验证、5 轴证伪与漏洞登记",
		defaultPrompt:
			"只针对高价值线索做最小无害验证，保存证据文件并调用 pentest_record_finding（附逐字 quote 与 5 轴证伪）。",
	},
	{
		role: "evidence-auditor",
		label: "复核审计员",
		description: "交叉复核候选漏洞、核对证据与覆盖缺口",
		defaultPrompt: "独立复核黑板上的 candidate 漏洞与冲突事实，指出误报或补充证据，更新 finding 和覆盖度。",
	},
];

export const REVERSE_ROLE_OPTIONS: readonly RoleOption[] = [
	{
		role: "triage-scout",
		label: "分诊侦察员",
		description: "文件格式、架构、加壳与可疑字符串初筛",
		defaultPrompt:
			"对指定样本做格式/架构/节区/导入表与字符串分诊，结果用 board_post 发布 fact，并为子系统分析发 lead。",
	},
	{
		role: "layer-analyst",
		label: "跨层分析员",
		description: "Java/Smali 与 native 层边界映射",
		defaultPrompt: "追踪跨层调用边界（JNI/Flutter/资源加载），通过只读 MCP 分析并将重命名建议以 proposal 提交。",
	},
	{
		role: "subsystem-analyst",
		label: "子系统剖析员",
		description: "加解密、协议、授权校验等模块深度逆向",
		defaultPrompt: "聚焦分配的 focusArea 用只读 MCP 反编译分析；禁止直接改 IDB/Ghidra，修改建议一律提交 proposal。",
	},
	{
		role: "algo-verifier",
		label: "算法还原验证员",
		description: "离线脚本还原加解密/签名算法",
		defaultPrompt:
			"基于分析结果在 reverse/scripts/ 编写离线验证脚本并运行验证（绝不执行原始样本），将算法常量与脚本路径发到黑板。",
	},
];

export interface TaskDraft {
	role: string;
	title: string;
	prompt: string;
	subScopeText: string;
	targetName: string;
	focusArea: string;
}

export function rolesForMode(mode: "pentest" | "reverse"): readonly RoleOption[] {
	return mode === "pentest" ? PENTEST_ROLE_OPTIONS : REVERSE_ROLE_OPTIONS;
}

export function defaultTaskDrafts(mode: "pentest" | "reverse"): TaskDraft[] {
	const opts = rolesForMode(mode);
	return opts.slice(0, 2).map((o) => ({
		role: o.role,
		title: `${o.label}任务`,
		prompt: o.defaultPrompt,
		subScopeText: "",
		targetName: "",
		focusArea: "",
	}));
}

export interface SwarmPreset {
	id: string;
	label: string;
	mode: "pentest" | "reverse";
	goal: string;
	tasks: TaskDraft[];
}

export const SWARM_PRESETS: readonly SwarmPreset[] = [
	{
		id: "pentest-recon",
		label: "渗透：网络 + Web 侦察",
		mode: "pentest",
		goal: "对授权范围进行并行网络与 Web 侦察并整理攻击面",
		tasks: [PENTEST_ROLE_OPTIONS[0]!, PENTEST_ROLE_OPTIONS[1]!].map((o) => ({
			role: o.role,
			title: o.label,
			prompt: o.defaultPrompt,
			subScopeText: "",
			targetName: "",
			focusArea: "",
		})),
	},
	{
		id: "pentest-full",
		label: "渗透：侦察 → 面分析 → 验证 → 审计",
		mode: "pentest",
		goal: "按完整攻击面分工协同完成一轮授权渗透评估",
		tasks: [
			PENTEST_ROLE_OPTIONS[1]!,
			PENTEST_ROLE_OPTIONS[2]!,
			PENTEST_ROLE_OPTIONS[3]!,
			PENTEST_ROLE_OPTIONS[4]!,
		].map((o) => ({
			role: o.role,
			title: o.label,
			prompt: o.defaultPrompt,
			subScopeText: "",
			targetName: "",
			focusArea: "",
		})),
	},
	{
		id: "reverse-triage",
		label: "逆向：分诊 + 子系统剖析",
		mode: "reverse",
		goal: "并行完成样本分诊与重点子系统静态剖析",
		tasks: [REVERSE_ROLE_OPTIONS[0]!, REVERSE_ROLE_OPTIONS[2]!].map((o) => ({
			role: o.role,
			title: o.label,
			prompt: o.defaultPrompt,
			subScopeText: "",
			targetName: "",
			focusArea: "",
		})),
	},
	{
		id: "reverse-full",
		label: "逆向：分层 + 算法验证协同",
		mode: "reverse",
		goal: "跨层调用分析并由独立验证代理还原关键算法",
		tasks: [REVERSE_ROLE_OPTIONS[1]!, REVERSE_ROLE_OPTIONS[3]!].map((o) => ({
			role: o.role,
			title: o.label,
			prompt: o.defaultPrompt,
			subScopeText: "",
			targetName: "",
			focusArea: "",
		})),
	},
];

export const COMMON_TOOL_PATH_KEYS: readonly { key: string; label: string }[] = [
	{ key: "uvx", label: "uvx 路径（ida-pro / apk / ipa MCP）" },
	{ key: "javaBin", label: "java 可执行文件" },
	{ key: "javaHome", label: "JAVA_HOME 目录" },
	{ key: "ghidraInstallDir", label: "Ghidra 安装目录" },
	{ key: "ghidraMcpJar", label: "Ghidra MCP JAR 路径" },
	{ key: "rizinBin", label: "rizin 可执行文件" },
	{ key: "rizinMcp", label: "rizin MCP 脚本/模块" },
	{ key: "jadxJar", label: "jadx JAR 路径" },
	{ key: "binDir", label: "rizin 辅助工具 bin 目录" },
];
