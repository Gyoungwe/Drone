import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type {
	HostProfile,
	JobSpec,
	RunnerCommand,
	ShellChannel,
	TransportExecRequest,
	TransportExecResult,
} from "@drone/compute";
import { atomicWriteFile } from "../atomic-write";
import { droneDir } from "../storage/drone-dir";
import { ComputeTransportError, resolveInside, safeRelativePath } from "./compute-operation-lifetime";
import {
	type CollectingTransport,
	captureOutput,
	DEFAULT_MAX_RESPONSE_BYTES,
	DEFAULT_MAX_UPLOAD_BYTES,
	DEFAULT_TIMEOUT_MS,
	type DefaultComputeExecutorOptions,
	expandHome,
	readUpload,
	safeRemoteAbsolutePath,
	shellQuote,
	toBuffer,
	withTimeout,
	writable,
} from "./runner-helpers";
import {
	appendOpenSshHostArgs,
	HostKeyPolicy,
	isSafeSshToken,
	sshLines,
	strictSshOptions,
} from "./ssh-host-config";

function processShell(child: ChildProcessWithoutNullStreams): ShellChannel {
	return {
		stdin: writable(child.stdin),
		stdout: child.stdout,
		stderr: child.stderr,
		close: async () => {
			if (!child.killed) child.kill();
		},
	};
}

function collectProcess(
	child: ChildProcessWithoutNullStreams,
	input: string | Uint8Array | undefined,
	timeoutMs: number,
	label: string,
	getLimit: () => number,
	limitMessage: string,
	stopOnLimit = false,
): Promise<TransportExecResult> {
	let limitError: Error | undefined;
	const output = captureOutput(child.stdout, child.stderr, (bytes) => {
		if (stopOnLimit && limitError) return false;
		if (!(bytes > getLimit())) return true;
		limitError = new ComputeTransportError("output-limit", limitMessage);
		child.kill("SIGKILL");
		return false;
	});
	child.stdin.end(input === undefined ? undefined : toBuffer(input));
	return withTimeout(
		new Promise<TransportExecResult>((resolveResult, rejectResult) => {
			child.once("error", rejectResult);
			child.once("close", (code, signal) => {
				if (limitError) return rejectResult(limitError);
				if (signal)
					return rejectResult(
						new ComputeTransportError("process-signal", `${label} terminated by ${signal}`, true),
					);
				resolveResult({ exitCode: code ?? 1, ...output() });
			});
		}),
		timeoutMs,
		() => child.kill("SIGKILL"),
	);
}

export class LocalRunnerTransport implements CollectingTransport {
	private readonly jobs = new Map<string, string>();
	private disposed = false;

	constructor(
		readonly runnerPath: string,
		private readonly python: string,
		private readonly timeoutMs: number,
		private readonly maxResponseBytes: number,
		private readonly maxUploadBytes: number,
		private readonly remoteRoot: string,
	) {}

	async runRunner(
		command: RunnerCommand,
		input: string,
		timeoutMs = this.timeoutMs,
	): Promise<TransportExecResult> {
		if (this.disposed) throw new ComputeTransportError("disposed", "Local runner transport is disposed");
		return await this.spawnProcess([this.runnerPath, command], input, timeoutMs);
	}

	async exec(request: TransportExecRequest): Promise<TransportExecResult> {
		const [script, command] = request.argv;
		if (!script || !command)
			throw new ComputeTransportError("invalid-command", "Runner command is incomplete");
		return await this.spawnProcess([script, command], request.stdin, request.timeoutMs ?? this.timeoutMs);
	}

	private async spawnProcess(
		args: readonly string[],
		input: string | Uint8Array | undefined,
		timeoutMs: number,
	): Promise<TransportExecResult> {
		const child = spawn(this.python, args, {
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
			env: { ...process.env, DRONE_REMOTE_ROOT: this.remoteRoot },
		});
		return await collectProcess(
			child,
			input,
			timeoutMs,
			"Runner",
			() => this.maxResponseBytes,
			"Runner output exceeds the response limit",
			true,
		);
	}

	async upload(request: Parameters<CollectingTransport["upload"]>[0]): Promise<void> {
		const destination = resolve(request.destination);
		const data = await readUpload(request.source, () => request.maxBytes ?? this.maxUploadBytes);
		await mkdir(dirname(destination), { recursive: true });
		// Temp + rename replaces a planted symlink instead of writing/chmod-ing its target.
		await atomicWriteFile(destination, data, { mkdir: false, mode: 0o600 });
	}

	async download(request: Parameters<CollectingTransport["download"]>[0]): Promise<Uint8Array> {
		const path = safeRelativePath(request.source);
		for (const workDir of this.jobs.values()) {
			const candidate = resolveInside(workDir, path);
			try {
				const info = await lstat(candidate);
				if (!info.isFile() || info.isSymbolicLink())
					throw new ComputeTransportError("unsafe-artifact", `Artifact is not a regular file: ${path}`);
				if (request.maxBytes !== undefined && info.size > request.maxBytes)
					throw new ComputeTransportError("download-limit", "Download exceeds limit");
				const data = await readFile(candidate);
				if (request.destination) await writeFile(resolve(request.destination), data);
				return data;
			} catch (error) {
				if (error instanceof ComputeTransportError) throw error;
			}
		}
		throw new ComputeTransportError("not-found", `Runner artifact not found: ${path}`);
	}

	async openShell(): Promise<ShellChannel> {
		const child = spawn(process.env.SHELL ?? "/bin/sh", [], {
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
		});
		return processShell(child);
	}

	remember(spec: JobSpec): void {
		// runner.py owns the durable run location. Keep the same root it receives
		// through the environment instead of trusting the caller's workDir field.
		this.jobs.set(spec.jobId, resolve(this.remoteRoot, "runs", spec.jobId, "outputs"));
	}
	async close(): Promise<void> {
		this.disposed = true;
	}
}

/**
 * OpenSSH is deliberately a separate fallback. It is useful for ProxyCommand,
 * GSSAPI and certificate configurations that ssh2 cannot represent. BatchMode
 * and strict host checking make this path non-interactive by construction.
 */
export class OpenSshRunnerTransport implements CollectingTransport {
	private disposed = false;
	private checkedHostKey = false;
	private readonly policy: HostKeyPolicy;

	constructor(
		private readonly host: HostProfile,
		private readonly options: DefaultComputeExecutorOptions,
		private readonly agentDir: string,
		readonly runnerPath: string,
		private readonly runnerRoot: string,
	) {
		this.policy = new HostKeyPolicy(options, agentDir);
	}

	private sshArgs(): string[] {
		if (!isSafeSshToken(this.host.host)) throw new Error(`Invalid SSH host: ${this.host.alias}`);
		if (this.host.username !== undefined && !isSafeSshToken(this.host.username))
			throw new Error(`Invalid SSH username for ${this.host.alias}`);
		const userHost = `${this.host.username ? `${this.host.username}@` : ""}${this.host.host}`;
		const droneKnownHosts = expandHome(
			this.options.knownHostsPath ?? join(droneDir(this.agentDir), "compute", "known_hosts"),
		);
		const args = [...strictSshOptions(droneKnownHosts), "-o", "BatchMode=yes", "-o", "ForwardAgent=no"];
		appendOpenSshHostArgs(args, this.host);
		args.push("--", userHost);
		return args;
	}

	private async run(
		argv: readonly string[],
		input: Uint8Array | string | undefined,
		timeoutMs: number,
		maxOutputBytes?: number,
		limitMessage = "OpenSSH response exceeds limit",
	): Promise<TransportExecResult> {
		if (this.disposed) throw new ComputeTransportError("disposed", "OpenSSH transport is disposed");
		await this.ensureHostKey();
		const child = spawn("ssh", argv, { stdio: ["pipe", "pipe", "pipe"], shell: false });
		return await collectProcess(
			child,
			input,
			timeoutMs,
			"OpenSSH",
			() => maxOutputBytes ?? this.options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
			limitMessage,
			maxOutputBytes !== undefined,
		);
	}

	private async ensureHostKey(): Promise<void> {
		if (this.checkedHostKey) return;
		if (!isSafeSshToken(this.host.host)) throw new Error(`Invalid SSH host: ${this.host.alias}`);
		if (!this.host.hostKeyFingerprint && (await this.policy.pinned(this.host))) return;
		const args = [
			"-p",
			String(this.host.port ?? 22),
			"-T",
			"5",
			"-t",
			"ed25519,ecdsa,rsa",
			"--",
			this.host.host,
		];
		const scan = spawn("ssh-keyscan", args, { stdio: ["ignore", "pipe", "pipe"], shell: false });
		const output = captureOutput(scan.stdout, scan.stderr);
		const code = await withTimeout(
			new Promise<number | null>((resolveScan, rejectScan) => {
				scan.once("error", rejectScan);
				scan.once("close", resolveScan);
			}),
			this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			() => scan.kill("SIGKILL"),
		);
		const { stdout, stderr } = output();
		if (code !== 0 || stdout.length === 0)
			throw new ComputeTransportError("host-key-scan", stderr.toString("utf8") || "ssh-keyscan failed", true);
		const lines = sshLines(stdout.toString("utf8"));
		const fields = (lines.find((line) => line.includes(" ssh-ed25519 ")) ?? lines[0])?.split(/\s+/u);
		if (!fields || fields.length < 3)
			throw new ComputeTransportError("host-key-scan", "ssh-keyscan returned no host key");
		const encodedKey = fields[2];
		if (!encodedKey)
			throw new ComputeTransportError("host-key-scan", "ssh-keyscan returned an empty host key");
		const key = Buffer.from(encodedKey, "base64");
		await this.policy.verify(this.host, key);
		this.checkedHostKey = true;
	}

	async runRunner(
		command: RunnerCommand,
		input: string,
		timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
	): Promise<TransportExecResult> {
		return await this.exec({
			argv: ["env", `DRONE_REMOTE_ROOT=${this.runnerRoot}`, "python3", this.runnerPath, command],
			stdin: input,
			timeoutMs,
		});
	}

	async exec(request: TransportExecRequest): Promise<TransportExecResult> {
		const command = request.argv.map(shellQuote).join(" ");
		return await this.run(
			[...this.sshArgs(), command],
			request.stdin,
			request.timeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		);
	}

	private quoteRemotePath(remotePath: string): string {
		return remotePath.startsWith("~/")
			? `"$HOME"/${shellQuote(remotePath.slice(2))}`
			: shellQuote(remotePath);
	}

	async upload(request: Parameters<CollectingTransport["upload"]>[0]): Promise<void> {
		const destination = safeRemoteAbsolutePath(request.destination);
		const data = await readUpload(
			request.source,
			() => request.maxBytes ?? this.options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES,
		);
		const parentDir = dirname(destination);
		const quotedDest = this.quoteRemotePath(destination);
		const mkdirPrefix =
			parentDir && parentDir !== "." && parentDir !== "~"
				? `mkdir -p -- ${this.quoteRemotePath(parentDir)} && `
				: "";
		const command = `${mkdirPrefix}base64 -d > ${quotedDest}`;
		const encoded = data.toString("base64");
		const result = await this.run(
			[...this.sshArgs(), command],
			encoded,
			this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
		);
		if (result.exitCode !== 0)
			throw new ComputeTransportError(
				"upload-failed",
				Buffer.from(result.stderr).toString("utf8") || "OpenSSH upload failed",
				true,
			);
	}

	async download(request: Parameters<CollectingTransport["download"]>[0]): Promise<Uint8Array> {
		const source = safeRemoteAbsolutePath(request.source);
		const maxBytes = request.maxBytes ?? this.options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
		const result = await this.run(
			[...this.sshArgs(), `cat -- ${this.quoteRemotePath(source)}`],
			undefined,
			this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			maxBytes,
			"Download exceeds limit",
		);
		if (result.exitCode !== 0)
			throw new ComputeTransportError(
				"download-failed",
				Buffer.from(result.stderr).toString("utf8") || "OpenSSH download failed",
				true,
			);
		const output = Buffer.from(result.stdout);
		if (output.byteLength > maxBytes)
			throw new ComputeTransportError("download-limit", "Download exceeds limit");
		if (request.destination) await writeFile(resolve(request.destination), output);
		return output;
	}

	async openShell(): Promise<ShellChannel> {
		const child = spawn("ssh", this.sshArgs(), { stdio: ["pipe", "pipe", "pipe"], shell: false });
		return processShell(child);
	}

	async close(): Promise<void> {
		this.disposed = true;
	}
}
