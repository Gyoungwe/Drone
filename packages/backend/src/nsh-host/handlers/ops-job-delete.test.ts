import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DirectJobs } from "../../compute/direct-job";
import type { ComputeHostAdapter } from "../../services/compute-adapter";
import { createOpsHandlers } from "./ops";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function seedDirectJobs(agentDir: string, entries: Array<{ id: string; state: string }>) {
	const dir = join(agentDir, "drone", "compute");
	await mkdir(dir, { recursive: true });
	const rows = entries.map((e) => ({
		id: e.id,
		host: { alias: "hpc-01", host: "hpc-01" },
		root: "/work",
		cwd: "/work",
		command: "echo hi",
		resources: "",
		result: "",
		started: Date.now() - 5000,
		finished: e.state === "running" ? undefined : Date.now() - 1000,
		state: e.state,
	}));
	await writeFile(join(dir, "direct.json"), JSON.stringify(rows, null, 2), "utf8");
}

function makeAdapterFixture(initial: Array<{ id: string; hostId: string; state: string }>) {
	const rows = new Map(initial.map((j) => [j.id, j]));
	const adapter = {
		listJobs: vi.fn(async () =>
			[...rows.values()].map((j) => ({ id: j.id, hostId: j.hostId, label: j.id, state: j.state })),
		),
		getJob: vi.fn(async (id: string) => {
			const j = rows.get(id);
			return j ? { id: j.id, hostId: j.hostId, label: j.id, state: j.state } : null;
		}),
		deleteJob: vi.fn(async (id: string) => rows.delete(id)),
	} as unknown as ComputeHostAdapter;
	return { adapter, rows };
}

async function setupOps(
	directEntries: Array<{ id: string; state: string }>,
	adapterEntries: Array<{ id: string; hostId: string; state: string }>,
) {
	const agentDir = await mkdtemp(join(tmpdir(), "ops-del-"));
	tempDirs.push(agentDir);
	await seedDirectJobs(agentDir, directEntries);
	const directJobs = new DirectJobs(agentDir, () => undefined);
	const { adapter } = makeAdapterFixture(adapterEntries);
	const handlers = createOpsHandlers({
		agentDir,
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		backend: { computeAdapter: adapter, directJobs },
		emitEvent: vi.fn(),
	});
	return { agentDir, directJobs, handlers };
}

describe("ops.deleteJob", () => {
	it("deletes finished direct and adapter jobs and persists direct.json", async () => {
		const { agentDir, directJobs, handlers } = await setupOps(
			[
				{ id: "direct-done-1", state: "succeeded" },
				{ id: "direct-run-1", state: "running" },
			],
			[
				{ id: "sched-done-1", hostId: "hpc-01", state: "succeeded" },
				{ id: "sched-queued-1", hostId: "hpc-01", state: "queued" },
			],
		);
		try {
			expect(await handlers["ops.deleteJob"]?.({ id: "direct-done-1" })).toEqual({
				deleted: true,
				id: "direct-done-1",
			});
			expect(await handlers["ops.deleteJob"]?.({ id: "sched-done-1" })).toEqual({
				deleted: true,
				id: "sched-done-1",
			});
			expect(await handlers["ops.deleteJob"]?.({ id: "sched-missing" })).toEqual({
				deleted: false,
				id: "sched-missing",
			});
			const listed = (await handlers["ops.listJobs"]?.()) as Array<{ id: string }>;
			expect(listed.map((j) => j.id)).toEqual(["direct-run-1", "sched-queued-1"]);
			const persisted = JSON.parse(await readFile(join(agentDir, "drone", "compute", "direct.json"), "utf8"));
			expect(persisted.map((r: { id: string }) => r.id)).toEqual(["direct-run-1"]);
		} finally {
			directJobs.close();
		}
	});

	it("rejects deleting running or queued jobs with INVALID_STATE", async () => {
		const { directJobs, handlers } = await setupOps(
			[{ id: "direct-run-2", state: "running" }],
			[
				{ id: "sched-run-2", hostId: "hpc-01", state: "running" },
				{ id: "sched-q-2", hostId: "hpc-01", state: "queued" },
			],
		);
		try {
			await expect(handlers["ops.deleteJob"]?.({ id: "direct-run-2" })).rejects.toMatchObject({
				code: "INVALID_STATE",
			});
			await expect(handlers["ops.deleteJob"]?.({ id: "sched-run-2" })).rejects.toMatchObject({
				code: "INVALID_STATE",
			});
			await expect(handlers["ops.deleteJob"]?.({ id: "sched-q-2" })).rejects.toMatchObject({
				code: "INVALID_STATE",
			});
			await expect(handlers["ops.deleteJob"]?.({ id: "../etc/passwd" })).rejects.toMatchObject({
				code: "INVALID_ARGS",
			});
			await expect(handlers["ops.deleteJob"]?.({ id: "a/b" })).rejects.toMatchObject({
				code: "INVALID_ARGS",
			});
		} finally {
			directJobs.close();
		}
	});
});

describe("ops.clearFinishedJobs", () => {
	it("clears all finished jobs across direct and adapter while keeping active jobs", async () => {
		const { directJobs, handlers } = await setupOps(
			[
				{ id: "direct-ok", state: "succeeded" },
				{ id: "direct-fail", state: "failed" },
				{ id: "direct-active", state: "running" },
			],
			[
				{ id: "sched-cancel", hostId: "hpc-01", state: "cancelled" },
				{ id: "sched-fail", hostId: "hpc-01", state: "failed" },
				{ id: "sched-queued", hostId: "hpc-01", state: "queued" },
			],
		);
		try {
			const res = (await handlers["ops.clearFinishedJobs"]?.()) as {
				deletedCount: number;
				deletedIds: string[];
			};
			expect(res.deletedCount).toBe(4);
			expect(res.deletedIds).toEqual(
				expect.arrayContaining(["direct-ok", "direct-fail", "sched-cancel", "sched-fail"]),
			);
			const remaining = (await handlers["ops.listJobs"]?.()) as Array<{ id: string }>;
			expect(remaining.map((j) => j.id)).toEqual(["direct-active", "sched-queued"]);
		} finally {
			directJobs.close();
		}
	});
});
