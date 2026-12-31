// Pure MCP tool read-only classifier for swarm worker calls (mirrors mcp-proxy.ts rules without host imports).

const MUTATING_MCP_PATTERNS: readonly RegExp[] = [
	/(?:^|_)rename(?:_|$)/i,
	/(?:^|_)set_/i,
	/(?:^|_)create_/i,
	/(?:^|_)delete(?:_|$)/i,
	/(?:^|_)remove_/i,
	/(?:^|_)patch(?:_|$)/i,
	/(?:^|_)replace(?:_|$)/i,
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

export function isMutatingMcpToolName(fullToolName: string): {
	isMcp: boolean;
	server?: string;
	method?: string;
	allowed: boolean;
	reason?: string;
} {
	if (!fullToolName.startsWith("mcp__")) return { isMcp: false, allowed: false };
	const rest = fullToolName.slice("mcp__".length);
	const sep = rest.indexOf("__");
	if (sep <= 0) return { isMcp: true, allowed: false, reason: "无效的 MCP 工具名称" };
	const server = rest.slice(0, sep);
	const method = rest.slice(sep + 2);
	if (server === "cyber_board") return { isMcp: true, server, method, allowed: true }; // blackboard namespace is collaboration-safe
	const mutating = MUTATING_MCP_PATTERNS.some((re) => re.test(method));
	return mutating
		? {
				isMcp: true,
				server,
				method,
				allowed: false,
				reason: `Swarm 子代理禁止调用修改型 MCP 方法 "${server}.${method}"；请改用只读分析并将修改写入黑板 proposal 提交 Coordinator 审核。`,
			}
		: { isMcp: true, server, method, allowed: true };
}
