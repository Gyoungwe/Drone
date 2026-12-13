import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ComputeHostAdapter } from "../../services/compute-adapter";
import { createOpsHandlers } from "./ops";

describe("ops.getJobPage validation and redaction", () => {
	it("rejects empty, non-string, or control-character job IDs and cursors", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "ops-page-"));
		const getLogs = vi.fn(async () => ({
			jobId: "sched-1",
			text: "ok token=sched-secret-fixture https://u:p@host.invalid/x?sig=abc",
			cursor: "2",
			truncated: false,
			at: new Date().toISOString(),
		}));
		const handlers = createOpsHandlers({
			agentDir,
			defaultCwd: agentDir,
			workspaceRoots: new Set([agentDir]),
			backend: {
				computeAdapter: { getLogs } as unknown as ComputeHostAdapter,
			},
			emitEvent: vi.fn(),
		});
		const getJobPage = handlers["ops.getJobPage"];
		if (!getJobPage) throw new Error("Missing ops.getJobPage");
		try {
			await expect(getJobPage(undefined)).rejects.toThrow(/Invalid job id/u);
			await expect(getJobPage("")).rejects.toThrow(/Invalid job id/u);
			await expect(getJobPage("bad\nid")).rejects.toThrow(/Invalid job id/u);
			await expect(getJobPage("sched-1", 123)).rejects.toThrow(/Invalid cursor/u);
			await expect(getJobPage("sched-1", "bad\rcursor")).rejects.toThrow(/Invalid cursor/u);
			await expect(getJobPage("sched-1", "a".repeat(300))).rejects.toThrow(/Invalid cursor/u);

			const page = (await getJobPage("sched-1", "1")) as { text: string; cursor?: string };
			expect(getLogs).toHaveBeenCalledWith("sched-1", "1");
			expect(page.cursor).toBe("2");
			expect(page.text).not.toContain("sched-secret-fixture");
			expect(page.text).not.toContain("u:p@");
			expect(page.text).not.toContain("sig=abc");
		} finally {
			await rm(agentDir, { recursive: true, force: true });
		}
	});
});

type HostRow = {
	id: string;
	alias: string;
	displayName: string;
	kind: "local" | "ssh" | "scheduler";
	health: { status: string };
};

const initialHosts = (): Map<string, HostRow> =>
	new Map([
		[
			"local",
			{ id: "local", alias: "local", displayName: "Local", kind: "local", health: { status: "healthy" } },
		],
		[
			"hpc-01",
			{
				id: "hpc-01",
				alias: "hpc-01",
				displayName: "BioHPC",
				kind: "scheduler",
				health: { status: "healthy" },
			},
		],
		[
			"lab-ssh",
			{ id: "lab-ssh", alias: "lab-ssh", displayName: "Lab Box", kind: "ssh", health: { status: "online" } },
		],
	]);

function hostFixture(agentDir: string) {
	const hosts = initialHosts();
	let adapterJobs: Array<{ id: string; hostId: string; state: string }> = [];
	let directJobsList: Array<{ id: string; hostId: string; state: string }> = [];
	let saveDelayMs = 0;
	const computeAdapter = {
		listHosts: vi.fn(async () => [...hosts.values()]),
		getHost: vi.fn(async (id: string) => hosts.get(id) ?? null),
		saveHost: vi.fn(async (input: { alias: string; displayName: string; kind: "ssh" | "scheduler" }) => {
			if (saveDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, saveDelayMs));
			const saved: HostRow = {
				id: input.alias,
				alias: input.alias,
				displayName: input.displayName,
				kind: input.kind,
				health: { status: "healthy" },
			};
			hosts.set(saved.id, saved);
			return saved;
		}),
		removeHost: vi.fn(async (id: string) => {
			if (!hosts.delete(id)) throw new Error(`Compute host not found: ${id}`);
		}),
		listJobs: vi.fn(async (filter?: { hostId?: string }) =>
			adapterJobs.filter((j) => !filter?.hostId || j.hostId === filter.hostId),
		),
	} as unknown as ComputeHostAdapter;
	const directJobs = {
		list: vi.fn(async () => directJobsList),
		close: vi.fn(),
	} as unknown as NonNullable<Parameters<typeof createOpsHandlers>[0]["backend"]["directJobs"]>;
	const handlers = createOpsHandlers({
		agentDir,
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		backend: { computeAdapter, directJobs },
		emitEvent: vi.fn(),
	});
	return {
		handlers,
		hosts,
		setJobs: (next: typeof adapterJobs) => {
			adapterJobs = next;
		},
		setDirectJobs: (next: typeof directJobsList) => {
			directJobsList = next;
		},
		setSaveDelay: (ms: number) => {
			saveDelayMs = ms;
		},
	};
}

describe("ops.updateHost and ops.deleteHost", () => {
	it("rejects local variants and invalid/control host arguments", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "ops-host-val-"));
		const { handlers, hosts } = hostFixture(agentDir);
		const updateHost = handlers["ops.updateHost"];
		const addHost = handlers["ops.addHost"];
		if (!updateHost || !addHost) throw new Error("Missing host handlers");
		try {
			const invalidCalls = [
				addHost({ label: "Fake Local", address: "local", scheduler: "ssh" }),
				addHost({ label: "Upper Local", address: "LOCAL", scheduler: "ssh" }),
				addHost({ label: "Mixed Local", address: "Local", scheduler: "ssh" }),
				addHost({ label: "Padded Local", address: "local ", scheduler: "ssh" }),
				addHost({ label: "ANSI\x1b[31m", address: "hpc-09", scheduler: "ssh" }),
				addHost({ label: "Newline", address: "hpc-09\n", scheduler: "ssh" }),
				addHost({ label: "Space", address: " hpc-09", scheduler: "ssh" }),
				addHost({ label: "BadSched", address: "hpc-09", scheduler: "pbs" }),
				updateHost("local", { label: "Renamed Local" }),
				updateHost("LOCAL", { label: "Renamed Local" }),
				updateHost("local ", { label: "Renamed Local" }),
				updateHost("local", { address: "evil-box" }),
				updateHost("hpc-01", { address: "local" }),
				updateHost("hpc-01", { address: "LOCAL" }),
				updateHost("hpc-01", { address: "Local " }),
				updateHost("../bad", { label: "x" }),
				updateHost("-oProxyCommand=x", { label: "x" }),
				updateHost("hpc-01 ", { label: "x" }),
				updateHost("hpc-01", { label: "  " }),
				updateHost("hpc-01", { label: "ANSI\x1b[0m" }),
				updateHost("hpc-01", { address: "bad host;id" }),
				updateHost("hpc-01", { address: "-flag" }),
				updateHost("hpc-01", { scheduler: "pbs" }),
			];
			for (const call of invalidCalls) await expect(call).rejects.toMatchObject({ code: "INVALID_ARGS" });
			await expect(updateHost("missing", { label: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
			expect(hosts.get("local")?.kind).toBe("local");
		} finally {
			await rm(agentDir, { recursive: true, force: true });
		}
	});

	it("rejects duplicate hosts and busy direct/scheduler renames", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "ops-host-busy-"));
		const { handlers, hosts, setJobs, setDirectJobs } = hostFixture(agentDir);
		const updateHost = handlers["ops.updateHost"];
		const addHost = handlers["ops.addHost"];
		if (!updateHost || !addHost) throw new Error("Missing host handlers");
		try {
			await expect(addHost({ label: "Dup", address: "hpc-01", scheduler: "ssh" })).rejects.toMatchObject({
				code: "CONFLICT",
			});
			await expect(addHost({ label: "DupCase", address: "HPC-01", scheduler: "ssh" })).rejects.toMatchObject({
				code: "CONFLICT",
			});
			await expect(updateHost("hpc-01", { address: "lab-ssh" })).rejects.toMatchObject({ code: "CONFLICT" });
			await expect(updateHost("hpc-01", { address: "LAB-SSH" })).rejects.toMatchObject({ code: "CONFLICT" });
			setJobs([{ id: "job-busy", hostId: "hpc-01", state: "running" }]);
			await expect(updateHost("hpc-01", { address: "hpc-02" })).rejects.toMatchObject({ code: "CONFLICT" });
			setJobs([{ id: "job-queued", hostId: "hpc-01", state: "queued" }]);
			await expect(updateHost("hpc-01", { address: "hpc-02" })).rejects.toMatchObject({ code: "CONFLICT" });
			setJobs([]);
			setDirectJobs([{ id: "direct-1", hostId: "hpc-01", state: "running" }]);
			await expect(updateHost("hpc-01", { address: "hpc-02" })).rejects.toMatchObject({ code: "CONFLICT" });
			setDirectJobs([{ id: "direct-2", hostId: "hpc-01", state: "queued" }]);
			await expect(updateHost("hpc-01", { address: "hpc-02" })).rejects.toMatchObject({ code: "CONFLICT" });
			expect(hosts.has("hpc-01")).toBe(true);
		} finally {
			await rm(agentDir, { recursive: true, force: true });
		}
	});
});

describe("ops host mutations and concurrency", () => {
	it("serializes concurrent host renames and deletes without losing hosts", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "ops-host-race-"));
		const { handlers, hosts, setSaveDelay } = hostFixture(agentDir);
		const updateHost = handlers["ops.updateHost"];
		const deleteHost = handlers["ops.deleteHost"];
		if (!updateHost || !deleteHost) throw new Error("Missing host handlers");
		setSaveDelay(15);
		try {
			const [r1, r2] = await Promise.allSettled([
				updateHost("hpc-01", { address: "hpc-shared" }),
				updateHost("lab-ssh", { address: "hpc-shared" }),
			]);
			expect([r1.status, r2.status].sort()).toEqual(["fulfilled", "rejected"]);
			const rejected = r1.status === "rejected" ? r1.reason : (r2 as PromiseRejectedResult).reason;
			expect(rejected).toMatchObject({ code: "CONFLICT" });
			expect(hosts.has("hpc-shared")).toBe(true);
			expect(hosts.size).toBe(3);

			const [u1, d1] = await Promise.allSettled([
				updateHost("hpc-shared", { address: "hpc-final" }),
				deleteHost("hpc-shared"),
			]);
			expect([u1.status, d1.status].sort()).toEqual(["fulfilled", "rejected"]);
			const delRejected = u1.status === "rejected" ? u1.reason : (d1 as PromiseRejectedResult).reason;
			expect(delRejected).toMatchObject({ code: "NOT_FOUND" });
		} finally {
			await rm(agentDir, { recursive: true, force: true });
		}
	});

	it("updates host label, scheduler, and idle address rename", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "ops-host-upd-"));
		const { handlers, hosts } = hostFixture(agentDir);
		const updateHost = handlers["ops.updateHost"];
		if (!updateHost) throw new Error("Missing ops.updateHost");
		try {
			const updated = await updateHost("hpc-01", { label: "BioHPC GPU", scheduler: "ssh" });
			expect(updated).toMatchObject({
				id: "hpc-01",
				label: "BioHPC GPU",
				address: "hpc-01",
				scheduler: "ssh",
			});
			const renamed = await updateHost("hpc-01", {
				address: "hpc-02",
				label: "BioHPC v2",
				scheduler: "slurm",
			});
			expect(renamed).toMatchObject({
				id: "hpc-02",
				label: "BioHPC v2",
				address: "hpc-02",
				scheduler: "slurm",
			});
			expect(hosts.has("hpc-01")).toBe(false);
			expect(hosts.has("hpc-02")).toBe(true);
		} finally {
			await rm(agentDir, { recursive: true, force: true });
		}
	});
});

describe("ops.deleteHost", () => {
	it("deletes idle host and blocks local variants, missing, invalid, or busy direct/scheduler hosts", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "ops-host-del-"));
		const { handlers, hosts, setJobs, setDirectJobs } = hostFixture(agentDir);
		const deleteHost = handlers["ops.deleteHost"];
		if (!deleteHost) throw new Error("Missing ops.deleteHost");
		try {
			for (const bad of ["local", "LOCAL", "Local", "local ", "bad/host"])
				await expect(deleteHost(bad)).rejects.toMatchObject({ code: "INVALID_ARGS" });
			await expect(deleteHost("missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
			setJobs([{ id: "job-1", hostId: "hpc-01", state: "running" }]);
			await expect(deleteHost("hpc-01")).rejects.toMatchObject({ code: "CONFLICT" });
			setJobs([]);
			setDirectJobs([{ id: "direct-1", hostId: "hpc-01", state: "running" }]);
			await expect(deleteHost("hpc-01")).rejects.toMatchObject({ code: "CONFLICT" });
			setDirectJobs([{ id: "direct-2", hostId: "hpc-01", state: "queued" }]);
			await expect(deleteHost("hpc-01")).rejects.toMatchObject({ code: "CONFLICT" });
			expect(hosts.has("hpc-01")).toBe(true);
			setDirectJobs([]);
			setJobs([{ id: "job-1", hostId: "hpc-01", state: "succeeded" }]);
			await expect(deleteHost("hpc-01")).resolves.toEqual({ deleted: true });
			expect(hosts.has("hpc-01")).toBe(false);
		} finally {
			await rm(agentDir, { recursive: true, force: true });
		}
	});
});
