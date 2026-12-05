import { spawn } from "node:child_process";

const MAX_OUTPUT_BYTES = 64 * 1024;
const KILL_GRACE_MS = 1_500;
const MAX_ERROR_LEN = 180;
const ANSI_ESCAPE_RE = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, "gu");

export type ExecFileLike = (
	file: string,
	args: readonly string[],
	options: { timeout: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface ExecFailureError extends Error {
	code?: string | number | null;
	killed?: boolean;
	signal?: NodeJS.Signals | null;
	stdout?: string;
	stderr?: string;
}

/** Spawn a command with bounded stdio capture and SIGTERM → SIGKILL timeout cleanup. */
export const defaultExecFile: ExecFileLike = (file, args, options) =>
	new Promise((resolveExec, rejectExec) => {
		const child = spawn(file, [...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const append = (buf: string, chunk: string) =>
			buf.length >= MAX_OUTPUT_BYTES ? buf : (buf + chunk).slice(0, MAX_OUTPUT_BYTES);
		const safeKill = (sig: NodeJS.Signals) => {
			try {
				child.kill(sig);
			} catch {
				// Process already exited.
			}
		};
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout = append(stdout, chunk);
		});
		child.stderr.on("data", (chunk: string) => {
			stderr = append(stderr, chunk);
		});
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
