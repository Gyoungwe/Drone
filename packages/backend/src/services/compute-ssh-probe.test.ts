import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { StorageRegistry } from "../storage/registry";
import type { ComputeExecutor } from "./compute";
import { ComputeService } from "./compute";
import { createComputeServiceAdapter } from "./compute-adapter";
import {
	formatSshProbeDetails,
	parseSshActivityEvent,
	parseSshProbeOutput,
	buildOpenSshProbeArgs as probeArgs,
	type SshProbeRunner,
} from "./compute-ssh-probe";

function buildOpenSshProbeArgs(profile: Parameters<typeof probeArgs>[0]) {
	return probeArgs(profile, "/agent data/known_hosts");
}

const SAMPLE_PROBE_STDOUT = [
	"UNAME=Linux x86_64",
	"OS=Ubuntu 22.04.4 LTS",
	"CORES=32",
	"MEMKB=65884160",
	"DISK=419430400 42%",
].join("\n");

it("enforces strict SSH verification even with a permissive user config", () => {
	const args = buildOpenSshProbeArgs({ alias: "lab", host: "lab.invalid" });
	expect(args).toContain("StrictHostKeyChecking=yes");
	expect(args).toContain("UpdateHostKeys=no");
	const files = args.find((arg) => arg.startsWith("UserKnownHostsFile="));
	expect(files).toBe('UserKnownHostsFile="/agent data/known_hosts"');
	expect(args).toContain("GlobalKnownHostsFile=none");
});

describe("compute-ssh-probe", () => {
	it("builds safe non-interactive OpenSSH args and parses POSIX probe output", () => {
		const args = buildOpenSshProbeArgs({
			alias: "dell",
			host: "10.126.126.4",
			port: 2222,
			username: "lab",
			identityFile: "~/.ssh/id_ed25519",
			jumpHosts: ["bastion"],
		});
		expect(args).toContain("BatchMode=yes");
		expect(args).toContain("RequestTTY=no");
		expect(args).toContain("ConnectTimeout=10");
		expect(args).toContain("-p");
		expect(args).toContain("2222");
		expect(args).toContain("-l");
		expect(args).toContain("lab");
		expect(args).toContain("--");
		expect(args).toContain("10.126.126.4");

		const parsed = parseSshProbeOutput(SAMPLE_PROBE_STDOUT);
		expect(parsed).toMatchObject({
			platform: "Linux",
			arch: "x86_64",
			osName: "Ubuntu 22.04.4 LTS",
			cpuCores: 32,
			memoryBytes: 65884160 * 1024,
			diskFreeBytes: 419430400 * 1024,
			diskUsedPct: 42,
		});
		expect(formatSshProbeDetails(parsed)).toBe(
			"SSH connected · Ubuntu 22.04.4 LTS · 32 cores · 63 GB RAM · disk 42%",
		);
	});

	it("probes SSH hosts via OpenSSH when no Runner executor is configured", async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-ssh-probe-"));
		const runner = vi.fn<SshProbeRunner>(async () => ({
			stdout: SAMPLE_PROBE_STDOUT,
			stderr: "",
			exitCode: 0,
		}));
		const service = new ComputeService({ storage: new StorageRegistry(), agentDir: root });
		const adapter = createComputeServiceAdapter({
			service,
			agentDir: root,
			sshProbeRunner: runner,
		});
		const healthEvents: unknown[] = [];
		adapter.onHealthChanged((snapshot) => healthEvents.push(snapshot));

		await adapter.saveHost({
			alias: "dell",
			displayName: "Dell Lab",
			kind: "ssh",
			endpoint: "10.126.126.4",
			user: "lab",
		});
		const probed = await adapter.probeHost("dell");
		expect(runner).toHaveBeenCalledTimes(1);
		expect(probed.authState).toBe("ready");
		expect(probed.platform).toBe("Linux");
		expect(probed.arch).toBe("x86_64");
		expect(probed.resources?.cpuCores).toBe(32);
		expect(probed.health.status).toBe("healthy");
		expect(probed.health.details).toContain("Ubuntu 22.04.4 LTS");

		await vi.waitFor(() => expect(healthEvents.length).toBeGreaterThan(0));
		await adapter.dispose?.();
		await service.dispose();
	});
});

describe("compute-ssh-probe fallback & activity writeback", () => {
	it("falls back to pure OpenSSH probe when Runner probe fails on an SSH host", async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-ssh-fallback-"));
		const executor: ComputeExecutor = {
			submit: async () => ({ status: "queued" }),
			status: async () => ({ status: "queued" }),
			probeHost: async () => {
				throw new Error("drone-runner not installed");
			},
		};
		const runner = vi.fn<SshProbeRunner>(async () => ({
			stdout: SAMPLE_PROBE_STDOUT,
			stderr: "",
			exitCode: 0,
		}));
		const service = new ComputeService({
			storage: new StorageRegistry(),
			agentDir: root,
			executor,
			pollIntervalMs: 60_000,
		});
		const adapter = createComputeServiceAdapter({ service, agentDir: root, sshProbeRunner: runner });
		await adapter.saveHost({
			alias: "cluster",
			displayName: "Cluster",
			kind: "ssh",
			endpoint: "cluster.local",
		});
		const probed = await adapter.probeHost("cluster");
		expect(runner).toHaveBeenCalledTimes(1);
		expect(probed.health.status).toBe("healthy");
		expect(probed.resources?.cpuCores).toBe(32);
		await adapter.dispose?.();
		await service.dispose();
	});

	it("writes back pi-lab-tools:ssh-activity/v1 events to existing and newly observed hosts", async () => {
		const root = await mkdtemp(join(tmpdir(), "drone-ssh-activity-"));
		const service = new ComputeService({ storage: new StorageRegistry(), agentDir: root });
		const adapter = createComputeServiceAdapter({ service, agentDir: root });
		await adapter.saveHost({ alias: "dell", displayName: "Dell", kind: "ssh", endpoint: "10.126.126.4" });

		// Match existing host by endpoint IP and update resources + health
		await adapter.recordSshActivity?.({
			v: 1,
			host: "lab@10.126.126.4",
			status: "healthy",
			observedAt: "2026-12-05T04:00:00.000Z",
			probe: { platform: "Linux", osName: "Debian 12", cpuCores: 16, memoryGb: 32, diskUsedPct: 25 },
		});
		const dell = await adapter.getHost("dell");
		expect(dell?.authState).toBe("ready");
		expect(dell?.platform).toBe("Linux");
		expect(dell?.resources?.cpuCores).toBe(16);
		expect(dell?.health).toMatchObject({
			status: "healthy",
			checkedAt: "2026-12-05T04:00:00.000Z",
		});

		// Unreachable status maps to offline and upserts a previously unregistered host
		await adapter.recordSshActivity?.({
			v: 1,
			host: "gpu-box",
			status: "unreachable",
			observedAt: "2026-12-05T04:05:00.000Z",
			error: "Connection timed out",
		});
		const gpu = await adapter.getHost("gpu-box");
		expect(gpu?.health).toMatchObject({
			status: "offline",
			checkedAt: "2026-12-05T04:05:00.000Z",
			details: "Connection timed out",
		});

		expect(parseSshActivityEvent({ host: "" })).toBeNull();
		await adapter.dispose?.();
		await service.dispose();
	});
});

describe("compute-ssh-probe security counterexamples", () => {
	it("rejects OpenSSH option injection and out-of-~/.ssh identityFile in buildOpenSshProbeArgs", () => {
		const safeArgs = buildOpenSshProbeArgs({ alias: "dell", host: "10.126.126.4" });
		expect(safeArgs).toContain("ForwardAgent=no");
		expect(safeArgs).toContain("ClearAllForwardings=yes");
		expect(safeArgs).toContain("PermitLocalCommand=no");

		expect(() => buildOpenSshProbeArgs({ alias: "evil", host: "-oProxyCommand=id" })).toThrow();
		expect(() => buildOpenSshProbeArgs({ alias: "evil", host: "host -oProxyCommand=id" })).toThrow();
		expect(() => buildOpenSshProbeArgs({ alias: "evil", host: "host\nnext" })).toThrow();
		expect(() =>
			buildOpenSshProbeArgs({ alias: "evil", host: "10.0.0.1", username: "-oProxyCommand=id" }),
		).toThrow();
		expect(() => buildOpenSshProbeArgs({ alias: "evil", host: "10.0.0.1", username: "lab user" })).toThrow();
		expect(() =>
			buildOpenSshProbeArgs({ alias: "evil", host: "10.0.0.1", identityFile: "/etc/passwd" }),
		).toThrow();
		expect(() =>
			buildOpenSshProbeArgs({ alias: "evil", host: "10.0.0.1", identityFile: "~/.ssh/../../etc/passwd" }),
		).toThrow();
		expect(() =>
			buildOpenSshProbeArgs({ alias: "evil", host: "10.0.0.1", identityFile: "~/.ssh/.." }),
		).toThrow();
		expect(() =>
			buildOpenSshProbeArgs({ alias: "evil", host: "10.0.0.1", identityFile: "-oProxyCommand=id" }),
		).toThrow();
		expect(() =>
			buildOpenSshProbeArgs({ alias: "evil", host: "10.0.0.1", jumpHosts: ["-oProxyCommand=id"] }),
		).toThrow();
		expect(() =>
			buildOpenSshProbeArgs({ alias: "evil", host: "10.0.0.1", jumpHosts: ["bastion,-oProxyCommand=id"] }),
		).toThrow();
		expect(() => buildOpenSshProbeArgs({ alias: "evil", host: "10.0.0.1", port: -1 })).toThrow();
		expect(() => buildOpenSshProbeArgs({ alias: "evil", host: "10.0.0.1", port: 70000 })).toThrow();
	});
});

describe("compute-ssh-probe ssh-activity security counterexamples", () => {
	it("rejects prototype-pollution keys, injected SSH flags, and invalid timestamps/metrics in ssh-activity", async () => {
		expect(parseSshActivityEvent([])).toBeNull();
		expect(parseSshActivityEvent({ v: 2, host: "dell" })).toBeNull();
		expect(parseSshActivityEvent({ v: 1, host: "__proto__", status: "healthy" })).toBeNull();
		expect(parseSshActivityEvent({ v: 1, host: "constructor", status: "healthy" })).toBeNull();
		expect(parseSshActivityEvent({ v: 1, host: "prototype", status: "healthy" })).toBeNull();
		expect(parseSshActivityEvent({ v: 1, host: "local", status: "offline" })).toBeNull();
		expect(parseSshActivityEvent({ v: 1, host: "-oProxyCommand=id", status: "healthy" })).toBeNull();
		expect(
			parseSshActivityEvent({ v: 1, host: "dell", endpoint: "-oProxyCommand=id", status: "healthy" }),
		).toBeNull();
		expect(
			parseSshActivityEvent({ v: 1, host: "dell", user: "-oProxyCommand=id", status: "healthy" }),
		).toBeNull();
		expect(parseSshActivityEvent({ v: 1, host: "dell", status: "bogus" })).toBeNull();

		const weirdMetrics = parseSshActivityEvent({
			v: 1,
			host: ".hidden-node",
			status: "healthy",
			observedAt: 1e20,
			probe: { memoryGb: Number.POSITIVE_INFINITY, diskUsedPct: Number.NaN },
		});
		expect(weirdMetrics).not.toBeNull();
		expect(weirdMetrics?.alias).toBe("hidden-node");
		expect(weirdMetrics?.memoryBytes).toBeUndefined();
		expect(weirdMetrics?.details).not.toContain("NaN");
		expect(Number.isFinite(Date.parse(weirdMetrics?.observedAt ?? ""))).toBe(true);

		const root = await mkdtemp(join(tmpdir(), "drone-ssh-activity-safe-"));
		const service = new ComputeService({ storage: new StorageRegistry(), agentDir: root });
		const adapter = createComputeServiceAdapter({ service, agentDir: root });
		await adapter.saveHost({ alias: "local", displayName: "Local", kind: "local" });
		await adapter.recordSshActivity?.({ v: 1, host: "__proto__", status: "healthy" });
		await adapter.recordSshActivity?.({ v: 1, host: "local", status: "offline" });
		await adapter.recordSshActivity?.({ v: 1, host: ".hidden-node", status: "offline" });
		await adapter.recordSshActivity?.({ v: 1, host: ".hidden-node", status: "healthy" });
		expect((await adapter.getHost("local"))?.health.status).toBe("unknown");
		const recovered = await adapter.getHost("hidden-node");
		expect(recovered?.health.status).toBe("healthy");
		expect("errorCode" in (recovered?.health ?? {})).toBe(false);
		await adapter.dispose?.();
		await service.dispose();
	});
});
