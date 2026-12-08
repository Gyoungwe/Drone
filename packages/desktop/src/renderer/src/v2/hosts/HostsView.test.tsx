// @vitest-environment jsdom
import type { ComputeHost, ComputeJob, HostEnvironment } from "@drone/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useComputeStore } from "../../stores/compute";
import { useConfirmStore } from "../confirm-store";
import { HostsView } from "./HostsView";
import { hostInputFromSshConfig, unaddedSshConfigHosts } from "./host-model";

const env: HostEnvironment = {
	os: "macOS",
	kernel: "Darwin",
	arch: "arm64",
	hostname: "lab-mbp",
	cpu: { model: "M1 Pro", cores: 10, loadPercent: 26 },
	memory: { totalBytes: 100, freeBytes: 56 },
	disk: { path: "/Users/me", totalBytes: 100, freeBytes: 42 },
	tools: [
		{ id: "uv", label: "uv", version: "0.5.14" },
		{ id: "R", label: "R", version: "4.5.1" },
		{ id: "nextflow", label: "Nextflow", version: "24.10.2" },
	],
	droneEnvs: ["bio-rnaseq"],
	pythonPackages: null,
	npmPackages: null,
	probedAt: "2026-12-02T00:00:00Z",
};

const gpu: ComputeHost = {
	id: "gpu",
	alias: "gpu",
	displayName: "lab-gpu-01",
	kind: "ssh",
	endpoint: "lab-gpu-01.bio.edu",
	user: "researcher",
	authState: "ready",
	managed: true,
	health: {
		status: "healthy",
		latencyMs: 14,
		details: "Ubuntu 24.04 · disk 42% used",
		checkedAt: "2026-12-05T05:00:00Z",
	},
	platform: "linux",
	arch: "x86_64",
	capabilities: [{ name: "PyTorch", version: "2.5", available: true }],
	resources: { cpuCores: 96, gpuCount: 8, memoryBytes: 128 * 1024 ** 3, diskFreeBytes: 500 * 1024 ** 3 },
	createdAt: "2026-12-01T00:00:00Z",
	updatedAt: "2026-12-01T00:00:00Z",
};

const removeHost = vi.fn(async () => undefined);
const refresh = vi.fn(async () => undefined);
const refreshJobs = vi.fn(async () => undefined);
const loadLogs = vi.fn(async (jobId: string) => ({
	jobId,
	text: "[INFO] Slurm step 2/4 aligning reads\n",
	cursor: "c1",
	at: "2026-12-06T05:30:00Z",
	truncated: false,
}));
const bootstrapBioEnv = vi.fn(async () => ({
	ok: true,
	envName: "bio-core",
	envPath: "/Users/me/.drone/envs/bio-core",
	manager: "uv" as const,
	message: "Created",
}));
const saveHost = vi.fn(async () => ({
	...gpu,
	id: "hpc-login",
	alias: "hpc-login",
	displayName: "hpc-login",
}));
const probeHost = vi.fn(async () => ({
	...gpu,
	id: "hpc-login",
	alias: "hpc-login",
	displayName: "hpc-login",
}));

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	refresh.mockClear();
	refreshJobs.mockClear();
	loadLogs.mockClear();
	bootstrapBioEnv.mockClear();
	saveHost.mockClear();
	probeHost.mockClear();
	vi.stubGlobal("pi", {
		hostEnvironment: vi.fn(async () => env),
		bootstrapBioEnv,
		listSshConfig: vi.fn(async () => [
			{ alias: "gpu", hostname: "lab-gpu-01.bio.edu", identityFiles: [] },
			{ alias: "hpc-login", hostname: "hpc.lab.edu", user: "bio", port: 2222, identityFiles: [] },
		]),
	});
	useComputeStore.setState({
		hosts: [gpu],
		jobs: [],
		logsByJob: {},
		removeHost,
		refresh,
		refreshJobs,
		loadLogs,
		saveHost,
		probeHost,
	});
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("V2 hosts page", () => {
	it("lists this machine and remote hosts, with live local load first", async () => {
		render(<HostsView />);
		const items = await screen.findAllByTestId("v2-host-item");
		expect(items.map((item) => item.textContent)).toEqual([
			expect.stringContaining("lab-mbp"),
			expect.stringContaining("lab-gpu-01"),
		]);
		await waitFor(() => expect(screen.getAllByTestId("v2-host-gauge")).toHaveLength(3));
		expect(screen.getByText("44%")).toBeTruthy();
		const diskGauge = screen.getAllByTestId("v2-host-gauge").find((el) => el.dataset.gauge === "disk");
		expect(diskGauge?.classList.contains("is-wide")).toBe(true);
	});

	it("shows a remote host's endpoint and probed specs, and removes it only after confirming", async () => {
		render(<HostsView />);
		await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
		fireEvent.click(await screen.findByText("lab-gpu-01"));
		const detail = within(screen.getByTestId("v2-host-detail"));
		expect(detail.getByText("researcher@lab-gpu-01.bio.edu · 14ms")).toBeTruthy();
		expect(detail.getByText(/96 CPU.*8 GPU/)).toBeTruthy();
		expect(detail.getByText("Ubuntu 24.04 · disk 42% used")).toBeTruthy();
		expect(detail.getByRole("button", { name: "SSH 探测刷新" })).toBeTruthy();
		fireEvent.click(detail.getByRole("button", { name: "移除主机" }));
		await waitFor(() => expect(useConfirmStore.getState().pending?.danger).toBe(true));
		expect(removeHost).not.toHaveBeenCalled();
		useConfirmStore.getState().settle(true);
		await waitFor(() => expect(removeHost).toHaveBeenCalledWith("gpu"));
	});

	it("lists unadded ~/.ssh/config hosts in the left rail and adopts + probes them in one click", async () => {
		render(<HostsView />);
		const section = await screen.findByTestId("v2-host-ssh-discovered");
		expect(within(section).getByText("hpc-login")).toBeTruthy();
		expect(within(section).queryByText("gpu")).toBeNull();
		fireEvent.click(within(section).getByRole("button", { name: "纳入并探测" }));
		await waitFor(() =>
			expect(saveHost).toHaveBeenCalledWith(
				expect.objectContaining({
					alias: "hpc-login",
					endpoint: "hpc.lab.edu",
					user: "bio",
					port: 2222,
					kind: "ssh",
				}),
			),
		);
		await waitFor(() => expect(probeHost).toHaveBeenCalledWith("hpc-login"));
	});

	it("deduplicates sanitized SSH aliases and alias-as-endpoint matches", () => {
		const discovered = unaddedSshConfigHosts(
			[
				{ alias: "lab@gpu", identityFiles: [], source: "ssh-config" },
				{ alias: "lab-gpu-01.bio.edu", identityFiles: [], source: "ssh-config" },
				{
					alias: "fresh-node",
					hostname: "fresh.bio.edu",
					port: 22,
					identityFiles: [],
					source: "ssh-config",
				},
			],
			[{ ...gpu, alias: "lab-gpu" }, gpu],
		);
		expect(discovered.map((d) => d.alias)).toEqual(["fresh-node"]);
		expect(
			hostInputFromSshConfig({ alias: "bad-port", port: 99999, identityFiles: [], source: "ssh-config" })
				.port,
		).toBeUndefined();
	});
});

describe("V2 hosts doctor & pipeline drawer", () => {
	it("renders gauge and doctor skeletons while probing local environment", () => {
		vi.stubGlobal("pi", {
			hostEnvironment: vi.fn(() => new Promise(() => undefined)),
			bootstrapBioEnv,
			listSshConfig: vi.fn(async () => []),
		});
		render(<HostsView />);
		expect(screen.getAllByTestId("v2-host-gauge-skeleton")).toHaveLength(3);
		expect(screen.getByTestId("v2-doc-skeleton")).toBeTruthy();
	});
	it("renders EnvironmentDoctorCard and bootstraps isolated ~/.drone/envs after confirm", async () => {
		render(<HostsView />);
		const doctor = await screen.findByTestId("v2-env-doctor");
		expect(within(doctor).getByText("bio-rnaseq")).toBeTruthy();
		expect(within(doctor).getByText("0.5.14")).toBeTruthy();
		fireEvent.click(within(doctor).getByTestId("v2-env-bootstrap-btn"));
		await waitFor(() => expect(useConfirmStore.getState().pending).not.toBeNull());
		expect(bootstrapBioEnv).not.toHaveBeenCalled();
		useConfirmStore.getState().settle(true);
		await waitFor(() => expect(bootstrapBioEnv).toHaveBeenCalledWith({ envName: "bio-core", manager: "uv" }));
	});

	it("opens ComputePipelineDrawer in the right side pane when inspecting a Slurm job", async () => {
		const slurmJob: ComputeJob = {
			id: "job-nf-1",
			hostId: "gpu",
			label: "nf-core/rnaseq slurm",
			publicSummary: "slurm job 481920",
			state: "running",
			budget: { coreHours: 24, wallMinutes: 120, diskBytes: 50 * 1024 ** 3 },
			progress: { stage: "slurm:STAR_ALIGN", completedTasks: 3, totalTasks: 6, processes: [] },
			artifacts: [{ name: "results", path: "/work/results/rnaseq" }],
			startedAt: "2026-12-06T05:00:00Z",
			updatedAt: "2026-12-06T05:30:00Z",
		};
		useComputeStore.setState({
			jobs: [slurmJob],
			logsByJob: {
				"job-nf-1": {
					jobId: "job-nf-1",
					text: "[INFO] Slurm step 3/6 STAR_ALIGN\n",
					cursor: "c1",
					at: "2026-12-06T05:30:00Z",
					truncated: false,
				},
			},
		});
		render(<HostsView />);
		fireEvent.click(await screen.findByText("lab-gpu-01"));
		const jobCard = await screen.findByTestId("v2-host-job");
		expect(within(jobCard).getByText("RUNNING")).toBeTruthy();
		expect(within(jobCard).getByText("Slurm")).toBeTruthy();
		fireEvent.click(within(jobCard).getByRole("button", { name: "展开详情" }));
		const drawer = await screen.findByTestId("v2-job-drawer");
		expect(within(drawer).getByText("job-nf-1")).toBeTruthy();
		expect(within(drawer).getByText("/work/results/rnaseq")).toBeTruthy();
		expect(within(drawer).getByText(/STAR_ALIGN/)).toBeTruthy();
	});
});
