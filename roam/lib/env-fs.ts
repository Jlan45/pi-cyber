// Asynchronous file helpers over a Pi Roam ExecutionEnv, so Cyber workspace files live on the session's
// machine (This device or an SSH host) rather than on the Pi server by accident.

import { dirname, join } from "node:path";
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv } from "@earendil-works/pi-roam/v1/worker";

export async function ensureDirEnv(env: ExecutionEnv, dir: string, context: Context): Promise<void> {
	const res = await env.createDir(dir, { recursive: true }, context);
	if (!res.ok) throw new Error(`无法创建目录 ${dir}: ${res.error.message}`);
}

export async function existsEnv(env: ExecutionEnv, path: string, context: Context): Promise<boolean> {
	const res = await env.exists(path, context);
	return res.ok ? res.value : false;
}

export async function readTextEnv(env: ExecutionEnv, path: string, context: Context): Promise<string | null> {
	const res = await env.readTextFile(path, context);
	if (res.ok) return res.value;
	if (res.error.code === "not_found") return null;
	throw new Error(`读取文件失败 ${path}: ${res.error.message}`);
}

export async function writeTextEnv(env: ExecutionEnv, path: string, text: string, context: Context): Promise<void> {
	await ensureDirEnv(env, dirname(path), context);
	const res = await env.writeFile(path, text, context);
	if (!res.ok) throw new Error(`写入文件失败 ${path}: ${res.error.message}`);
}

export async function writeTextAtomicEnv(
	env: ExecutionEnv,
	path: string,
	text: string,
	context: Context,
): Promise<void> {
	await ensureDirEnv(env, dirname(path), context);
	const tmp = `${path}.tmp-${Math.random().toString(36).slice(2, 10)}`;
	const write = await env.writeFile(tmp, text, context);
	if (!write.ok) throw new Error(`写入临时文件失败 ${tmp}: ${write.error.message}`);
	const rename = await env.renameFile(tmp, path, context);
	if (!rename.ok) {
		await env.writeFile(path, text, context);
		await env.remove(tmp, { force: true }, context);
	}
}

export async function appendLineEnv(env: ExecutionEnv, path: string, line: string, context: Context): Promise<void> {
	await ensureDirEnv(env, dirname(path), context);
	const res = await env.appendFile(path, `${line}\n`, context);
	if (!res.ok) throw new Error(`追加文件失败 ${path}: ${res.error.message}`);
}

export async function readJsonEnv<T>(env: ExecutionEnv, path: string, fallback: T, context: Context): Promise<T> {
	const text = await readTextEnv(env, path, context);
	if (text === null || text.trim() === "") return fallback;
	try {
		return JSON.parse(text) as T;
	} catch {
		return fallback;
	}
}

export async function writeJsonEnv(env: ExecutionEnv, path: string, value: unknown, context: Context): Promise<void> {
	await writeTextAtomicEnv(env, path, `${JSON.stringify(value, null, 2)}\n`, context);
}

export function resolveEnvPath(baseCwd: string, input: string): string {
	const trimmed = input.trim().replace(/^@/, "");
	if (trimmed.startsWith("/")) return trimmed;
	return join(baseCwd, trimmed).replace(/\/\.\//g, "/");
}

/** Copies a file or directory tree inside ExecutionEnv, returning the destination path. */
export async function copyIntoDirEnv(
	env: ExecutionEnv,
	sourceRaw: string,
	baseCwd: string,
	destDir: string,
	context: Context,
): Promise<{ path: string; name: string; kind: "file" | "directory"; sourcePath: string }> {
	const source = resolveEnvPath(baseCwd, sourceRaw);
	const info = await env.fileInfo(source, context);
	if (!info.ok) throw new Error(`目标路径不存在或不可读: ${source} (${info.error.message})`);
	await ensureDirEnv(env, destDir, context);
	const originalName = basenameOf(source);
	let candidate = join(destDir, originalName);
	let suffix = 2;
	while (await existsEnv(env, candidate, context)) {
		candidate = join(destDir, suffixedName(originalName, suffix));
		suffix += 1;
	}
	if (info.value.kind === "directory") {
		await copyDirTree(env, source, candidate, context, 0);
	} else if (info.value.size > 64 * 1024 * 1024) {
		// Large samples: stream with the machine's own cp rather than buffering in worker memory.
		const quoted = `'${source.replace(/'/g, `'\\''`)}'`;
		const destQuoted = `'${candidate.replace(/'/g, `'\\''`)}'`;
		const ran = await env.exec(`cp -R ${quoted} ${destQuoted}`, { timeout: 300 }, context);
		if (!ran.ok || ran.value.exitCode !== 0) {
			throw new Error(`复制大文件失败 ${source}: exit ${ran.ok ? ran.value.exitCode : "error"}`);
		}
	} else {
		const bytes = await env.readBinaryFile(source, context);
		if (!bytes.ok) throw new Error(`读取目标失败 ${source}: ${bytes.error.message}`);
		const written = await env.writeFile(candidate, bytes.value, context);
		if (!written.ok) throw new Error(`写入目标副本失败 ${candidate}: ${written.error.message}`);
	}
	return {
		path: candidate,
		name: basenameOf(candidate),
		kind: info.value.kind === "directory" ? "directory" : "file",
		sourcePath: source,
	};
}

function basenameOf(p: string): string {
	return (
		p
			.replace(/[\\/]+$/, "")
			.split(/[\\/]/)
			.pop() || "target"
	);
}

function suffixedName(name: string, n: number): string {
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return `${name}-${n}`;
	return `${name.slice(0, dot)}-${n}${name.slice(dot)}`;
}

async function copyDirTree(
	env: ExecutionEnv,
	src: string,
	dst: string,
	context: Context,
	depth: number,
): Promise<void> {
	if (depth > 32) throw new Error("目录嵌套过深，已中止复制");
	await ensureDirEnv(env, dst, context);
	const listed = await env.listDir(src, context);
	if (!listed.ok) throw new Error(`列出目录失败 ${src}: ${listed.error.message}`);
	for (const entry of listed.value) {
		const childDst = join(dst, entry.name);
		if (entry.kind === "directory") {
			await copyDirTree(env, entry.path, childDst, context, depth + 1);
		} else if (entry.kind === "file") {
			const bytes = await env.readBinaryFile(entry.path, context);
			if (!bytes.ok) continue;
			await env.writeFile(childDst, bytes.value, context);
		}
	}
}
