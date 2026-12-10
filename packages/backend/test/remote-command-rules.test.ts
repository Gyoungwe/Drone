import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionMode, PermissionRequest } from "@drone/shared";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { memoryVerdict, permissionConfigPath } from "@gyoungwe/drone-harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	answerLabToolsRemotePolicy,
	LAB_TOOLS_REMOTE_POLICY_TOPIC,
} from "../src/extensions/host-bus-handlers";
import { PermissionGate } from "../src/permissions/gate";
import { makeRemoteCommandPolicy } from "../src/permissions/remote-command-policy";
import { sshRoutineSessionKey } from "../src/permissions/ssh-host-scope";
import { addAllowedPattern, loadWorkspaces } from "../src/project/workspace-store";
import { projectMemoryPattern } from "../src/services/approvals";
import {
	ChildPermissionContextRegistry,
	childPermissionMode,
} from "../src/tools/subagent/child-permission-context";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function setup(mode: PermissionMode = "default") {
	const agentDir = await mkdtemp(join(tmpdir(), "drone-remote-rules-"));
	dirs.push(agentDir);
	await mkdir(join(agentDir, "drone"));
	const project = join(agentDir, "project");
	const policy = makeRemoteCommandPolicy({ agentDir, mode: () => mode });
	const judge = (command: string) =>
		policy(command, { projectRoot: project, sessionId: "s1", host: "user@hpc:22" });
	return { agentDir, project, policy, judge };
}

async function queryPolicy(
	bus: ReturnType<typeof createEventBus>,
	req: { tool: string; command: string; host?: string; cwd?: string; sessionId?: string },
) {
	let claimed = false;
	let resolveReply!: (value: unknown) => void;
	const promise = new Promise<unknown>((resolve) => {
		resolveReply = resolve;
	});
	bus.emit(LAB_TOOLS_REMOTE_POLICY_TOPIC, {
		v: 1,
		...req,
		claim: () => {
			claimed = true;
		},
		reply: (verdict: unknown) => resolveReply(verdict),
	});
	expect(claimed).toBe(true);
	return promise;
}

describe("remote command policy & pi-lab-tools:remote-policy/v1 (T690 / T766)", () => {
	it("allows safe read-only commands without asking", async () => {
		const { agentDir, project } = await setup();
		const bus = createEventBus();
		const confirm = vi.fn(async (..._args: unknown[]) => false);
		answerLabToolsRemotePolicy(bus, { agentDir, mode: () => "default", confirm });
		const verdict = await queryPolicy(bus, {
			tool: "ssh",
			command: "uname -a",
			host: "hpc",
			cwd: project,
			sessionId: "s1",
		});
		expect(verdict).toEqual({ action: "allow" });
		expect(confirm).not.toHaveBeenCalled();
	});

	it("marks irreversible remote commands as sessionOnly ask and gates via host confirm", async () => {
		const { agentDir, project, judge } = await setup();
		const remoteDelete = judge("rm /data/old.bam");
		expect(remoteDelete).toMatchObject({
			action: "ask",
			title: "ssh: rm /data/old.bam",
			sessionOnly: true,
			explicit: true,
		});
		expect(judge("sbatch job.sh")).toMatchObject({ action: "ask", sessionOnly: true });
		expect(judge("scancel 1234")).toMatchObject({ action: "ask", sessionOnly: true });

		const bus = createEventBus();
		const confirm = vi.fn(async () => false);
		answerLabToolsRemotePolicy(bus, { agentDir, mode: () => "default", confirm });
		const denied = await queryPolicy(bus, {
			tool: "ssh",
			command: "rm /data/old.bam",
			host: "hpc",
			cwd: project,
			sessionId: "s1",
		});
		expect(denied).toEqual({ action: "deny", reason: "user approval required" });
		expect(confirm).toHaveBeenCalledWith("ssh: rm /data/old.bam", expect.stringContaining("Host: hpc"), {
			kind: "command",
			sessionOnly: true,
			explicit: true,
		});
	});

	it("honors explicit deny rules and ignores old project-wide SSH memories", async () => {
		const { agentDir, project, judge } = await setup();
		await writeFile(
			permissionConfigPath(agentDir),
			JSON.stringify({ enabled: true, rules: { bash: { "*": "ask", "custom-deny *": "deny" } } }),
		);
		expect(judge("custom-deny foo")).toMatchObject({ action: "deny" });
		expect(judge("custom-deny rm /data/old.bam")).toMatchObject({ action: "deny" });
		addAllowedPattern(agentDir, project, "ssh: my-probe *");
		expect(judge("my-probe --fast")).toMatchObject({
			action: "ask",
			title: sshRoutineSessionKey("user@hpc:22"),
		});
	});

	it("allows under fullAccess mode", async () => {
		const { judge } = await setup("fullAccess");
		expect(judge("needs-approval item")).toEqual({ action: "allow" });
		expect(judge("rm /data/old.bam")).toMatchObject({ action: "ask", explicit: true, sessionOnly: true });
	});
});

function attachRemotePolicyGate(agentDir: string, contexts: ChildPermissionContextRegistry) {
	const pending: PermissionRequest[] = [];
	const gate = new PermissionGate((request) => pending.push(request));
	gate.bindSession("main");
	const bus = createEventBus();
	answerLabToolsRemotePolicy(bus, {
		agentDir,
		mode: (sessionId) => {
			const context = contexts.get(sessionId);
			return context ? childPermissionMode(context) : "default";
		},
		expectedSessionId: () => gate.getSessionId(),
		allowChildSession: true,
		childContext: (sessionId) => contexts.get(sessionId),
		confirm: (title, message, meta) => gate.confirm(title, message, meta),
	});
	return { pending, gate, bus };
}

describe("SSH child permission context", () => {
	it("uses effective child mode and carries the requesting bot origin", async () => {
		const { agentDir, project } = await setup();
		await writeFile(
			permissionConfigPath(agentDir),
			JSON.stringify({ enabled: true, rules: { bash: { "needs-approval *": "ask" } } }),
		);
		const contexts = new ChildPermissionContextRegistry();
		contexts.register("child-full", {
			parentSessionId: "main",
			depth: 1,
			botName: "analysis",
			effectiveMode: "fullAccess",
		});
		contexts.register("child-default", {
			parentSessionId: "main",
			depth: 1,
			botName: "review",
			effectiveMode: "default",
			taskSummary: "Review the workflow report",
		});
		const { pending, gate, bus } = attachRemotePolicyGate(agentDir, contexts);
		expect(
			await queryPolicy(bus, {
				tool: "ssh",
				command: "needs-approval alpha",
				host: "USER@hpc",
				cwd: project,
				sessionId: "child-full",
			}),
		).toEqual({ action: "allow" });
		const first = queryPolicy(bus, {
			tool: "ssh",
			command: "needs-approval alpha",
			host: "USER@HPC:22",
			cwd: project,
			sessionId: "child-default",
		});
		expect(pending[0]).toMatchObject({
			title: sshRoutineSessionKey("USER@hpc:22"),
			sessionScope: "ssh-host-routine",
			source: { botName: "review", taskSummary: "Review the workflow report" },
		});
		gate.respond(pending[0]?.id ?? "", "allowSession");
		expect(await first).toEqual({ action: "allow" });
		gate.dispose();
	});
});

describe("live child permission mode", () => {
	it("downgrades a running child's SSH policy when its parent leaves fullAccess", async () => {
		const { agentDir, project } = await setup();
		await writeFile(
			permissionConfigPath(agentDir),
			JSON.stringify({ enabled: true, rules: { bash: { "needs-approval *": "ask" } } }),
		);
		let parentMode: PermissionMode = "fullAccess";
		const contexts = new ChildPermissionContextRegistry();
		contexts.register("child-full", {
			parentSessionId: "main",
			depth: 1,
			botName: "analysis",
			effectiveMode: "fullAccess",
			getEffectiveMode: () => parentMode,
		});
		const { pending, gate, bus } = attachRemotePolicyGate(agentDir, contexts);
		expect(
			await queryPolicy(bus, {
				tool: "ssh",
				command: "needs-approval before",
				host: "hpc",
				cwd: project,
				sessionId: "child-full",
			}),
		).toEqual({ action: "allow" });

		parentMode = "default";
		const afterDowngrade = queryPolicy(bus, {
			tool: "ssh",
			command: "needs-approval after",
			host: "hpc",
			cwd: project,
			sessionId: "child-full",
		});
		expect(pending[0]).toMatchObject({ source: { botName: "analysis" } });
		gate.respond(pending[0]?.id ?? "", "deny");
		await expect(afterDowngrade).resolves.toMatchObject({ action: "deny" });
		gate.dispose();
	});
});

describe("SSH host session approval", () => {
	it("keeps approval in one parent gate and asks again after allow-once", async () => {
		const { agentDir, project } = await setup();
		await writeFile(
			permissionConfigPath(agentDir),
			JSON.stringify({ enabled: true, rules: { bash: { "needs-approval *": "ask" } } }),
		);
		const firstSession = attachRemotePolicyGate(agentDir, new ChildPermissionContextRegistry());
		const first = queryPolicy(firstSession.bus, {
			tool: "ssh",
			command: "needs-approval first",
			host: "hpc",
			cwd: project,
			sessionId: "main",
		});
		firstSession.gate.respond(firstSession.pending[0]?.id ?? "", "allow");
		await expect(first).resolves.toEqual({ action: "allow" });

		const repeated = queryPolicy(firstSession.bus, {
			tool: "ssh",
			command: "needs-approval repeated",
			host: "hpc:22",
			cwd: project,
			sessionId: "main",
		});
		expect(firstSession.pending).toHaveLength(2);
		firstSession.gate.respond(firstSession.pending[1]?.id ?? "", "deny");
		await expect(repeated).resolves.toMatchObject({ action: "deny" });

		const secondSession = attachRemotePolicyGate(agentDir, new ChildPermissionContextRegistry());
		const crossSession = queryPolicy(secondSession.bus, {
			tool: "ssh",
			command: "needs-approval cross-session",
			host: "hpc",
			cwd: project,
			sessionId: "main",
		});
		expect(secondSession.pending).toHaveLength(1);
		secondSession.gate.respond(secondSession.pending[0]?.id ?? "", "deny");
		await expect(crossSession).resolves.toMatchObject({ action: "deny" });
		firstSession.gate.dispose();
		secondSession.gate.dispose();
	});
});

describe("SSH host remembered session grants", () => {
	it("reuses one host approval and asks for another host or irreversible commands", async () => {
		const { agentDir, project } = await setup();
		await writeFile(
			permissionConfigPath(agentDir),
			JSON.stringify({ enabled: true, rules: { bash: { "needs-approval *": "ask" } } }),
		);
		const contexts = new ChildPermissionContextRegistry();
		contexts.register("child-default", {
			parentSessionId: "main",
			depth: 1,
			botName: "review",
			effectiveMode: "default",
		});
		const { pending, gate, bus } = attachRemotePolicyGate(agentDir, contexts);
		const first = queryPolicy(bus, {
			tool: "ssh",
			command: "needs-approval alpha",
			host: "USER@HPC:22",
			cwd: project,
			sessionId: "child-default",
		});
		gate.respond(pending[0]?.id ?? "", "allowSession");
		expect(await first).toEqual({ action: "allow" });
		expect(
			await queryPolicy(bus, {
				tool: "ssh",
				command: "needs-approval beta",
				host: "USER@hpc",
				cwd: project,
				sessionId: "main",
			}),
		).toEqual({ action: "allow" });
		const otherHost = queryPolicy(bus, {
			tool: "ssh",
			command: "needs-approval gamma",
			host: "USER@other-hpc",
			cwd: project,
			sessionId: "main",
		});
		gate.respond(pending[1]?.id ?? "", "deny");
		await expect(otherHost).resolves.toMatchObject({ action: "deny" });
		const irreversible = queryPolicy(bus, {
			tool: "ssh",
			command: "rm /data/old.bam",
			host: "hpc",
			cwd: project,
			sessionId: "main",
		});
		expect(pending[2]).toMatchObject({ explicit: true, sessionOnly: true });
		gate.respond(pending[2]?.id ?? "", "allow");
		await expect(irreversible).resolves.toEqual({ action: "allow" });
		gate.dispose();
	});
});

describe("child allowAlways memory", () => {
	it("replays a normalized pattern on a later dispatch", async () => {
		const { agentDir, project } = await setup();
		const pattern = projectMemoryPattern({
			sessionId: "main",
			requestId: "approval-1",
			answer: "allowAlways",
			title: "[analysis] bash: git status*",
			meta: { kind: "command", source: { botName: "analysis" } },
		});
		expect(pattern).toBe("bash: git status*");
		if (!pattern) throw new Error("Expected a durable pattern");
		addAllowedPattern(agentDir, project, pattern);
		const replay = loadWorkspaces(agentDir).projects[project]?.allowed ?? [];
		expect(memoryVerdict("bash", "git status --short", replay, () => false).remembered).toBe(true);
	});

	it("strips only the structured bot prefix from project memory titles", () => {
		const decision = {
			sessionId: "main",
			requestId: "approval-2",
			answer: "allowAlways" as const,
			title: "[analysis] bash: git status*",
			meta: { kind: "command" as const, source: { botName: "analysis" } },
		};
		expect(projectMemoryPattern(decision)).toBe("bash: git status*");
		expect(projectMemoryPattern({ ...decision, title: "[report] bash: git status*" })).toBe(
			"[report] bash: git status*",
		);
		expect(
			projectMemoryPattern({ ...decision, title: "[report] bash: git status*", meta: { kind: "command" } }),
		).toBe("[report] bash: git status*");
		expect(
			projectMemoryPattern({
				...decision,
				title: "ssh:user@hpc:22:routine",
				meta: { kind: "command", sessionOnly: true, sessionScope: "ssh-host-routine" },
			}),
		).toBeUndefined();
		expect(
			projectMemoryPattern({
				...decision,
				title: "ssh: rm /data/file",
				meta: { kind: "command", explicit: true, sessionOnly: true },
			}),
		).toBeUndefined();
	});
});
