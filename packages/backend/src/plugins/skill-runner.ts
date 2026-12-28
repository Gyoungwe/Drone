import { spawn } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import { NshHostError } from "../nsh-host/types";
import type { GrantService } from "./grant-service";
import { buildSanitizedChildEnv, type SecretInjector } from "./secret-injector";
import { SecretRedactor } from "./stream-redactor";

export interface SkillRunRequest {
	readonly pluginRevisionDir: string;
	readonly entryRelativePath: string;
	readonly command: string;
	readonly args: readonly string[];
	readonly cwd: string;
	readonly consumerId: string;
	readonly provider?: string;
	readonly allowedEnvKeys?: readonly string[];
	readonly projectCwd?: string | null;
	readonly timeoutMs?: number;
}

export interface SkillRunResult {
	readonly exitCode: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly injectedCount: number;
	readonly terminatedByFreeze: boolean;
}

const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Verify that `entryRelativePath` resolves to a regular file strictly inside `pluginRevisionDir`
 * with no symlink escape or path traversal.
 */
export function resolveVerifiedSkillEntry(pluginRevisionDir: string, entryRelativePath: string): string {
	if (!entryRelativePath.trim() || hasControlChar(entryRelativePath) || isAbsolute(entryRelativePath)) {
		throw new NshHostError("INVALID_PATH", "Skill entry must be a safe relative path");
	}
	const realRoot = realpathSync(pluginRevisionDir);
	const candidate = resolve(realRoot, entryRelativePath);
	const rel = relative(realRoot, candidate);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
		throw new NshHostError("PATH_ESCAPE", "Skill entry escapes plugin revision directory");
	}
	const lstat = lstatSync(candidate, { throwIfNoEntry: false });
	if (!lstat || lstat.isSymbolicLink() || !lstat.isFile()) {
		throw new NshHostError("INVALID_PATH", "Skill entry must be a regular file inside the package");
	}
	const realCandidate = realpathSync(candidate);
	const realRel = relative(realRoot, realCandidate);
	if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) {
		throw new NshHostError("PATH_ESCAPE", "Skill entry symlink target escapes plugin revision directory");
	}
	return realCandidate;
}

function validateStructuredArgs(args: readonly string[]): readonly string[] {
	for (const arg of args) {
		if (typeof arg !== "string" || arg.includes("\0")) {
			throw new NshHostError("INVALID_ARGS", "Skill runner only accepts NUL-free structured string args");
		}
	}
	return args;
}

/**
 * Controlled skill script runner:
 * - Executes only verified package-internal entrypoints with structured args (`shell: false`)
 * - Injects only granted env keys into a sanitized environment (strips hijack vars, never writes ~/.env)
 * - Pipes stdout/stderr through cross-chunk `SecretRedactor`
 * - Immediately terminates active child process if the bound Grant freezes or rotates
 */
export class ControlledSkillRunner {
	constructor(
		private readonly injector: SecretInjector,
		private readonly grantService: GrantService,
		private readonly redactor: SecretRedactor = new SecretRedactor(),
	) {}

	async run(request: SkillRunRequest): Promise<SkillRunResult> {
		const verifiedEntry = resolveVerifiedSkillEntry(request.pluginRevisionDir, request.entryRelativePath);
		const safeArgs = validateStructuredArgs(request.args);
		const command = request.command.trim();
		if (!command || hasControlChar(command)) {
			throw new NshHostError("INVALID_ARGS", "Invalid skill runner command");
		}

		const injection = request.provider
			? await this.injector.resolveForSkillAction({
					consumerId: request.consumerId,
					provider: request.provider,
					projectCwd: request.projectCwd,
					allowedEnvKeys: request.allowedEnvKeys,
				})
			: null;
		if (injection && !injection.allowed) {
			throw new NshHostError(
				"GRANT_DENIED",
				`Skill execution blocked: ${injection.reason ?? "grant unavailable"}`,
			);
		}
		const env = buildSanitizedChildEnv(process.env, injection?.env ?? {});
		return this.spawnRedactedChild({
			command,
			args: [verifiedEntry, ...safeArgs],
			cwd: request.cwd,
			env,
			timeoutMs: request.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			grantId: injection?.grantId,
			injectedCount: injection?.injectedCount ?? 0,
			releaseSecret: injection?.release ?? (() => undefined),
		});
	}

	private spawnRedactedChild(opts: {
		readonly command: string;
		readonly args: readonly string[];
		readonly cwd: string;
		readonly env: Record<string, string>;
		readonly timeoutMs: number;
		readonly grantId?: string;
		readonly injectedCount: number;
		readonly releaseSecret: () => void;
	}): Promise<SkillRunResult> {
		const outRedactor = this.redactor.createChunkRedactor();
		const errRedactor = this.redactor.createChunkRedactor();
		const outChunks: string[] = [];
		const errChunks: string[] = [];
		let terminatedByFreeze = false;

		return new Promise<SkillRunResult>((resolvePromise, rejectPromise) => {
			const child = spawn(opts.command, opts.args, {
				cwd: opts.cwd,
				env: opts.env,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
			const offFreeze = this.grantService.onFreezeOrRotate((ev) => {
				if (opts.grantId && ev.grantId === opts.grantId) {
					terminatedByFreeze = true;
					child.kill("SIGTERM");
				}
			});
			const timer = opts.timeoutMs > 0 ? setTimeout(() => child.kill("SIGTERM"), opts.timeoutMs) : null;
			timer?.unref?.();
			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");
			child.stdout.on("data", (c: string) => {
				const s = outRedactor.push(c);
				if (s) outChunks.push(s);
			});
			child.stderr.on("data", (c: string) => {
				const s = errRedactor.push(c);
				if (s) errChunks.push(s);
			});
			const cleanup = () => {
				if (timer) clearTimeout(timer);
				offFreeze();
				opts.releaseSecret();
			};
			child.on("error", (err) => {
				cleanup();
				rejectPromise(err);
			});
			child.on("close", (exitCode, signal) => {
				const tailOut = outRedactor.flush();
				const tailErr = errRedactor.flush();
				if (tailOut) outChunks.push(tailOut);
				if (tailErr) errChunks.push(tailErr);
				cleanup();
				resolvePromise({
					exitCode,
					signal,
					stdout: outChunks.join(""),
					stderr: errChunks.join(""),
					injectedCount: opts.injectedCount,
					terminatedByFreeze,
				});
			});
		});
	}
}
