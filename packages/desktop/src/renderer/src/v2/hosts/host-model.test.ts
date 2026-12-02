import type { ComputeHost, ComputeJob, HostEnvironment } from "@drone/shared";
import { describe, expect, it } from "vitest";
import {
	EMPTY_HOST_FORM,
	endpointLine,
	gaugeTone,
	hostInputFromForm,
	hostTone,
	jobElapsed,
	jobPercent,
	jobsForHost,
	localGauges,
	resourceLine,
} from "./host-model";

const host = (over: Partial<ComputeHost> = {}): ComputeHost => ({
	id: "gpu",
	alias: "gpu",
	displayName: "lab-gpu",
	kind: "ssh",
	authState: "ready",
	managed: true,
	health: { status: "healthy", latencyMs: 14 },
	capabilities: [],
	createdAt: "2026-12-01T00:00:00Z",
	updatedAt: "2026-12-01T00:00:00Z",
	...over,
});

const job = (id: string, over: Partial<ComputeJob> = {}): ComputeJob => ({
	id,
	hostId: "gpu",
	state: "succeeded",
	budget: { coreHours: 1, wallMinutes: 60, diskBytes: 0 },
	artifacts: [],
	updatedAt: "2026-12-01T00:00:00Z",
	...over,
});

describe("host model", () => {
	it("maps connectivity to a tone", () => {
		expect(hostTone("healthy")).toBe("ok");
		expect(hostTone("degraded")).toBe("warn");
		expect(hostTone("blocked")).toBe("err");
		expect(hostTone("checking")).toBe("working");
		expect(hostTone("unknown")).toBe("idle");
	});

	it("builds local gauges from the host environment and clamps overflowing CPU load", () => {
		const env: HostEnvironment = {
			os: "macOS",
			kernel: "Darwin",
			arch: "arm64",
			hostname: "mbp",
			cpu: { model: "M1 Pro", cores: 10, loadPercent: 512 },
			memory: { totalBytes: 100, freeBytes: 25 },
			disk: null,
			tools: [],
			pythonPackages: null,
			npmPackages: null,
			probedAt: "2026-12-01T00:00:00Z",
		};
		const [cpu, mem, disk] = localGauges(env, "10 核");
		expect(cpu?.detail).toBe("10 核 · M1 Pro");
		expect(cpu?.pct).toBe(100);
		expect(mem?.pct).toBe(75);
		expect(disk?.pct).toBeNull();
		expect(gaugeTone(90)).toBe("warn");
		expect(gaugeTone(20)).toBe("ok");
		expect(gaugeTone(50)).toBe("ink");
	});
});

describe("host model · jobs", () => {
	it("lists a host's jobs with running and queued first, and never fakes progress", () => {
		const list = jobsForHost(
			[
				job("old", { updatedAt: "2026-12-01T02:00:00Z" }),
				job("run", { state: "running", progress: { completedTasks: 1, totalTasks: 4, processes: [] } }),
				job("other", { hostId: "x" }),
			],
			"gpu",
		);
		expect(list.map((j) => j.id)).toEqual(["run", "old"]);
		expect(jobPercent(list[0] as ComputeJob)).toBe(25);
		expect(jobPercent(list[1] as ComputeJob)).toBeUndefined();
	});

	it("formats elapsed time from start to finish or now", () => {
		const started = job("a", { startedAt: "2026-12-01T00:00:00Z" });
		expect(jobElapsed(started, Date.parse("2026-12-01T00:18:42Z"))).toBe("18m 42s");
		expect(jobElapsed({ ...started, finishedAt: "2026-12-01T01:12:00Z" }, 0)).toBe("1h 12m");
		expect(jobElapsed(job("b"), 0)).toBeUndefined();
	});

	it("shows endpoint and probed resources without credentials", () => {
		const h = host({
			endpoint: "gpu01.lab",
			user: "me",
			port: 2222,
			resources: { cpuCores: 96, gpuCount: 8 },
		});
		expect(endpointLine(h)).toBe("me@gpu01.lab:2222");
		expect(resourceLine(h)).toBe("96 CPU · 8 GPU");
	});

	it("turns the add form into a saveHost input, splitting user@host and deriving a safe alias", () => {
		expect(hostInputFromForm(EMPTY_HOST_FORM)).toBeNull();
		expect(
			hostInputFromForm({ ...EMPTY_HOST_FORM, address: "bio@login02.hpc.univ.edu", kind: "scheduler" }),
		).toEqual({
			alias: "login02.hpc.univ.edu",
			displayName: "login02.hpc.univ.edu",
			kind: "scheduler",
			endpoint: "login02.hpc.univ.edu",
			port: 22,
			user: "bio",
		});
		expect(hostInputFromForm({ ...EMPTY_HOST_FORM, address: "10.0.0.5", port: "x" })?.port).toBeUndefined();
	});
});
