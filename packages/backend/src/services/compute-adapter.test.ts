import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { StorageRegistry } from "../storage/registry";
import type { ComputeExecutor } from "./compute";
import { ComputeService } from "./compute";
import { createComputeServiceAdapter } from "./compute-adapter";

describe("default compute adapter", () => {
	it("migrates legacy desktop-hosts.json metadata into hosts.json on init", async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-compute-migrate-"));
		const computeDir = join(root, "drone", "compute");
		await mkdir(computeDir, { recursive: true });
		await writeFile(
			join(computeDir, "hosts.json"),
			JSON.stringify([{ alias: "hpc-1", host: "hpc.example" }]),
		);
		await writeFile(
			join(computeDir, "desktop-hosts.json"),
			JSON.stringify([
				{
					id: "hpc-1",
					alias: "hpc-1",
					displayName: "Legacy HPC",
					kind: "ssh",
					endpoint: "hpc.example",
					authState: "not_configured",
					managed: true,
					health: { status: "unknown" },
					capabilities: [],
					createdAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:00.000Z",
				},
			]),
		);
		const service = new ComputeService({ storage: new StorageRegistry(), agentDir: root });
		const adapter = createComputeServiceAdapter({ service, agentDir: root });
		expect(await adapter.getHost("hpc-1")).toMatchObject({
			displayName: "Legacy HPC",
			endpoint: "hpc.example",
		});
		await adapter.dispose?.();
		await service.dispose();
	});

	it("projects read-only SSH config metadata without touching key contents", async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-compute-ssh-config-"));
		const service = new ComputeService({ storage: new StorageRegistry(), agentDir: root });
		const adapter = createComputeServiceAdapter({
			service,
			agentDir: root,
			listSshConfig: async () => [
				{
					alias: "hpc-a",
					hostname: "hpc.example",
					user: "alice",
					identityFiles: ["~/.ssh/id_ed25519"],
					source: "ssh-config",
				},
			],
		});
		expect(await adapter.listSshConfig?.()).toEqual([
			{
				alias: "hpc-a",
				hostname: "hpc.example",
				user: "alice",
				identityFiles: ["~/.ssh/id_ed25519"],
				source: "ssh-config",
			},
		]);
		await adapter.dispose?.();
		await service.dispose();
	});

	it("rebuilds the backend projection from the persisted B1 host without writing desktop-hosts.json", async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-compute-adapter-"));
		const first = new ComputeService({ storage: new StorageRegistry(), agentDir: root });
		const firstAdapter = createComputeServiceAdapter({ service: first, agentDir: root });
		const saved = await firstAdapter.saveHost({
			alias: "cluster-a",
			displayName: "Cluster A",
			kind: "ssh",
			endpoint: "cluster.example",
			user: "runner",
			workspaceRoot: "/work",
		});
		expect(existsSync(join(root, "drone", "compute", "desktop-hosts.json"))).toBe(false);
		await firstAdapter.dispose?.();
		await first.dispose();

		const reopened = new ComputeService({ storage: new StorageRegistry(), agentDir: root });
		const reopenedAdapter = createComputeServiceAdapter({ service: reopened, agentDir: root });
		expect(await reopenedAdapter.getHost(saved.id)).toMatchObject({
			id: saved.id,
			alias: "cluster-a",
			displayName: "Cluster A",
			endpoint: "cluster.example",
			user: "runner",
			workspaceRoot: "/work",
		});
		await reopenedAdapter.dispose?.();
		await reopened.dispose();
	});

	it("projects B1 job state, budget and logs into the desktop contract", async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-compute-adapter-"));
		const executor: ComputeExecutor = {
			submit: async () => ({
				status: "running",
				startedAt: Date.now(),
				progress: {
					stage: "HISAT2_ALIGN",
					completedTasks: 2,
					totalTasks: 3,
					failedTasks: 0,
					processes: [{ name: "HISAT2_ALIGN", completed: 2, total: 3 }],
					multiqcPath: "/remote/results/multiqc_report.html",
				},
			}),
			status: async () => ({ status: "running" }),
			logs: async () => ({ events: [{ type: "stdout", text: "hello\\n" }], cursor: "1" }),
			cancel: async () => ({ status: "cancelled" }),
		};
		const service = new ComputeService({
			storage: new StorageRegistry(),
			agentDir: root,
			executor,
			pollIntervalMs: 60_000,
		});
		const adapter = createComputeServiceAdapter({
			service,
			agentDir: root,
			authorizeRemoteOperation: async () => {},
		});
		await adapter.saveHost({ alias: "local", displayName: "Local", kind: "local" });
		await service.submit({
			jobId: "job-1",
			hostAlias: "local",
			workflow: { version: 1, modules: [], steps: [] },
			resources: { cpus: 2, wallTimeSeconds: 120 },
		});

		expect(await adapter.listJobs()).toEqual([
			expect.objectContaining({
				id: "job-1",
				hostId: "local",
				state: "running",
				budget: { coreHours: 2 / 30, wallMinutes: 2, diskBytes: 0 },
				progress: expect.objectContaining({ stage: "HISAT2_ALIGN", completedTasks: 2, totalTasks: 3 }),
			}),
		]);
		expect(await adapter.getLogs("job-1")).toMatchObject({
			jobId: "job-1",
			text: "hello\\n",
			cursor: "1",
		});
		await adapter.cancelJob("job-1");
		expect((await adapter.getJob("job-1"))?.state).toBe("cancelled");
		await adapter.dispose?.();
		await service.dispose();
	});

	it("does not execute a runner operation when approval is denied", async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-compute-adapter-"));
		let cancellations = 0;
		const executor: ComputeExecutor = {
			submit: async () => ({ status: "queued" }),
			status: async () => ({ status: "queued" }),
			cancel: async () => {
				cancellations += 1;
				return { status: "cancelled" };
			},
		};
		const service = new ComputeService({
			storage: new StorageRegistry(),
			agentDir: root,
			executor,
			pollIntervalMs: 60_000,
		});
		const adapter = createComputeServiceAdapter({
			service,
			agentDir: root,
			authorizeRemoteOperation: async () => {
				throw new Error("denied");
			},
		});
		await adapter.saveHost({ alias: "local", displayName: "Local", kind: "local" });
		await service.submit({
			jobId: "job-2",
			hostAlias: "local",
			workflow: { version: 1, modules: [], steps: [] },
		});
		await expect(adapter.cancelJob("job-2")).rejects.toThrow("denied");
		expect(cancellations).toBe(0);
		await adapter.dispose?.();
		await service.dispose();
	});

	// T727 rows 10/12: probing a registered host and the user's own terminal are not asked; with an approval
	// bridge that denies everything they still work, while cancelling a job (row 11, kept) is refused.
	it("does not ask for probes or terminals, and still asks before cancelling", async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-compute-no-ask-"));
		const written: string[] = [];
		const executor: ComputeExecutor = {
			submit: async () => ({ status: "queued" }),
			status: async () => ({ status: "queued" }),
			cancel: async () => ({ status: "cancelled" }),
			probeHost: async (host) => ({
				alias: host.alias,
				runnerVersion: "1",
				protocolVersion: 1,
				scheduler: "direct",
				probedAt: 1,
			}),
			openTerminal: async (host) => ({
				id: "term-1",
				hostAlias: host.alias,
				cwd: "/",
				mode: "shell",
				write: async (text) => {
					written.push(text);
				},
				close: async () => undefined,
				onOutput: () => () => undefined,
			}),
		};
		const service = new ComputeService({
			storage: new StorageRegistry(),
			agentDir: root,
			executor,
			pollIntervalMs: 60_000,
		});
		const authorizeRemoteOperation = vi.fn(async () => {
			throw new Error("denied");
		});
		const adapter = createComputeServiceAdapter({ service, agentDir: root, authorizeRemoteOperation });
		const host = await adapter.saveHost({ alias: "cluster-a", displayName: "Cluster A", kind: "ssh" });
		await adapter.probeHost(host.id);
		const terminal = await adapter.openTerminal({ hostId: host.id, mode: "shell" });
		await adapter.writeTerminal(terminal.id, "pwd");
		await adapter.closeTerminal(terminal.id);
		expect(written).toEqual(["pwd"]);
		expect(authorizeRemoteOperation).not.toHaveBeenCalled();
		await service.submit({
			jobId: "job-3",
			hostAlias: "cluster-a",
			workflow: { version: 1, modules: [], steps: [] },
		});
		await expect(adapter.cancelJob("job-3")).rejects.toThrow("denied");
		expect(authorizeRemoteOperation).toHaveBeenCalledExactlyOnceWith({ kind: "cancel_job", jobId: "job-3" });
		await adapter.dispose?.();
		await service.dispose();
	});

	it("resubmits the persisted WorkflowSpec through the existing approval path", async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-compute-rerun-"));
		const submittedSpecs: unknown[] = [];
		const executor: ComputeExecutor = {
			submit: async (spec) => {
				submittedSpecs.push(spec);
				return { status: "succeeded" };
			},
			status: async () => ({ status: "succeeded" }),
		};
		const service = new ComputeService({
			storage: new StorageRegistry(),
			agentDir: root,
			executor,
			pollIntervalMs: 60_000,
		});
		const authorizeRemoteOperation = vi.fn(async () => {});
		const adapter = createComputeServiceAdapter({ service, agentDir: root, authorizeRemoteOperation });
		await adapter.saveHost({ alias: "local", displayName: "Local", kind: "local" });
		await service.submit({
			jobId: "original-job",
			hostAlias: "local",
			workflow: { version: 1, modules: [], steps: [] },
			resources: { cpus: 2 },
		});
		const rerun = await adapter.resubmitJob?.("original-job");
		expect(rerun?.id).not.toBe("original-job");
		expect(submittedSpecs).toHaveLength(2);
		expect(submittedSpecs[1]).toMatchObject({
			hostAlias: "local",
			workflow: { version: 1, modules: [], steps: [] },
			resources: { cpus: 2 },
		});
		expect(authorizeRemoteOperation).toHaveBeenCalledWith({ kind: "submit_job", hostId: "local" });
		await adapter.dispose?.();
		await service.dispose();
	});
});
