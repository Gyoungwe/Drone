import { execFile } from "node:child_process";
import { lstat, mkdir, readdir, realpath, statfs } from "node:fs/promises";
import * as os from "node:os";
import { join, resolve, sep } from "node:path";
import {
	type BioEnvBootstrapRequest,
	type BioEnvBootstrapResult,
	countNpmPackages,
	countPipPackages,
	type HostEnvironment,
	type HostProbeCommand,
	hostProbeCommands,
	npmPackagesCommand,
	osLabel,
	parseVersion,
	pythonPackagesCommand,
} from "@drone/shared";

export type ProbeExec = (command: string, args: string[]) => Promise<string | null>;

export interface HostEnvDeps {
	platform: string;
	exec: ProbeExec;
	os: Pick<typeof os, "release" | "arch" | "hostname" | "cpus" | "totalmem" | "freemem" | "loadavg"> & {
		version?: () => string;
	};
	diskPath: string;
	statfs: (path: string) => Promise<{ blocks: number; bsize: number; bavail: number }>;
	listDroneEnvs?: () => Promise<string[]>;
	now: () => Date;
}

/** 固定命令、只读、5s 超时；失败返回 null（工具未安装不是错误）。 */
export const defaultExec: ProbeExec = (command, args) =>
	new Promise((resolve) => {
		execFile(
			command,
			args,
			{ timeout: 5000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, shell: process.platform === "win32" },
			(error, stdout, stderr) => {
				if (error && !stdout) return resolve(null);
				resolve(`${stdout}${stderr}`.trim() || null);
			},
		);
	});

/**
 * macOS `os.freemem()` only counts completely free pages, so a Mac with a warm file
 * cache always looks ~100% full. Activity Monitor treats inactive, speculative and
 * purgeable pages as available too; read them from `vm_stat`.
 */
export function parseVmStatAvailableBytes(output: string): number | null {
	const pageSize = Number(output.match(/page size of (\d+) bytes/u)?.[1]);
	if (!Number.isFinite(pageSize) || pageSize <= 0) return null;
	const pages = (label: string) => {
		const value = output.match(new RegExp(`^Pages ${label}:\\s+(\\d+)\\.`, "mu"))?.[1];
		return value === undefined ? null : Number(value);
	};
	const free = pages("free");
	if (free === null) return null;
	const reclaimable = ["inactive", "speculative", "purgeable"].reduce(
		(sum, label) => sum + (pages(label) ?? 0),
		0,
	);
	return (free + reclaimable) * pageSize;
}

async function run(deps: HostEnvDeps, c: HostProbeCommand): Promise<string | null> {
	try {
		return await deps.exec(c.command, c.args);
	} catch {
		return null;
	}
}

export async function probeHostEnvironment(deps: HostEnvDeps): Promise<HostEnvironment> {
	const cpus = deps.os.cpus();
	const load = deps.platform === "win32" ? null : (deps.os.loadavg()[0] ?? null);
	const [tools, pip, npm, disk, vmStat, droneEnvs] = await Promise.all([
		Promise.all(
			hostProbeCommands(deps.platform).map(async (c) => {
				const out = await run(deps, c);
				return { id: c.id, label: c.label, version: out ? parseVersion(out) : null };
			}),
		),
		run(deps, pythonPackagesCommand(deps.platform)),
		run(deps, npmPackagesCommand(deps.platform)),
		deps.statfs(deps.diskPath).then(
			(s) => ({ path: deps.diskPath, totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize }),
			() => null,
		),
		deps.platform === "darwin"
			? run(deps, { id: "vm_stat", label: "vm_stat", command: "vm_stat", args: [] })
			: Promise.resolve(null),
		deps.listDroneEnvs ? deps.listDroneEnvs().catch(() => []) : Promise.resolve([]),
	]);
	const totalMemory = deps.os.totalmem();
	const darwinAvailable = vmStat ? parseVmStatAvailableBytes(vmStat) : null;
	return {
		os: osLabel(deps.platform, deps.os.release(), deps.os.version?.()),
		kernel: deps.os.release(),
		arch: deps.os.arch(),
		hostname: deps.os.hostname(),
		cpu: {
			model: cpus[0]?.model.trim() ?? "",
			cores: cpus.length,
			loadPercent:
				load == null || cpus.length === 0
					? null
					: Math.min(100, Math.max(0, Math.round((load / cpus.length) * 100))),
		},
		memory: {
			totalBytes: totalMemory,
			freeBytes: darwinAvailable === null ? deps.os.freemem() : Math.min(totalMemory, darwinAvailable),
		},
		disk,
		tools,
		droneEnvs,
		pythonPackages: pip ? countPipPackages(pip) : null,
		npmPackages: npm ? countNpmPackages(npm) : null,
		probedAt: deps.now().toISOString(),
	};
}

const SAFE_ENV_NAME = /^[a-z0-9][a-z0-9._-]{0,47}$/;

export async function listIsolatedDroneEnvs(homeDir: string): Promise<string[]> {
	try {
		const entries = await readdir(join(homeDir, ".drone", "envs"), { withFileTypes: true });
		return entries
			.filter((entry) => entry.isDirectory() && SAFE_ENV_NAME.test(entry.name))
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}

export interface BioEnvBootstrapDeps {
	homeDir: string;
	runCommand?: (command: string, args: string[]) => Promise<{ ok: boolean; output: string }>;
}

const defaultBootstrapRun = (command: string, args: string[]): Promise<{ ok: boolean; output: string }> =>
	new Promise((resolveExec) => {
		execFile(
			command,
			args,
			{
				timeout: 120_000,
				windowsHide: true,
				maxBuffer: 8 * 1024 * 1024,
				shell: false,
			},
			(error, stdout, stderr) => {
				const output = `${stdout}${stderr}`.trim();
				resolveExec({ ok: !error, output: output || (error ? error.message : "") });
			},
		);
	});

async function isSymlinkIfExists(targetPath: string): Promise<boolean> {
	try {
		return (await lstat(targetPath)).isSymbolicLink();
	} catch {
		return false;
	}
}

async function ensureConfinedEnvsRoot(homeDir: string): Promise<string | null> {
	const droneDir = resolve(homeDir, ".drone");
	const envsRoot = resolve(droneDir, "envs");
	if ((await isSymlinkIfExists(droneDir)) || (await isSymlinkIfExists(envsRoot))) return null;
	await mkdir(envsRoot, { recursive: true });
	const [realHome, realRoot] = await Promise.all([realpath(homeDir), realpath(envsRoot)]);
	if (!realRoot.startsWith(`${realHome}${sep}`)) return null;
	return envsRoot;
}

/** Strictly creates an isolated bio environment inside `~/.drone/envs/<envName>` without touching system Python/R. */
export async function bootstrapBioEnv(
	req: BioEnvBootstrapRequest,
	deps: BioEnvBootstrapDeps,
): Promise<BioEnvBootstrapResult> {
	const manager = req?.manager;
	const envName = typeof req?.envName === "string" ? req.envName.trim() : "";
	if (manager !== "uv" && manager !== "micromamba") {
		return { ok: false, envName, envPath: "", manager: "uv", message: "Unsupported environment manager" };
	}
	if (!SAFE_ENV_NAME.test(envName)) {
		return { ok: false, envName, envPath: "", manager, message: "Invalid environment name" };
	}
	const envsRoot = await ensureConfinedEnvsRoot(deps.homeDir);
	if (!envsRoot) {
		return { ok: false, envName, envPath: "", manager, message: "Symlinked ~/.drone/envs root refused" };
	}
	const envPath = resolve(envsRoot, envName);
	if (!envPath.startsWith(`${envsRoot}${sep}`)) {
		return { ok: false, envName, envPath: "", manager, message: "Path escapes ~/.drone/envs" };
	}
	try {
		const existing = await lstat(envPath);
		if (existing.isSymbolicLink()) {
			return { ok: false, envName, envPath: "", manager, message: "Symlink target refused" };
		}
		return {
			ok: true,
			envName,
			envPath,
			manager,
			alreadyExists: true,
			message: "Environment already exists",
		};
	} catch (error: unknown) {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
			return { ok: false, envName, envPath: "", manager, message: "Unable to inspect environment path" };
		}
	}
	const runner = deps.runCommand ?? defaultBootstrapRun;
	const [cmd, args] =
		manager === "uv"
			? ["uv", ["venv", envPath]]
			: ["micromamba", ["create", "-y", "-p", envPath, "python=3.11"]];
	const result = await runner(cmd, args);
	return {
		ok: result.ok,
		envName,
		envPath,
		manager,
		message: result.ok ? `Created ${envPath}` : result.output || `${cmd} failed`,
	};
}

export function defaultHostEnvDeps(diskPath: string): HostEnvDeps {
	return {
		platform: process.platform,
		exec: defaultExec,
		os,
		diskPath,
		statfs: (p) => statfs(p),
		listDroneEnvs: () => listIsolatedDroneEnvs(diskPath),
		now: () => new Date(),
	};
}

/**
 * Sets `DRONE_KNOWLEDGE_DIR` fallback only when `PI_CODING_AGENT_DIR` is not explicitly overridden.
 * Prevents isolated runs (with custom `PI_CODING_AGENT_DIR`) from inheriting host `userData/knowledge`.
 */
export function applyDefaultKnowledgeDir(env: NodeJS.ProcessEnv, userDataDir: string): void {
	if (env.PI_CODING_AGENT_DIR?.trim()) return;
	env.DRONE_KNOWLEDGE_DIR ||= join(userDataDir, "knowledge");
}
