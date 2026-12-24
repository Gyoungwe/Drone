import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostProfile } from "@drone/compute";
import { afterEach, expect, it, vi } from "vitest";
import { DirectJobs } from "../src/compute/direct-job";
import {
	answerLabToolsSshTransfer,
	LAB_TOOLS_SSH_DOWNLOAD_TOPIC,
	LAB_TOOLS_SSH_UPLOAD_TOPIC,
	type SshTransferExecutor,
	type SshTransferResult,
} from "../src/compute/ssh-transfer-bridge";
import { MAX_SSH_COMMAND_BYTES, MAX_SSH_TRANSFER_BYTES } from "../src/compute/ssh-transfer-security";
import { createChildEventBus } from "../src/extensions/child-event-bus";
import {
	answerLabToolsRemotePolicy,
	LAB_TOOLS_REMOTE_POLICY_TOPIC,
} from "../src/extensions/host-bus-handlers";
import { LiveChildSessionControl } from "../src/services/live-child-session-control";
import { PendingQueueCoordinator, type QueueableSession } from "../src/session/pending-queue";
import { createEventBus } from "../src/session-engine/sdk";
import { ChildPermissionContextRegistry } from "../src/tools/subagent/child-permission-context";

const tempDirs: string[] = [];
const remoteHost: HostProfile = {
	alias: "gpu-cluster",
	host: "gpu.lab.invalid",
	username: "researcher",
	port: 22,
};
const makeTempDir = async (prefix: string) => {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};
afterEach(async () => {
	vi.useRealTimers();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

function makeParentHost(streaming = false) {
	const entry = {
		sessionId: "parent-1",
		sessionKind: "main" as const,
		readOnly: false,
		wakeupSuppressed: false,
		session: { isStreaming: streaming },
	};
	const registry = new Map([[entry.sessionId, entry]]);
	return { registry: registry as never, requireSession: (id: string) => registry.get(id) as never };
}

function setupBridge(opts: { agentDir: string; workspaceDir: string; readOnlySessions?: Set<string> }) {
	const bus = createEventBus();
	const childContexts = new ChildPermissionContextRegistry();
	const stored = new Map<string, Buffer>();
	const executor: SshTransferExecutor = {
		uploadFile: async (_host, req) => {
			stored.set(
				req.destination,
				typeof req.source === "string" ? await readFile(req.source) : Buffer.from(req.source),
			);
		},
		downloadFile: async (_host, req) => {
			const found = stored.get(req.source);
			if (!found) throw new Error(`Remote file missing: ${req.source}`);
			return new Uint8Array(found);
		},
	};
	const detach = answerLabToolsSshTransfer(bus, {
		agentDir: opts.agentDir,
		defaultCwd: opts.workspaceDir,
		mode: () => "fullAccess",
		resolveHost: async (alias) => (alias === remoteHost.alias ? remoteHost : undefined),
		executor,
		expectedSessionId: () => "main-1",
		allowChildSession: true,
		isReadOnlySession: (sid) => Boolean(sid && opts.readOnlySessions?.has(sid)),
		confirm: async () => true,
		childContext: (sid) => childContexts.get(sid),
	});
	return { bus, childContexts, stored, detach };
}

const sendTransfer = (
	bus: ReturnType<typeof createEventBus>,
	topic: string,
	payload: Record<string, unknown>,
) =>
	new Promise<SshTransferResult>((resolveResult) => {
		let claimed = false;
		const claim = () => {
			claimed = true;
		};
		bus.emit(topic, {
			v: 1,
			host: "gpu-cluster",
			sessionId: "main-1",
			...payload,
			claim,
			reply: resolveResult,
		});
		expect(claimed).toBe(true);
	});

const reg = (c: LiveChildSessionControl, batchId: string, runId: string, expectedCount: number) =>
	c.registerBatchMember({ parentSessionId: "parent-1", batchId, runId, botName: runId, expectedCount });
const up = (bus: ReturnType<typeof createEventBus>, p: Record<string, unknown>) =>
	sendTransfer(bus, LAB_TOOLS_SSH_UPLOAD_TOPIC, p);
const dn = (bus: ReturnType<typeof createEventBus>, p: Record<string, unknown>) =>
	sendTransfer(bus, LAB_TOOLS_SSH_DOWNLOAD_TOPIC, p);

it("batch barrier: coalesces 4 parallel bots into 1 wakeup without hitting PendingQueue 3-item cap", async () => {
	const fakeSession: QueueableSession = {
		sessionId: "parent-1",
		getSteeringMessages: () => [],
		getFollowUpMessages: () => [],
	};
	const queue = new PendingQueueCoordinator({
		clearQueue: () => ({ steering: [], followUp: [] }),
		steer: async () => undefined,
		followUp: async () => undefined,
		emitEvent: () => undefined,
	});
	const prompts: string[] = [];
	const control = new LiveChildSessionControl(makeParentHost(true), async (sid, text) => {
		queue.enqueue(sid, { text });
		prompts.push(text);
		return { kind: "queued" };
	});
	for (let i = 1; i <= 4; i += 1) reg(control, "batch-4bot", `run-${i}`, 4);
	for (let i = 1; i <= 4; i += 1) {
		expect(
			await control.enqueueWakeup("parent-1", `run-${i}:1`, `Result from bot-${i}`, {
				batchId: "batch-4bot",
				runId: `run-${i}`,
				botName: `bot-${i}`,
				expectedCount: 4,
				status: "completed",
				verdict: "pass",
			}),
		).toBe(true);
		if (i < 4) expect(prompts.length + queue.count("parent-1")).toBe(0);
	}
	expect(prompts).toHaveLength(1);
	expect(queue.list("parent-1", fakeSession)).toHaveLength(1);
	expect(prompts[0]).toContain("[subagent-batch batch-4bot] reason=all_settled (4/4 settled, 0 running)");
	for (let i = 1; i <= 4; i += 1) expect(prompts[0]).toContain(`bot-${i} (run-${i})`);
});

it("batch barrier: flushes immediately on needs_input and preserves single-task compatibility", async () => {
	const prompts: string[] = [];
	const control = new LiveChildSessionControl(makeParentHost(false), async (_sid, text) => {
		prompts.push(text);
		return { kind: "agent" };
	});
	await control.enqueueWakeup("parent-1", "solo-1:1", "Plain single wakeup");
	reg(control, "b1", "solo-2", 1);
	await control.enqueueWakeup("parent-1", "solo-2:1", "Size-1 wakeup", {
		batchId: "b1",
		runId: "solo-2",
		expectedCount: 1,
		status: "completed",
	});
	expect(prompts).toEqual(["Plain single wakeup", "Size-1 wakeup"]);

	for (const id of ["r1", "r2", "r3"]) reg(control, "b-blk", id, 3);
	await control.enqueueWakeup("parent-1", "r1:1", "r1 done", {
		batchId: "b-blk",
		runId: "r1",
		botName: "r1",
		status: "completed",
	});
	expect(prompts).toHaveLength(2);
	await control.enqueueWakeup("parent-1", "r2:1", "r2 waiting", {
		batchId: "b-blk",
		runId: "r2",
		botName: "r2",
		status: "needs_input",
		needsInputReason: "Need API key approval",
	});
	expect(prompts).toHaveLength(3);
	expect(prompts[2]).toContain("reason=needs_input");
	expect(prompts[2]).toContain("Need API key approval");
	expect(prompts[2]).toContain("r3 (r3): state=running");
});

it("batch barrier: extends timeout via active heartbeat and flushes on real timeout", async () => {
	vi.useFakeTimers();
	const prompts: string[] = [];
	const control = new LiveChildSessionControl(
		makeParentHost(false),
		async (_sid, text) => {
			prompts.push(text);
			return { kind: "agent" };
		},
		{ batchTimeoutMs: 1000 },
	);
	reg(control, "b-hb", "hb-1", 2);
	reg(control, "b-hb", "hb-2", 2);
	await control.enqueueWakeup("parent-1", "hb-1:1", "hb-1 done", {
		batchId: "b-hb",
		runId: "hb-1",
		status: "completed",
	});
	await vi.advanceTimersByTimeAsync(700);
	expect(control.recordRunHeartbeat("hb-2")).toBe(true);
	await vi.advanceTimersByTimeAsync(700);
	expect(prompts).toHaveLength(0);
	await vi.advanceTimersByTimeAsync(400);
	expect(prompts).toHaveLength(1);
	expect(prompts[0]).toContain("reason=timeout");
});

it("ssh transfer: uploads and downloads binary files with zero Base64 and matching sha256", async () => {
	const [agentDir, workspaceDir] = await Promise.all([makeTempDir("ssh-agent-"), makeTempDir("ssh-ws-")]);
	const { bus, stored, detach } = setupBridge({ agentDir, workspaceDir });
	try {
		const payload = Buffer.from([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xde, 0xad, 0xbe, 0xef,
		]);
		const sha256 = createHash("sha256").update(payload).digest("hex");
		await writeFile(join(workspaceDir, "plot.png"), payload);
		const upRes = await up(bus, {
			localPath: "plot.png",
			remotePath: "/scratch/run1/plot.png",
			cwd: workspaceDir,
		});
		expect(upRes).toMatchObject({ ok: true, direction: "upload", bytes: payload.byteLength, sha256 });
		expect(stored.get("/scratch/run1/plot.png")).toEqual(payload);
		expect(JSON.stringify(upRes)).not.toContain(payload.toString("base64"));

		const dnRes = await dn(bus, {
			remotePath: "/scratch/run1/plot.png",
			localPath: "outputs/downloaded.png",
			cwd: workspaceDir,
		});
		expect(dnRes).toMatchObject({ ok: true, direction: "download", bytes: payload.byteLength, sha256 });
		expect(await readFile(join(workspaceDir, "outputs", "downloaded.png"))).toEqual(payload);
	} finally {
		detach();
	}
});

it("ssh transfer: rejects >50 MiB, symlink escape, traversal, and remote injection", async () => {
	const [agentDir, workspaceDir, outsideDir] = await Promise.all([
		makeTempDir("ssh-sec-agent-"),
		makeTempDir("ssh-sec-ws-"),
		makeTempDir("ssh-sec-out-"),
	]);
	const secretFile = join(outsideDir, "secret.txt");
	await Promise.all([
		writeFile(secretFile, "outside-secret"),
		writeFile(join(workspaceDir, "ok.txt"), "hello"),
	]);
	await symlink(secretFile, join(workspaceDir, "escape-link.txt"));
	const { bus, detach } = setupBridge({ agentDir, workspaceDir });
	const expectErr = (res: SshTransferResult, code: string) => expect(res).toMatchObject({ ok: false, code });
	try {
		const up = (p: Record<string, unknown>) => sendTransfer(bus, LAB_TOOLS_SSH_UPLOAD_TOPIC, p);
		const dn = (p: Record<string, unknown>) => sendTransfer(bus, LAB_TOOLS_SSH_DOWNLOAD_TOPIC, p);
		expectErr(
			await up({ localPath: "ok.txt", remotePath: "/scratch/ok.txt", maxBytes: MAX_SSH_TRANSFER_BYTES + 1 }),
			"size_limit_exceeded",
		);
		expectErr(
			await up({ localPath: "escape-link.txt", remotePath: "/scratch/leak.txt" }),
			"unsafe_local_path",
		);
		expectErr(await up({ localPath: "../secret.txt", remotePath: "/scratch/leak.txt" }), "unsafe_local_path");
		expectErr(
			await dn({ remotePath: "/scratch/data.bin", localPath: "escape-link.txt" }),
			"unsafe_local_path",
		);
		for (const r of [
			"/scratch/a;rm -rf /",
			"/scratch/$(whoami)",
			"/scratch/a\nb",
			"/scratch/../etc/passwd",
		]) {
			expectErr(await up({ localPath: "ok.txt", remotePath: r }), "unsafe_remote_path");
		}
	} finally {
		detach();
	}
});

it("ssh transfer: blocks readonly sessions and tainted child uploads / out-of-runDir downloads", async () => {
	const [agentDir, workspaceDir] = await Promise.all([
		makeTempDir("ssh-taint-a-"),
		makeTempDir("ssh-taint-w-"),
	]);
	const runDir = join(workspaceDir, "runs", "child-1");
	await mkdir(runDir, { recursive: true });
	await Promise.all([writeFile(join(workspaceDir, "ok.txt"), "hi"), writeFile(join(runDir, "c.txt"), "c")]);

	const { bus, childContexts, detach } = setupBridge({ agentDir, workspaceDir });
	try {
		childContexts.register("child-tainted", {
			parentSessionId: "main-1",
			depth: 1,
			botName: "analysis",
			effectiveMode: "fullAccess",
			tainted: true,
			runDir,
		});
		const childBus = createChildEventBus(bus, "child-tainted");
		expect(
			await up(childBus, { localPath: join(runDir, "c.txt"), remotePath: "/scratch/c.txt" }),
		).toMatchObject({
			ok: false,
			code: "tainted_session",
		});
		expect(
			await dn(childBus, {
				sessionId: "child-tainted",
				remotePath: "/scratch/c.txt",
				localPath: join(workspaceDir, "overwrite.txt"),
			}),
		).toMatchObject({ ok: false, code: "unsafe_local_path" });
	} finally {
		detach();
	}
	const ro = setupBridge({ agentDir, workspaceDir, readOnlySessions: new Set(["main-1"]) });
	try {
		expect(await up(ro.bus, { localPath: "ok.txt", remotePath: "/scratch/ok.txt" })).toMatchObject({
			ok: false,
			code: "readonly_session",
		});
	} finally {
		ro.detach();
	}
});

it("ssh command limit: relaxes to 128 KB while rejecting >128 KB and dangerous commands", async () => {
	const agentDir = await makeTempDir("ssh-cmd-agent-");
	const jobs = new DirectJobs(
		agentDir,
		vi.fn(),
		vi.fn(async () => ({ state: "running" as const })),
	);
	const bus = createEventBus();
	const confirmCalls: string[] = [];
	const detach = answerLabToolsRemotePolicy(bus, {
		agentDir,
		mode: () => "fullAccess",
		expectedSessionId: () => "main-1",
		confirm: async (title) => {
			confirmCalls.push(title);
			return false;
		},
	});
	try {
		const largeSafeCmd = `echo "${"A".repeat(100_000)}"`;
		const jobBase = { root: "/work", cwd: "/work", resources: "1 CPU", result: "out.txt" };
		expect(jobs.prepare(remoteHost, { ...jobBase, command: largeSafeCmd }).command.length).toBe(
			largeSafeCmd.length,
		);
		expect(() =>
			jobs.prepare(remoteHost, { ...jobBase, command: "B".repeat(MAX_SSH_COMMAND_BYTES + 1) }),
		).toThrow(/Invalid job command/u);

		const policyEval = (command: string) =>
			new Promise<{ action: string }>((reply) => {
				bus.emit(LAB_TOOLS_REMOTE_POLICY_TOPIC, {
					v: 1,
					tool: "ssh",
					command,
					host: remoteHost.host,
					username: remoteHost.username,
					port: remoteHost.port,
					sessionId: "main-1",
					claim: () => undefined,
					reply,
				});
			});
		expect(await policyEval(largeSafeCmd)).toMatchObject({ action: "allow" });
		expect(await policyEval("C".repeat(MAX_SSH_COMMAND_BYTES + 1))).toMatchObject({ action: "deny" });
		expect(await policyEval(`${largeSafeCmd} && rm -rf /tmp/danger`)).toMatchObject({ action: "deny" });
		expect(confirmCalls).toHaveLength(1);
	} finally {
		detach();
		jobs.close();
	}
});
