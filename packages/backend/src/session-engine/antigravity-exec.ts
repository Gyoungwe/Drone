import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

const MAX_OUTPUT_BYTES = 64 * 1024;
const KILL_GRACE_MS = 1_500;
const MAX_ERROR_LEN = 180;
const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, "gu");

export type ExecFileLike = (
	file: string,
	args: readonly string[],
	options: { timeout: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export interface ExecFailureError extends Error {
	code?: string | number | null;
	killed?: boolean;
	signal?: NodeJS.Signals | null;
	stdout?: string;
	stderr?: string;
}

function capture(stream: NodeJS.ReadableStream) {
	const bytes = Buffer.alloc(MAX_OUTPUT_BYTES);
	let offset = 0;
	stream.on("data", (chunk: Buffer) => {
		if (offset < bytes.length) offset += chunk.copy(bytes, offset);
	});
	return () =>
		new TextDecoder("utf8", { ignoreBOM: true }).decode(bytes.subarray(0, offset), { stream: true });
}

/** Spawn a command with bounded stdio capture and SIGTERM → SIGKILL timeout cleanup. */
export const defaultExecFile: ExecFileLike = (file, args, options) =>
	new Promise((resolveExec, rejectExec) => {
		const child = spawn(file, [...args], {
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
			env: options.env,
		});
		let timedOut = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const safeKill = (sig: NodeJS.Signals) => {
			try {
				child.kill(sig);
			} catch {
				// Process already exited.
			}
		};
		const readOut = capture(child.stdout);
		const readErr = capture(child.stderr);
		const timeoutTimer = setTimeout(() => {
			timedOut = true;
			safeKill("SIGTERM");
			killTimer = setTimeout(() => safeKill("SIGKILL"), KILL_GRACE_MS);
			killTimer.unref?.();
		}, options.timeout);
		timeoutTimer.unref?.();
		const clearTimers = () => {
			clearTimeout(timeoutTimer);
			if (killTimer) clearTimeout(killTimer);
		};
		child.once("error", (err) => {
			clearTimers();
			rejectExec(err);
		});
		child.once("close", (code, signal) => {
			clearTimers();
			const stdout = readOut(),
				stderr = readErr();
			if (!timedOut && code === 0) return resolveExec({ stdout, stderr });
			const message = timedOut
				? `Command timed out after ${options.timeout}ms`
				: stderr.trim() || stdout.trim() || `Command exited with ${signal ?? code ?? "error"}`;
			rejectExec(
				Object.assign(new Error(message), {
					killed: timedOut,
					code: timedOut ? "ETIMEDOUT" : code,
					signal,
					stdout,
					stderr,
				}) as ExecFailureError,
			);
		});
	});

/** Normalize and redact subprocess / updater errors before returning them to the renderer. */
export function sanitizeUpdateError(error: unknown): string {
	const rec = error as Partial<ExecFailureError> | null | undefined;
	if (rec?.killed === true || rec?.code === "ETIMEDOUT") return "更新超时，请稍后重试或前往官网下载安装包";
	const raw =
		(typeof rec?.stderr === "string" && rec.stderr.trim()) ||
		(error instanceof Error ? error.message : String(error));
	const cleaned = raw
		.replaceAll(ANSI_ESCAPE_RE, "")
		.replaceAll(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [REDACTED]")
		.replaceAll(/\bya29\.[A-Za-z0-9._-]+/gu, "[REDACTED]")
		.replaceAll(/\bAIza[A-Za-z0-9_-]{10,}/gu, "[REDACTED]")
		.replaceAll(
			/\b(access_token|refresh_token|id_token|api[_-]?key|token|secret|password)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/giu,
			"$1$2[REDACTED]",
		)
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.find((line) => line.length > 0 && !line.startsWith("Command failed:"));
	const summary = (cleaned ?? "未知错误").replaceAll(/\s+/gu, " ").trim();
	return summary.length > MAX_ERROR_LEN ? `${summary.slice(0, MAX_ERROR_LEN)}…` : summary;
}

function isExecutableFile(filePath: string): boolean {
	if (!filePath || filePath.includes("\0") || !isAbsolute(filePath)) return false;
	try {
		accessSync(filePath, constants.X_OK);
		return statSync(filePath).isFile();
	} catch {
		return false;
	}
}

export function findExecutable(
	names: readonly string[],
	preferred: readonly string[],
	env: NodeJS.ProcessEnv,
): string | null {
	for (const candidate of preferred) if (candidate && isExecutableFile(candidate)) return candidate;
	for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
		if (!dir || dir.includes("\0") || !isAbsolute(dir)) continue;
		for (const name of names) {
			const candidate = join(dir, name);
			if (isExecutableFile(candidate)) return candidate;
		}
	}
	return null;
}

export async function detectCommandVersion(
	bin: string,
	execFn: ExecFileLike,
	timeout: number,
): Promise<string | null> {
	try {
		const { stdout, stderr } = await execFn(bin, ["--version"], { timeout });
		const line = `${stdout}\n${stderr}`
			.split(/\r?\n/u)
			.map((item) => item.trim())
			.find((item) => item.length > 0);
		if (!line) return null;
		return line.match(/\d+\.\d+\.\d+(?:[-+][\w.-]+)?/u)?.[0] ?? line;
	} catch {
		return null;
	}
}

export function readSmallJson(filePath: string): Record<string, unknown> | null {
	if (!filePath || filePath.includes("\0")) return null;
	try {
		if (!existsSync(filePath)) return null;
		const info = statSync(filePath);
		if (!info.isFile() || info.size > 64 * 1024) return null;
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export function resolveBundledNodeBinary(
	resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
	platform: NodeJS.Platform = process.platform,
): string | null {
	if (!resourcesPath) return null;
	const candidate = join(resourcesPath, "plugin-runtime", platform === "win32" ? "node.exe" : "node");
	return isExecutableFile(candidate) ? candidate : null;
}
