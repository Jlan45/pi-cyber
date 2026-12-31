// Higher-level workspace and ledger operations on an ExecutionEnv, shared by server GUI methods and tests.

import { posix } from "node:path";
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";
import type { CyberScopeChange, CyberStateData, LedgerFindingRow, LedgerView } from "../contract.ts";
import { type CyberScope, checkScope, defaultScope } from "./core/scope-core.ts";
import { type CyberManifest, parseCyberManifest } from "./core/workspace-model.ts";
import { copyIntoDirEnv, readJsonEnv, writeJsonEnv } from "./env-fs.ts";
import {
	loadAssets,
	loadCoverage,
	loadFindings,
	type PentestFinding,
	renderReportEnv,
	summarizeCoverageEntries,
	verifyFindingProofEnv,
} from "./ledger-env.ts";
import { readScopeEnv, scopeToStateFields, stateToScope, writeScopeEnv } from "./scope-io.ts";
import { deployModeSkill, ensureEngagementWorkspace } from "./workspace-env.ts";

export { ensureEngagementWorkspace, deployModeSkill };

export async function addTargetPathEnv(
	env: ExecutionEnv,
	workspaceDir: string,
	rawTargetPath: string,
	context: Context,
): Promise<{ name: string; kind: "file" | "directory"; path: string; sourcePath: string; addedAt: string }> {
	const copied = await copyIntoDirEnv(env, rawTargetPath, env.cwd, posix.join(workspaceDir, "targets"), context);
	const entry = {
		name: copied.name,
		kind: copied.kind,
		path: copied.path,
		sourcePath: copied.sourcePath,
		addedAt: new Date().toISOString(),
	};
	const manifestPath = posix.join(workspaceDir, ".cyber", "manifest.json");
	const manifest = await readJsonEnv<Partial<CyberManifest> & Record<string, unknown>>(env, manifestPath, {}, context);
	const prev = Array.isArray(manifest.targets) ? manifest.targets : [];
	await writeJsonEnv(env, manifestPath, { ...manifest, targets: [...prev, entry] }, context);
	return entry;
}

export async function removeTargetPathEnv(
	env: ExecutionEnv,
	workspaceDir: string,
	targetPath: string,
	context: Context,
): Promise<void> {
	const manifestPath = posix.join(workspaceDir, ".cyber", "manifest.json");
	const manifest = await readJsonEnv<Partial<CyberManifest> & Record<string, unknown>>(env, manifestPath, {}, context);
	if (Array.isArray(manifest.targets)) {
		const next = manifest.targets.filter((t) => (t as { path?: string } | null)?.path !== targetPath);
		await writeJsonEnv(env, manifestPath, { ...manifest, targets: next }, context);
	}
}

export async function setWorkspaceModeEnv(
	env: ExecutionEnv,
	workspaceDir: string,
	mode: CyberStateData["mode"],
	context: Context,
): Promise<void> {
	const manifestPath = posix.join(workspaceDir, ".cyber", "manifest.json");
	const manifest = await readJsonEnv<Partial<CyberManifest> & Record<string, unknown>>(env, manifestPath, {}, context);
	if (manifest && typeof manifest.name === "string") {
		await writeJsonEnv(env, manifestPath, { ...manifest, activeMode: mode === "off" ? null : mode }, context);
	}
	if (mode === "pentest" || mode === "reverse" || mode === "off") {
		await deployModeSkill(env, workspaceDir, mode, context);
	}
}

export async function saveScopeMergedEnv(
	env: ExecutionEnv,
	workspaceDir: string,
	change: CyberScopeChange,
	context: Context,
): Promise<CyberScope> {
	const current = await readScopeEnv(env, workspaceDir, context);
	const next: CyberScope = {
		engagement: current.engagement,
		authorization: change.authorization ?? current.authorization,
		in_scope: change.inScope ?? current.in_scope,
		out_of_scope: change.outOfScope ?? current.out_of_scope,
		notes: change.notes ?? current.notes,
		noise_profile: change.noiseProfile ?? current.noise_profile ?? "balanced",
		enforcement: change.enforcement ?? current.enforcement ?? "confirm",
		allow_always: change.allowAlways ?? current.allow_always ?? [],
	};
	await writeScopeEnv(env, workspaceDir, next, context);
	return next;
}

export function scopeFields(
	scope: CyberScope,
): Pick<
	CyberStateData,
	"inScope" | "outOfScope" | "allowAlways" | "authorization" | "noiseProfile" | "enforcement" | "scopeNotes"
> {
	return scopeToStateFields(scope) as Pick<
		CyberStateData,
		"inScope" | "outOfScope" | "allowAlways" | "authorization" | "noiseProfile" | "enforcement" | "scopeNotes"
	>;
}

export function scopeCheckResultEnvText(scope: CyberScope, target: string) {
	return checkScope(scope, target);
}

function findingToRow(f: PentestFinding): LedgerFindingRow {
	const fals = f.falsification;
	return {
		id: f.id,
		title: f.title,
		severity: f.severity,
		status: f.status,
		vulnClass: f.vulnClass,
		target: f.target,
		parameter: f.parameter ?? "",
		description: f.description,
		remediation: f.remediation,
		evidencePath: f.evidencePath,
		evidenceQuotesText: f.evidenceQuotes.join("\n\n---\n\n"),
		falsificationText: `可达性: ${fals.reachability}\n前置条件: ${fals.preconditions}\n下游控制/WAF: ${fals.downstreamControls}\n范围边界: ${fals.scopeCheck}\n替代解释: ${fals.alternativeExplanations}`,
		proofIssuesText: f.proofIssues.join("\n"),
		retestStatus: f.retestStatus ?? "",
		updatedAt: f.updatedAt,
	};
}

export async function loadLedgerViewEnv(
	env: ExecutionEnv,
	workspaceDir: string,
	context: Context,
): Promise<LedgerView> {
	const [assets, coverageEntries, findings] = await Promise.all([
		loadAssets(env, workspaceDir, context),
		loadCoverage(env, workspaceDir, context),
		loadFindings(env, workspaceDir, context),
	]);
	const cov = summarizeCoverageEntries(coverageEntries, assets);
	return {
		updatedAt: new Date().toISOString(),
		assets: assets.slice(-300).map((a) => ({
			id: a.id,
			kind: a.kind,
			value: a.value,
			inScope: a.inScope,
			scopeReason: a.scopeReason ?? "",
			sourcesText: a.sources.join(", "),
			tagsText: a.tags.join(", "),
			notes: a.notes ?? "",
			lastSeenAt: a.lastSeenAt,
		})),
		findings: findings.slice().reverse().slice(0, 200).map(findingToRow),
		coverageTotal: cov.total,
		coverageReported: cov.byOutcome.reported,
		coverageNoIssue: cov.byOutcome.no_issue_found,
		coverageRuledOut: cov.byOutcome.ruled_out,
		coverageNotApplicable: cov.byOutcome.not_applicable,
		coverageFollowUp: cov.byOutcome.needs_follow_up,
		coverageGapCount: cov.gaps.length,
		coverageGaps: cov.gaps
			.slice(0, 100)
			.map((g) => `[${g.id}] ${g.surface} (${g.riskArea}) — ${g.outcome}: ${g.gap}`),
	};
}

export async function applyFindingActionEnv(
	env: ExecutionEnv,
	workspaceDir: string,
	findingId: string,
	action: "false_positive" | "fixed" | "candidate" | "reverify",
	context: Context,
): Promise<{ text: string; ok: boolean }> {
	const findings = await loadFindings(env, workspaceDir, context);
	const idx = findings.findIndex((f) => f.id === findingId);
	if (idx === -1) return { text: `未找到漏洞记录 ${findingId}`, ok: false };
	const prev = findings[idx]!;
	const ts = new Date().toISOString();
	const updated: PentestFinding = { ...prev, updatedAt: ts };
	let text = "";
	if (action === "false_positive") {
		updated.status = "false_positive";
		text = `${findingId} 已标记为误报 (false_positive)`;
	} else if (action === "fixed") {
		updated.status = "fixed";
		updated.retestStatus = "fixed";
		text = `${findingId} 已标记为已修复 (fixed)`;
	} else if (action === "candidate") {
		updated.status = "candidate";
		text = `${findingId} 已恢复为待核实候选 (candidate)`;
	} else {
		const proof = await verifyFindingProofEnv(
			env,
			workspaceDir,
			{
				target: prev.target,
				evidencePath: prev.evidencePath,
				evidenceQuotes: prev.evidenceQuotes,
				falsification: prev.falsification,
			},
			context,
		);
		updated.status = proof.verified ? "verified" : "candidate";
		updated.proofIssues = proof.issues;
		text = proof.verified
			? `${findingId} 重新核验通过（verified，${proof.matchedQuotes}/${proof.totalQuotes} 引证匹配）`
			: `${findingId} 重新核验未全部通过（记为 candidate）：${proof.issues.join("；")}`;
	}
	findings[idx] = updated;
	await writeJsonEnv(env, posix.join(workspaceDir, "pentest", "findings.json"), { updatedAt: ts, findings }, context);
	return { text, ok: true };
}

export async function renderReportFileEnv(
	env: ExecutionEnv,
	workspaceDir: string,
	options: { outputPath?: string; author?: string },
	context: Context,
) {
	return renderReportEnv(env, workspaceDir, options, context);
}

export function parseScopeStateFields(state: CyberStateData): CyberScope {
	return stateToScope(state);
}

export { defaultScope, parseCyberManifest };
