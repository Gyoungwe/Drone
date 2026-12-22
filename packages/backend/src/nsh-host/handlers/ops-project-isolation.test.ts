import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMeta, ComputeJob as SharedComputeJob } from "@drone/shared";
import { afterEach, expect, it, vi } from "vitest";
import { DirectJobs } from "../../compute/direct-job";
import type { DirectReply } from "../../compute/direct-remote";
import { answerDirectJob } from "../../compute/direct-request";
import { PermissionGate } from "../../permissions/gate";
import { type ComputeExecutor, ComputeService } from "../../services/compute";
import { type ComputeHostAdapter, createComputeServiceAdapter } from "../../services/compute-adapter";
import { StorageRegistry } from "../../storage/registry";
import { mapSharedComputeJob } from "../events-bridge";
import type { ComputeJob, DroneEvent, NshHostContext } from "../types";
import { createOpsHandlers } from "./ops";

const tempDirs: string[] = [];
afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function makeWorkspacePair(prefix: string) {
	const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	tempDirs.push(root);
	const [agentDir, projA, projB, linkA] = [
		join(root, "agent"),
		join(root, "project-a"),
		join(root, "project-b"),
		join(root, "link-a"),
	];
	await Promise.all([mkdir(agentDir), mkdir(projA), mkdir(projB)]);
	await symlink(projA, linkA);
	return { root, agentDir, projA, projB, linkA };
}

function makeSchedJob(id: string, extra?: Partial<SharedComputeJob>): SharedComputeJob {
	return {
		id,
		hostId: "hpc-01",
		state: "running",
		budget: { coreHours: 1, wallMinutes: 10, diskBytes: 0 },
		artifacts: [],
		updatedAt: new Date().toISOString(),
		...extra,
	};
}

function makeJobsFixture(agentDir: string, projA: string, projB: string) {
	const emitted: DroneEvent[] = [];
	const remote = vi.fn(
		async (_h: unknown, op: string): Promise<DirectReply> =>
			op === "start" ? { state: "running" } : { state: "succeeded", exitCode: 0, text: "secret-log-line" },
	);
	const directJobs = new DirectJobs(agentDir, () => undefined, remote);
	const sessionsData: SessionMeta[] = [
		{ sessionId: "sess-a", cwd: projA, createdAt: 1, modifiedAt: 2, messageCount: 1, active: false },
		{ sessionId: "sess-b", cwd: projB, createdAt: 1, modifiedAt: 2, messageCount: 1, active: false },
	];
	const schedJobs = [
		makeSchedJob("sched-a", { sessionId: "sess-a", projectDir: projA }),
		makeSchedJob("sched-b", { sessionId: "sess-b", projectDir: projB }),
		makeSchedJob("sched-global", { state: "succeeded" }),
	];
	const adapter = {
		listJobs: vi.fn(async (filter?: { hostId?: string; sessionId?: string }) =>
			schedJobs.filter(
				(j) =>
					(!filter?.hostId || j.hostId === filter.hostId) &&
					(!filter?.sessionId || j.sessionId === filter.sessionId),
			),
		),
		getJob: vi.fn(async (id: string) => schedJobs.find((j) => j.id === id) ?? null),
		getLogs: vi.fn(async (id: string) => ({
			jobId: id,
			text: `log-of-${id}`,
			cursor: "1",
			truncated: false,
			at: new Date().toISOString(),
		})),
	} as unknown as ComputeHostAdapter;
	const ctx: NshHostContext = {
		agentDir,
		defaultCwd: projA,
		workspaceRoots: new Set([projA, projB]),
		emitEvent: (ev) => emitted.push(ev),
		backend: {
			directJobs,
			computeAdapter: adapter,
			compute: { getHost: async () => ({ alias: "hpc-01", host: "hpc.invalid" }) } as never,
			sessions: {
				findSessionMeta: async (id: string) => sessionsData.find((s) => s.sessionId === id),
				listAllSessions: async () => sessionsData,
			} as never,
		},
	};
	return { emitted, directJobs, ops: createOpsHandlers(ctx) };
}

it("propagates authoritative session projectDir on direct jobs and emits job_updated", async () => {
	const { agentDir, projA, projB } = await makeWorkspacePair("i562-direct-");
	const { emitted, directJobs, ops } = makeJobsFixture(agentDir, projA, projB);
	try {
		const draftA = (await ops["ops.prepareDirect"]?.("hpc-01", {
			root: "/remote",
			cwd: "/remote/run-a",
			command: "echo A",
			resources: "",
			result: "",
			sessionId: "sess-a",
			projectDir: projB,
		})) as { id: string; sessionId?: string; projectDir?: string };
		expect(draftA).toMatchObject({ sessionId: "sess-a", projectDir: projA });

		const startedA = (await ops["ops.reviewDirect"]?.(draftA.id, true, {
			sessionId: "sess-a",
		})) as ComputeJob;
		expect(startedA).toMatchObject({ sessionId: "sess-a", projectDir: projA });
		expect(emitted.find((e) => e.type === "job_updated")).toMatchObject({
			type: "job_updated",
			job: { id: draftA.id, sessionId: "sess-a", projectDir: projA },
		});
		const persisted = JSON.parse(await readFile(join(agentDir, "drone", "compute", "direct.json"), "utf8"));
		expect(persisted[0]).toMatchObject({ id: draftA.id, sessionId: "sess-a", projectDir: projA });
	} finally {
		directJobs.close();
	}
});

it("filters ops.listJobs fail-closed and blocks cross-project getJobLog/getJobPage", async () => {
	const { agentDir, projA, projB, linkA } = await makeWorkspacePair("i562-jobs-");
	const { directJobs, ops } = makeJobsFixture(agentDir, projA, projB);
	try {
		const draftA = (await ops["ops.prepareDirect"]?.("hpc-01", {
			root: "/remote",
			cwd: "/remote/run-a",
			command: "echo A",
			resources: "",
			result: "out.txt",
			sessionId: "sess-a",
		})) as { id: string };
		await ops["ops.reviewDirect"]?.(draftA.id, true, { sessionId: "sess-a" });

		const listA = (await ops["ops.listJobs"]?.({ projectDir: `${linkA}/` })) as ComputeJob[];
		expect(listA.map((j) => j.id).sort()).toEqual([draftA.id, "sched-a"].sort());
		const listWithGlobal = (await ops["ops.listJobs"]?.({
			projectDir: projA,
			includeGlobal: true,
		})) as ComputeJob[];
		expect(listWithGlobal.map((j) => j.id).sort()).toEqual([draftA.id, "sched-a", "sched-global"].sort());
		const bySession = (await ops["ops.listJobs"]?.({ sessionId: "sess-b" })) as ComputeJob[] | undefined;
		expect(bySession?.map((j) => j.id)).toEqual(["sched-b"]);
		expect(await ops["ops.listJobs"]?.({ projectDir: "" })).toEqual([]);
		expect(await ops["ops.listJobs"]?.({ projectDir: "." })).toEqual([]);
		expect(await ops["ops.listJobs"]?.({ projectDir: `${projA}-extra` })).toEqual([]);

		expect(await ops["ops.getJobLog"]?.("sched-a", { projectDir: `${linkA}/` })).toBe("log-of-sched-a");
		expect(await ops["ops.getJobResult"]?.(draftA.id, { projectDir: `${linkA}/` })).toBe("secret-log-line");
		for (const [jobId, dir] of [
			["sched-b", projA],
			["sched-global", projA],
			[draftA.id, projB],
		] as const) {
			await expect(ops["ops.getJobLog"]?.(jobId, { projectDir: dir })).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(ops["ops.getJobPage"]?.(jobId, undefined, { projectDir: dir })).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
		}
		await expect(ops["ops.getJobResult"]?.(draftA.id, { projectDir: projB })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(ops["ops.getJobLog"]?.("sched-a", { projectDir: "." })).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	} finally {
		directJobs.close();
	}
});

it("blocks cross-project reviewDirect hijacking and spoofed/traversal prepareDirect inputs", async () => {
	const { agentDir, projA, projB } = await makeWorkspacePair("i562-direct-guard-");
	const { directJobs, ops } = makeJobsFixture(agentDir, projA, projB);
	try {
		const draftA = (await ops["ops.prepareDirect"]?.("hpc-01", {
			root: "/remote",
			cwd: "/remote/run-a",
			command: "echo A",
			resources: "",
			result: "out.txt",
			sessionId: "sess-a",
		})) as { id: string };
		await expect(ops["ops.reviewDirect"]?.(draftA.id, true, { projectDir: projB })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(ops["ops.reviewDirect"]?.(draftA.id, true, { sessionId: "sess-b" })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(ops["ops.reviewDirect"]?.(draftA.id, false, { projectDir: projB })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		// Original project can still approve its untouched draft.
		const startedA = (await ops["ops.reviewDirect"]?.(draftA.id, true, {
			sessionId: "sess-a",
		})) as ComputeJob;
		expect(startedA).toMatchObject({ id: draftA.id, sessionId: "sess-a", projectDir: projA });

		await expect(
			ops["ops.prepareDirect"]?.("hpc-01", {
				root: "/remote",
				cwd: "/remote/run-x",
				command: "echo X",
				resources: "",
				result: "",
				sessionId: "unknown-session",
				projectDir: projB,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			ops["ops.prepareDirect"]?.("hpc-01", {
				root: "/remote",
				cwd: "/remote/run-x",
				command: "echo X",
				resources: "",
				result: "",
				projectDir: `${projA}/../project-b`,
			}),
		).rejects.toMatchObject({ code: "INVALID_ARGS" });
	} finally {
		directJobs.close();
	}
});

it("maps scheduler workDir and session cwd to projectDir and emits it on job_updated", async () => {
	const { agentDir, projA, projB } = await makeWorkspacePair("i562-adapter-");
	const executor: ComputeExecutor = {
		submit: async () => ({ status: "running", startedAt: Date.now() }),
		status: async () => ({ status: "running" }),
	};
	const service = new ComputeService({ storage: new StorageRegistry(), agentDir, executor });
	const adapter = createComputeServiceAdapter({
		service,
		agentDir,
		authorizeRemoteOperation: async () => undefined,
		resolveSessionCwd: (sid) => (sid === "s-a" ? projA : undefined),
	});
	const updates: SharedComputeJob[] = [];
	adapter.onJobUpdated((job) => updates.push(job));
	try {
		await adapter.saveHost({ alias: "hpc-1", displayName: "HPC", kind: "scheduler" });
		const unscoped = await adapter.submitJob({
			hostId: "hpc-1",
			workflow: { name: "rnaseq", version: "1.0" },
			remoteWorkDir: "/scratch/run",
		});
		expect(unscoped.projectDir).toBeUndefined();
		const withWorkDir = await service.submit({
			hostAlias: "hpc-1",
			workflow: { name: "chipseq", version: "1.0" },
			workDir: projB,
		});
		expect((await adapter.getJob(withWorkDir.jobId))?.projectDir).toBe(projB);
		expect(await adapter.listJobs({ projectDir: projB })).toMatchObject([{ id: withWorkDir.jobId }]);
		expect(await adapter.listJobs({ projectDir: projA })).toEqual([]);
		expect(mapSharedComputeJob({ ...unscoped, projectDir: projA }).projectDir).toBe(projA);
		expect(updates.length).toBeGreaterThanOrEqual(1);
	} finally {
		await adapter.dispose?.();
		await service.dispose();
	}
});

it("resolves and persists projectDir in answerDirectJob from session cwd", async () => {
	const { agentDir, projA } = await makeWorkspacePair("i562-direct-req-");
	const jobs = new DirectJobs(
		agentDir,
		vi.fn(),
		vi.fn(async () => ({ state: "running" as const })),
	);
	const gate = new PermissionGate(() => undefined);
	gate.bindSession("sess-local-a");
	try {
		const res = await new Promise((resolve) =>
			answerDirectJob(
				gate,
				{
					host: "local",
					root: projA,
					cwd: projA,
					command: "true",
					result: "",
					resources: "",
					action: "submit",
					reply: resolve,
				},
				{ getHost: async () => null },
				jobs,
				(sid) => (sid === "sess-local-a" ? projA : undefined),
			),
		);
		if (process.platform === "win32") {
			// direct-request.ts intentionally disables host="local" on win32.
			expect(res).toEqual({ ok: false });
		} else {
			expect(res).toMatchObject({ ok: true, value: { sessionId: "sess-local-a", projectDir: projA } });
		}
	} finally {
		jobs.close();
	}
});
