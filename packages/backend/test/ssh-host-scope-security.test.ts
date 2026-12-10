import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { permissionConfigPath } from "@gyoungwe/drone-harness";
import { afterEach, expect, it, vi } from "vitest";
import {
	answerLabToolsRemotePolicy,
	LAB_TOOLS_REMOTE_POLICY_TOPIC,
} from "../src/extensions/host-bus-handlers";
import { makeRemoteCommandPolicy } from "../src/permissions/remote-command-policy";
import { normalizeSshHostTarget } from "../src/permissions/ssh-host-scope";

const agentDirs: string[] = [];
afterEach(async () => {
	for (const dir of agentDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function makeProject() {
	const agentDir = await mkdtemp(join(tmpdir(), "drone-ssh-target-"));
	agentDirs.push(agentDir);
	await mkdir(join(agentDir, "drone"));
	return { agentDir, project: join(agentDir, "project") };
}

function queryPolicy(
	bus: ReturnType<typeof createEventBus>,
	request: { tool: string; command: string; host?: string; sessionId?: string },
) {
	return new Promise<unknown>((resolve) => {
		bus.emit(LAB_TOOLS_REMOTE_POLICY_TOPIC, {
			v: 1,
			...request,
			claim: () => undefined,
			reply: resolve,
		});
	});
}

it("normalizes usernames, ports, aliases, Host metadata, and IPv6", () => {
	expect(normalizeSshHostTarget("Host: USER@HPC\nPort: 22")).toBe("USER@hpc:22");
	expect(normalizeSshHostTarget("hpc")).toBe(normalizeSshHostTarget("hpc:22"));
	expect(normalizeSshHostTarget("root@hpc")).not.toBe(normalizeSshHostTarget("user@hpc"));
	expect(normalizeSshHostTarget({ host: "[2001:db8::1]:2200", username: "lab" })).toBe(
		"lab@2001:db8::1:2200",
	);
	expect(normalizeSshHostTarget("[2001:db8::1]:22")).toBe(normalizeSshHostTarget("2001:db8::1"));
	expect(normalizeSshHostTarget("hpc:99999")).toBeUndefined();
});

it("rejects ambiguous metadata, conflicting identities, and option-like targets", () => {
	expect(normalizeSshHostTarget("untrusted\nHost: trusted-hpc")).toBeUndefined();
	expect(normalizeSshHostTarget("Host: trusted-hpc\nHost: attacker-hpc")).toBeUndefined();
	expect(normalizeSshHostTarget("Host: trusted-hpc\nTool: ssh")).toBeUndefined();
	expect(normalizeSshHostTarget({ host: "root@hpc", username: "user" })).toBeUndefined();
	expect(normalizeSshHostTarget("-oProxyCommand=example")).toBeUndefined();
});

it("requires one-time confirmation when target metadata is malformed or missing", async () => {
	const { agentDir } = await makeProject();
	await writeFile(
		permissionConfigPath(agentDir),
		JSON.stringify({ enabled: true, rules: { bash: { "*": "ask" } } }),
	);
	const bus = createEventBus();
	const confirm = vi.fn(async (..._args: unknown[]) => false);
	answerLabToolsRemotePolicy(bus, { agentDir, mode: () => "default", confirm });
	const malformed = await queryPolicy(bus, {
		tool: "ssh",
		command: "needs-approval alpha",
		host: "untrusted\nHost: trusted-hpc",
		sessionId: "s1",
	});
	expect(malformed).toMatchObject({ action: "deny" });
	expect(confirm).toHaveBeenCalledWith(
		expect.stringContaining("ssh:"),
		expect.stringContaining("unresolved target (one-time approval only)"),
		expect.objectContaining({ explicit: true, sessionOnly: true }),
	);
	expect(confirm.mock.calls[0]?.[1]).not.toContain("Host: trusted-hpc");
	const missing = await queryPolicy(bus, {
		tool: "ssh",
		command: "needs-approval beta",
		sessionId: "s1",
	});
	expect(missing).toMatchObject({ action: "deny" });
	expect(confirm).toHaveBeenCalledTimes(2);
});

it("still asks explicitly for irreversible commands when policy rules are disabled", async () => {
	const { agentDir, project } = await makeProject();
	await writeFile(permissionConfigPath(agentDir), JSON.stringify({ enabled: false, rules: {} }));
	const policy = makeRemoteCommandPolicy({ agentDir, mode: () => "fullAccess" });
	expect(policy("rm /data/old.bam", { projectRoot: project, sessionId: "s1", host: "hpc" })).toMatchObject({
		action: "ask",
		explicit: true,
		sessionOnly: true,
	});
});

it("requires a reliable host before applying disabled, allow, or fullAccess grants", async () => {
	const { agentDir, project } = await makeProject();
	await writeFile(
		permissionConfigPath(agentDir),
		JSON.stringify({ enabled: true, rules: { bash: { "*": "allow" } } }),
	);
	const policy = makeRemoteCommandPolicy({ agentDir, mode: () => "fullAccess" });
	expect(policy("git status", { projectRoot: project, sessionId: "s1" })).toMatchObject({
		action: "ask",
		explicit: true,
		sessionOnly: true,
	});
	await writeFile(permissionConfigPath(agentDir), JSON.stringify({ enabled: false, rules: {} }));
	expect(
		policy("git status", {
			projectRoot: project,
			sessionId: "s1",
			host: "untrusted\\nHost: trusted-hpc",
		}),
	).toMatchObject({ action: "ask", explicit: true, sessionOnly: true });
});
