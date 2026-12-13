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

function hostFixture(agentDir: string) {
	type HostRow = {
		id: string;
		alias: string;
		displayName: string;
		kind: "local" | "ssh" | "scheduler";
		health: { status: string };
	};
	const hosts = new Map<string, HostRow>([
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
	let adapterJobs: Array<{ id: string; hostId: string; state: string }> = [];
	const computeAdapter = {
		listHosts: vi.fn(async () => [...hosts.values()]),
		getHost: vi.fn(async (id: string) => hosts.get(id) ?? null),
		saveHost: vi.fn(async (input: { alias: string; displayName: string; kind: "ssh" | "scheduler" }) => {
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
	const handlers = createOpsHandlers({
		agentDir,
		defaultCwd: agentDir,
		workspaceRoots: new Set([agentDir]),
		backend: { computeAdapter },
		emitEvent: vi.fn(),
	});
	return {
		handlers,
		hosts,
		setJobs: (next: typeof adapterJobs) => {
			adapterJobs = next;
		},
	};
}

describe("ops.updateHost and ops.deleteHost", () => {
	it("rejects local mutations, invalid host arguments, and busy/conflicting renames", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "ops-host-val-"));
		const { handlers, hosts, setJobs } = hostFixture(agentDir);
		const updateHost = handlers["ops.updateHost"];
		const addHost = handlers["ops.addHost"];
		if (!updateHost || !addHost) throw new Error("Missing host handlers");
		try {
			const invalidCalls = [
				addHost({ label: "Fake Local", address: "local", scheduler: "ssh" }),
				updateHost("local", { label: "Renamed Local" }),
				updateHost("local", { address: "evil-box" }),
				updateHost("hpc-01", { address: "local" }),
				updateHost("../bad", { label: "x" }),
				updateHost("-oProxyCommand=x", { label: "x" }),
				updateHost("hpc-01", { label: "  " }),
				updateHost("hpc-01", { address: "bad host;id" }),
				updateHost("hpc-01", { address: "-flag" }),
				updateHost("hpc-01", { scheduler: "pbs" }),
			];
			for (const call of invalidCalls) await expect(call).rejects.toMatchObject({ code: "INVALID_ARGS" });
			await expect(updateHost("missing", { label: "x" })).rejects.toMatchObject({ code: "NOT_FOUND" });
			await expect(updateHost("hpc-01", { address: "lab-ssh" })).rejects.toMatchObject({ code: "CONFLICT" });
			setJobs([{ id: "job-busy", hostId: "hpc-01", state: "running" }]);
			await expect(updateHost("hpc-01", { address: "hpc-02" })).rejects.toMatchObject({ code: "CONFLICT" });
			expect(hosts.has("hpc-01")).toBe(true);
			expect(hosts.get("local")?.kind).toBe("local");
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
	it("deletes idle host and blocks local, missing, invalid, or busy hosts", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "ops-host-del-"));
		const { handlers, hosts, setJobs } = hostFixture(agentDir);
		const deleteHost = handlers["ops.deleteHost"];
		if (!deleteHost) throw new Error("Missing ops.deleteHost");
		try {
			await expect(deleteHost("local")).rejects.toMatchObject({ code: "INVALID_ARGS" });
			await expect(deleteHost("bad/host")).rejects.toMatchObject({ code: "INVALID_ARGS" });
			await expect(deleteHost("missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
			setJobs([{ id: "job-1", hostId: "hpc-01", state: "running" }]);
			await expect(deleteHost("hpc-01")).rejects.toMatchObject({ code: "CONFLICT" });
			expect(hosts.has("hpc-01")).toBe(true);
			setJobs([{ id: "job-1", hostId: "hpc-01", state: "succeeded" }]);
			await expect(deleteHost("hpc-01")).resolves.toEqual({ deleted: true });
			expect(hosts.has("hpc-01")).toBe(false);
		} finally {
			await rm(agentDir, { recursive: true, force: true });
		}
	});
});
