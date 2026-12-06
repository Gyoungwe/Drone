import type { CommandResult, CommandRunner, JobState } from "../types";

export type HpcSchedulerKind = "slurm" | "pbs";
export type PipelineEngine = "nextflow" | "snakemake";
export type ContainerProfile = "apptainer" | "singularity";

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_SCRIPT = /^[A-Za-z0-9_./:@+][A-Za-z0-9_./:@+-]*$/;
const SLURM_JOB_ID = /^[0-9]+(?:_[0-9]+)?$/;
const PBS_JOB_ID = /^[0-9]+(?:\[\])?(?:\.[A-Za-z0-9._-]+)?$/;

export interface HpcJobSubmitSpec {
	readonly jobId: string;
	readonly scriptPath: string;
	readonly cpus?: number;
	readonly memoryBytes?: number;
	readonly wallTimeSeconds?: number;
	readonly partition?: string;
	readonly queue?: string;
	readonly account?: string;
}
export interface HpcSubmitResult {
	readonly scheduler: HpcSchedulerKind;
	readonly schedulerJobId: string;
	readonly command: readonly string[];
	readonly rawOutput: string;
}
export interface HpcQueueStatus {
	readonly scheduler: HpcSchedulerKind;
	readonly schedulerJobId: string;
	readonly state: JobState;
	readonly rawState: string;
	readonly elapsed?: string;
	readonly reason?: string;
	readonly memoryUsed?: string;
	readonly exitCode?: number;
}
export interface HpcAccountingRecord {
	readonly schedulerJobId: string;
	readonly state: JobState;
	readonly rawState: string;
	readonly exitCode?: number;
	readonly maxRss?: string;
	readonly elapsed?: string;
}
export interface PipelineDryRunOptions {
	readonly engine: PipelineEngine;
	readonly entrypoint: string;
	readonly cwd: string;
	readonly configPath?: string;
	readonly cores?: number;
	readonly extraArgs?: readonly string[];
	readonly containerRuntime?: ContainerProfile | "none" | "auto";
	readonly executable?: string;
}
export interface PipelineDryRunResult {
	readonly ok: boolean;
	readonly engine: PipelineEngine;
	readonly containerProfile: ContainerProfile | null;
	readonly command: readonly string[];
	readonly result: CommandResult;
}

function assertSafeToken(value: string, label: string, pattern = SAFE_NAME): string {
	if (!value || !pattern.test(value) || value.includes("..")) {
		throw new Error(`Invalid HPC ${label}: ${value}`);
	}
	return value;
}

function positiveInt(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(1, Math.trunc(value)) : fallback;
}

function assertSafeExecutable(executable: string | undefined, engine: PipelineEngine): string {
	if (!executable) return engine;
	const safe = assertSafeToken(executable, "executable", SAFE_SCRIPT);
	const base = safe.split(/[\\/]/).pop() ?? "";
	if (base !== engine) throw new Error(`Invalid HPC executable for ${engine}: ${executable}`);
	return safe;
}

function formatWallTime(seconds: number): string {
	const clamped = Number.isFinite(seconds) ? Math.max(60, Math.ceil(seconds)) : 86400;
	const h = Math.floor(clamped / 3600);
	const m = Math.floor((clamped % 3600) / 60);
	const s = clamped % 60;
	return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function mapSlurmState(raw: string): JobState {
	const code = raw.trim().split(/\s+/)[0]?.toUpperCase().replace(/\+$/, "") ?? "";
	if (code === "PENDING" || code === "CONFIGURING" || code === "RESIZING") return "queued";
	if (code === "RUNNING" || code === "COMPLETING" || code === "SUSPENDED" || code === "STAGE_OUT")
		return "running";
	if (code === "COMPLETED") return "succeeded";
	if (code.startsWith("CANCELLED") || code === "PREEMPTED") return "cancelled";
	if (code === "FAILED" || code === "TIMEOUT" || code === "NODE_FAIL" || code === "OUT_OF_MEMORY")
		return "failed";
	return "unknown";
}

export function mapPbsState(raw: string): JobState {
	const code = raw.trim().toUpperCase();
	if (code === "Q" || code === "H" || code === "W" || code === "T") return "queued";
	if (code === "R" || code === "E" || code === "S") return "running";
	if (code === "C" || code === "F") return "succeeded";
	return "unknown";
}

export function buildSbatchArgs(spec: HpcJobSubmitSpec): string[] {
	const jobId = assertSafeToken(spec.jobId, "jobId");
	const script = assertSafeToken(spec.scriptPath, "scriptPath", SAFE_SCRIPT);
	const cpus = positiveInt(spec.cpus, 1);
	const wallSeconds =
		typeof spec.wallTimeSeconds === "number" && Number.isFinite(spec.wallTimeSeconds)
			? spec.wallTimeSeconds
			: 86400;
	const wallMinutes = Math.max(1, Math.ceil(wallSeconds / 60));
	const args = [
		"--parsable",
		`--job-name=drone-${jobId}`,
		`--comment=${jobId}`,
		`--cpus-per-task=${cpus}`,
		`--time=${wallMinutes}`,
	];
	if (typeof spec.memoryBytes === "number" && Number.isFinite(spec.memoryBytes) && spec.memoryBytes > 0)
		args.push(`--mem=${Math.max(1, Math.ceil(spec.memoryBytes / (1024 * 1024)))}`);
	if (spec.partition) args.push(`--partition=${assertSafeToken(spec.partition, "partition")}`);
	if (spec.account) args.push(`--account=${assertSafeToken(spec.account, "account")}`);
	args.push(script);
	return args;
}

export function parseSbatchJobId(stdout: string): string {
	const firstLine = stdout.trim().split(/\r?\n/)[0] ?? "";
	const id = firstLine.split(";")[0]?.trim() ?? "";
	if (!SLURM_JOB_ID.test(id)) throw new Error(`Invalid sbatch job id: "${firstLine}"`);
	return id;
}

export function parseSqueueLine(schedulerJobId: string, stdout: string): HpcQueueStatus | null {
	const line = stdout
		.split(/\r?\n/)
		.map((l) => l.trim())
		.find(Boolean);
	if (!line) return null;
	const [rawState = "", elapsed = "", reason = ""] = line.split("|");
	return {
		scheduler: "slurm",
		schedulerJobId,
		state: mapSlurmState(rawState),
		rawState: rawState.trim(),
		...(elapsed.trim() ? { elapsed: elapsed.trim() } : {}),
		...(reason.trim() ? { reason: reason.trim() } : {}),
	};
}

export function parseSacctOutput(schedulerJobId: string, stdout: string): HpcAccountingRecord | null {
	const rows = stdout
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean)
		.map((line) => line.split("|"));
	const row = rows.find((parts) => parts[0] === schedulerJobId) ?? rows[0];
	if (!row || row.length < 2) return null;
	const [, rawState = "", rawExit = "", rawMaxRss = "", rawElapsed = ""] = row;
	const exitPrefix = rawExit.split(":")[0]?.trim();
	const parsedExit = exitPrefix && /^\d+$/.test(exitPrefix) ? Number(exitPrefix) : undefined;
	return {
		schedulerJobId,
		state: mapSlurmState(rawState),
		rawState: rawState.trim(),
		...(parsedExit !== undefined ? { exitCode: parsedExit } : {}),
		...(rawMaxRss.trim() ? { maxRss: rawMaxRss.trim() } : {}),
		...(rawElapsed.trim() ? { elapsed: rawElapsed.trim() } : {}),
	};
}

export class SlurmSchedulerAdapter {
	constructor(private readonly runner: CommandRunner) {}

	async submit(spec: HpcJobSubmitSpec, cwd?: string): Promise<HpcSubmitResult> {
		const args = buildSbatchArgs(spec);
		const res = await this.runner.run("sbatch", args, cwd ? { cwd } : undefined);
		const stdout = res.stdout ?? "";
		if (res.exitCode !== 0)
			throw new Error(`sbatch failed (${res.exitCode}): ${res.stderr?.trim() || stdout.trim()}`);
		return {
			scheduler: "slurm",
			schedulerJobId: parseSbatchJobId(stdout),
			command: ["sbatch", ...args],
			rawOutput: stdout.trim(),
		};
	}

	async poll(schedulerJobId: string): Promise<HpcQueueStatus | null> {
		assertSafeToken(schedulerJobId, "schedulerJobId", SLURM_JOB_ID);
		const res = await this.runner.run("squeue", ["-j", schedulerJobId, "-h", "-o", "%T|%M|%R"]);
		return res.exitCode === 0 ? parseSqueueLine(schedulerJobId, res.stdout ?? "") : null;
	}

	async accounting(schedulerJobId: string): Promise<HpcAccountingRecord | null> {
		assertSafeToken(schedulerJobId, "schedulerJobId", SLURM_JOB_ID);
		const res = await this.runner.run("sacct", [
			"-j",
			schedulerJobId,
			"--parsable2",
			"--noheader",
			"-o",
			"JobID,State,ExitCode,MaxRSS,Elapsed",
		]);
		return res.exitCode === 0 ? parseSacctOutput(schedulerJobId, res.stdout ?? "") : null;
	}

	async cancel(schedulerJobId: string): Promise<boolean> {
		assertSafeToken(schedulerJobId, "schedulerJobId", SLURM_JOB_ID);
		const res = await this.runner.run("scancel", [schedulerJobId]);
		return res.exitCode === 0;
	}
}

export function buildQsubArgs(spec: HpcJobSubmitSpec): string[] {
	const jobId = assertSafeToken(spec.jobId, "jobId");
	const script = assertSafeToken(spec.scriptPath, "scriptPath", SAFE_SCRIPT);
	const cpus = positiveInt(spec.cpus, 1);
	const wall = formatWallTime(spec.wallTimeSeconds ?? 86400);
	const resources = [`ncpus=${cpus}`, `walltime=${wall}`];
	if (typeof spec.memoryBytes === "number" && Number.isFinite(spec.memoryBytes) && spec.memoryBytes > 0) {
		const mb = Math.max(1, Math.ceil(spec.memoryBytes / (1024 * 1024)));
		resources.push(`mem=${mb}mb`);
	}
	const args = ["-N", `drone-${jobId}`.slice(0, 15), "-l", resources.join(",")];
	const queue = spec.queue ?? spec.partition;
	if (queue) args.push("-q", assertSafeToken(queue, "queue"));
	if (spec.account) args.push("-A", assertSafeToken(spec.account, "account"));
	args.push(script);
	return args;
}

export function parseQsubJobId(stdout: string): string {
	const id = (stdout.trim().split(/\r?\n/)[0] ?? "").trim();
	if (!PBS_JOB_ID.test(id)) throw new Error(`Invalid qsub job id: "${id}"`);
	return id;
}

export function parseQstatFull(schedulerJobId: string, stdout: string): HpcQueueStatus | null {
	if (!stdout.trim()) return null;
	const stateMatch = /^\s*job_state\s*=\s*([A-Za-z])/m.exec(stdout);
	if (!stateMatch?.[1]) return null;
	const rawState = stateMatch[1].toUpperCase();
	const wallMatch = /^\s*resources_used\.walltime\s*=\s*(\S+)/m.exec(stdout);
	const memMatch = /^\s*resources_used\.mem\s*=\s*(\S+)/m.exec(stdout);
	const exitMatch = /^\s*Exit_status\s*=\s*(-?\d+)/m.exec(stdout);
	const exitCode = exitMatch?.[1] !== undefined ? Number(exitMatch[1]) : undefined;
	let state = mapPbsState(rawState);
	if ((rawState === "C" || rawState === "F") && exitCode !== undefined && exitCode !== 0) {
		state = "failed";
	}
	return {
		scheduler: "pbs",
		schedulerJobId,
		state,
		rawState,
		...(wallMatch?.[1] ? { elapsed: wallMatch[1] } : {}),
		...(memMatch?.[1] ? { memoryUsed: memMatch[1] } : {}),
		...(exitCode !== undefined ? { exitCode } : {}),
	};
}

export class PbsSchedulerAdapter {
	constructor(private readonly runner: CommandRunner) {}

	async submit(spec: HpcJobSubmitSpec, cwd?: string): Promise<HpcSubmitResult> {
		const args = buildQsubArgs(spec);
		const res = await this.runner.run("qsub", args, cwd ? { cwd } : undefined);
		const stdout = res.stdout ?? "";
		if (res.exitCode !== 0)
			throw new Error(`qsub failed (${res.exitCode}): ${res.stderr?.trim() || stdout.trim()}`);
		return {
			scheduler: "pbs",
			schedulerJobId: parseQsubJobId(stdout),
			command: ["qsub", ...args],
			rawOutput: stdout.trim(),
		};
	}

	async poll(schedulerJobId: string): Promise<HpcQueueStatus | null> {
		assertSafeToken(schedulerJobId, "schedulerJobId", PBS_JOB_ID);
		const res = await this.runner.run("qstat", ["-f", schedulerJobId]);
		return res.exitCode === 0 ? parseQstatFull(schedulerJobId, res.stdout ?? "") : null;
	}

	async cancel(schedulerJobId: string): Promise<boolean> {
		assertSafeToken(schedulerJobId, "schedulerJobId", PBS_JOB_ID);
		const res = await this.runner.run("qdel", [schedulerJobId]);
		return res.exitCode === 0;
	}
}

export async function detectContainerProfile(runner: CommandRunner): Promise<ContainerProfile | null> {
	for (const candidate of ["apptainer", "singularity"] as const) {
		try {
			const res = await runner.run(candidate, ["--version"]);
			if (res.exitCode === 0) return candidate;
		} catch {
			// Runtime absent; try next candidate.
		}
	}
	return null;
}

export function buildPipelineDryRunArgs(
	options: PipelineDryRunOptions,
	containerProfile: ContainerProfile | null,
): { readonly executable: string; readonly args: readonly string[] } {
	const entrypoint = assertSafeToken(options.entrypoint, "entrypoint", SAFE_SCRIPT);
	const executable = assertSafeExecutable(options.executable, options.engine);
	const extra = (options.extraArgs ?? []).map((arg) => {
		if (/[\0\r\n]/u.test(arg)) throw new Error("Invalid HPC extraArg containing control characters");
		return arg;
	});
	if (options.engine === "nextflow") {
		const args = ["run", entrypoint, "-preview"];
		if (options.configPath) args.push("-c", assertSafeToken(options.configPath, "configPath", SAFE_SCRIPT));
		if (containerProfile) args.push("--profile", containerProfile);
		if (extra.length) args.push(...extra);
		return { executable, args };
	}
	const args = ["--snakefile", entrypoint, "--dry-run", "--cores", String(positiveInt(options.cores, 1))];
	if (options.configPath) {
		args.push("--configfile", assertSafeToken(options.configPath, "configPath", SAFE_SCRIPT));
	}
	if (containerProfile) args.push("--use-singularity");
	if (extra.length) args.push(...extra);
	return { executable, args };
}

export async function dryRunPipeline(
	runner: CommandRunner,
	options: PipelineDryRunOptions,
): Promise<PipelineDryRunResult> {
	const mode = options.containerRuntime ?? "auto";
	const containerProfile: ContainerProfile | null =
		mode === "none" ? null : mode === "auto" ? await detectContainerProfile(runner) : mode;
	const { executable, args } = buildPipelineDryRunArgs(options, containerProfile);
	const result = await runner.run(executable, args, { cwd: options.cwd });
	return {
		ok: result.exitCode === 0,
		engine: options.engine,
		containerProfile,
		command: [executable, ...args],
		result,
	};
}
