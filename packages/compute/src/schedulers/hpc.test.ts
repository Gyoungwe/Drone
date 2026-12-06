import { describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../types";
import {
	buildPipelineDryRunArgs,
	buildQsubArgs,
	buildSbatchArgs,
	dryRunPipeline,
	PbsSchedulerAdapter,
	parseQstatFull,
	parseSacctOutput,
	parseSbatchJobId,
	parseSqueueLine,
	SlurmSchedulerAdapter,
} from "./hpc";

class ScriptedRunner implements CommandRunner {
	readonly calls: Array<{ command: string; args: readonly string[]; cwd?: string }> = [];
	constructor(private readonly responder: (command: string, args: readonly string[]) => CommandResult) {}

	async run(command: string, args: readonly string[], options?: { cwd?: string }): Promise<CommandResult> {
		this.calls.push({ command, args: [...args], cwd: options?.cwd });
		return this.responder(command, args);
	}
}

describe("SlurmSchedulerAdapter", () => {
	it("submits via sbatch --parsable, polls squeue, reconciles sacct, and cancels via scancel", async () => {
		const runner = new ScriptedRunner((cmd) => {
			if (cmd === "sbatch") return { exitCode: 0, stdout: "481920;bio-cluster\n" };
			if (cmd === "squeue") return { exitCode: 0, stdout: "RUNNING|01:23:45|None\n" };
			if (cmd === "sacct") {
				return {
					exitCode: 0,
					stdout: "481920|COMPLETED|0:0|12456K|02:10:00\n481920.batch|COMPLETED|0:0|12456K|02:10:00\n",
				};
			}
			if (cmd === "scancel") return { exitCode: 0, stdout: "" };
			return { exitCode: 1, stdout: "", stderr: "unexpected" };
		});
		const slurm = new SlurmSchedulerAdapter(runner);
		const submitted = await slurm.submit({
			jobId: "rnaseq-01",
			scriptPath: "/work/job.sh",
			cpus: 16,
			memoryBytes: 32 * 1024 ** 3,
			wallTimeSeconds: 7200,
			partition: "compute",
		});
		expect(submitted.scheduler).toBe("slurm");
		expect(submitted.schedulerJobId).toBe("481920");
		expect(submitted.command).toContain("--parsable");
		expect(submitted.command).toContain("--partition=compute");

		const status = await slurm.poll("481920");
		expect(status).toEqual({
			scheduler: "slurm",
			schedulerJobId: "481920",
			state: "running",
			rawState: "RUNNING",
			elapsed: "01:23:45",
			reason: "None",
		});

		const acct = await slurm.accounting("481920");
		expect(acct).toEqual({
			schedulerJobId: "481920",
			state: "succeeded",
			rawState: "COMPLETED",
			exitCode: 0,
			maxRss: "12456K",
			elapsed: "02:10:00",
		});

		expect(await slurm.cancel("481920")).toBe(true);
		expect(runner.calls.map((c) => c.command)).toEqual(["sbatch", "squeue", "sacct", "scancel"]);
	});

	it("parses sbatch, squeue, and sacct edge formats and rejects unsafe tokens", () => {
		expect(parseSbatchJobId("99123_4;hpc")).toBe("99123_4");
		expect(parseSqueueLine("99123_4", "PENDING|0:00|Resources")).toMatchObject({
			state: "queued",
			reason: "Resources",
		});
		expect(parseSacctOutput("99123_4", "99123_4|OUT_OF_MEMORY|137:0|64000M|00:45:12")).toMatchObject({
			state: "failed",
			exitCode: 137,
			maxRss: "64000M",
		});
		expect(() => buildSbatchArgs({ jobId: "bad;id", scriptPath: "/tmp/a.sh" })).toThrow();
	});
});

describe("PbsSchedulerAdapter", () => {
	it("submits via qsub, polls qstat -f, and cancels via qdel", async () => {
		const runner = new ScriptedRunner((cmd) => {
			if (cmd === "qsub") return { exitCode: 0, stdout: "77412.pbs-head\n" };
			if (cmd === "qstat") {
				return {
					exitCode: 0,
					stdout: [
						"Job Id: 77412.pbs-head",
						"    job_state = R",
						"    resources_used.walltime = 00:34:10",
						"    resources_used.mem = 8192mb",
					].join("\n"),
				};
			}
			if (cmd === "qdel") return { exitCode: 0, stdout: "" };
			return { exitCode: 1, stdout: "" };
		});
		const pbs = new PbsSchedulerAdapter(runner);
		const submitted = await pbs.submit({
			jobId: "iqtree-01",
			scriptPath: "/work/pbs.sh",
			cpus: 8,
			memoryBytes: 16 * 1024 ** 3,
			wallTimeSeconds: 3600,
			queue: "bioq",
		});
		expect(submitted.scheduler).toBe("pbs");
		expect(submitted.schedulerJobId).toBe("77412.pbs-head");
		expect(buildQsubArgs({ jobId: "iqtree-01", scriptPath: "/work/pbs.sh", queue: "bioq" })).toContain(
			"bioq",
		);

		const status = await pbs.poll("77412.pbs-head");
		expect(status).toEqual({
			scheduler: "pbs",
			schedulerJobId: "77412.pbs-head",
			state: "running",
			rawState: "R",
			elapsed: "00:34:10",
			memoryUsed: "8192mb",
		});

		expect(parseQstatFull("77412.pbs-head", "job_state = F\nExit_status = 1\n")).toMatchObject({
			state: "failed",
			exitCode: 1,
		});
		expect(await pbs.cancel("77412.pbs-head")).toBe(true);
	});
});

describe("dryRunPipeline", () => {
	it("auto-detects apptainer and appends --profile apptainer for Nextflow -preview", async () => {
		const runner = new ScriptedRunner((cmd) => {
			if (cmd === "apptainer") return { exitCode: 0, stdout: "apptainer version 1.3.4" };
			if (cmd === "nextflow") return { exitCode: 0, stdout: "Preview OK" };
			return { exitCode: 1, stdout: "" };
		});
		const res = await dryRunPipeline(runner, {
			engine: "nextflow",
			entrypoint: "main.nf",
			configPath: "nextflow.config",
			cwd: "/work/nf",
		});
		expect(res.ok).toBe(true);
		expect(res.containerProfile).toBe("apptainer");
		expect(res.command).toEqual([
			"nextflow",
			"run",
			"main.nf",
			"-preview",
			"-c",
			"nextflow.config",
			"--profile",
			"apptainer",
		]);
	});

	it("auto-detects singularity and appends --use-singularity for Snakemake --dry-run", async () => {
		const runner = new ScriptedRunner((cmd) => {
			if (cmd === "apptainer") return { exitCode: 127, stdout: "" };
			if (cmd === "singularity") return { exitCode: 0, stdout: "singularity-ce 4.1.0" };
			if (cmd === "snakemake") return { exitCode: 0, stdout: "Job stats: total 4" };
			return { exitCode: 1, stdout: "" };
		});
		const res = await dryRunPipeline(runner, {
			engine: "snakemake",
			entrypoint: "Snakefile",
			cores: 4,
			cwd: "/work/smk",
		});
		expect(res.ok).toBe(true);
		expect(res.containerProfile).toBe("singularity");
		expect(res.command).toEqual([
			"snakemake",
			"--snakefile",
			"Snakefile",
			"--dry-run",
			"--cores",
			"4",
			"--use-singularity",
		]);
	});

	it("omits container flags when containerRuntime is none", () => {
		const built = buildPipelineDryRunArgs({ engine: "snakemake", entrypoint: "Snakefile", cwd: "." }, null);
		expect(built.args).not.toContain("--use-singularity");
	});
});

describe("HPC argument hardening", () => {
	it("rejects leading-hyphen CLI flags, arbitrary executables, and non-finite resources", () => {
		expect(() => buildSbatchArgs({ jobId: "ok1", scriptPath: "--test-only" })).toThrow();
		expect(() => buildSbatchArgs({ jobId: "ok1", scriptPath: "/work/a.sh", partition: "-p" })).toThrow();
		expect(() => buildQsubArgs({ jobId: "ok1", scriptPath: "/work/a.sh", queue: "-N" })).toThrow();
		expect(() =>
			buildPipelineDryRunArgs(
				{ engine: "nextflow", entrypoint: "main.nf", cwd: ".", executable: "/bin/sh" },
				null,
			),
		).toThrow();
		expect(() =>
			buildPipelineDryRunArgs({ engine: "nextflow", entrypoint: "--version", cwd: "." }, null),
		).toThrow();
		expect(
			buildSbatchArgs({
				jobId: "nan1",
				scriptPath: "/work/a.sh",
				cpus: Number.NaN,
				wallTimeSeconds: Number.POSITIVE_INFINITY,
			}),
		).toContain("--cpus-per-task=1");
	});
});
