import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionMode } from "@drone/shared";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	answerLabToolsRemotePolicy,
	LAB_TOOLS_REMOTE_POLICY_TOPIC,
} from "../src/extensions/host-bus-handlers";
import { permissionConfigPath } from "../src/permissions/config";
import { makeRemoteCommandPolicy } from "../src/permissions/remote-command-policy";
import { addAllowedPattern } from "../src/project/workspace-store";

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
	const judge = (command: string) => policy(command, { projectRoot: project, sessionId: "s1" });
	return { agentDir, project, policy, judge };
}

async function queryPolicy(
	bus: ReturnType<typeof createEventBus>,
	req: { tool: string; command: string; host: string; cwd?: string; sessionId?: string },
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
		const confirm = vi.fn(async () => false);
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
		expect(remoteDelete).toMatchObject({ action: "ask", title: "ssh: rm /data/old.bam", sessionOnly: true });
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
		});
	});

	it("honors explicit deny rules and remembered ssh patterns", async () => {
		const { agentDir, project, judge } = await setup();
		await writeFile(
			permissionConfigPath(agentDir),
			JSON.stringify({ enabled: true, rules: { bash: { "custom-deny *": "deny" } } }),
		);
		expect(judge("custom-deny foo")).toMatchObject({ action: "deny" });
		addAllowedPattern(agentDir, project, "ssh: my-probe *");
		expect(judge("my-probe --fast")).toEqual({ action: "allow" });
	});

	it("allows under fullAccess mode", async () => {
		const { judge } = await setup("fullAccess");
		expect(judge("rm /data/old.bam")).toEqual({ action: "allow" });
	});
});
