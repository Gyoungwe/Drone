import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { permissionConfigPath } from "@gyoungwe/drone-harness";
import { afterEach, expect, it } from "vitest";
import { createChildEventBus } from "../src/extensions/child-event-bus";
import {
	answerLabToolsRemotePolicy,
	LAB_TOOLS_REMOTE_POLICY_TOPIC,
} from "../src/extensions/host-bus-handlers";
import { ChildPermissionContextRegistry } from "../src/tools/subagent/child-permission-context";

const directories: string[] = [];

afterEach(async () => {
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

it("uses the child EventBus sender instead of a forged main session id for remote policy", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "drone-child-event-origin-"));
	directories.push(agentDir);
	await mkdir(join(agentDir, "drone"));
	const project = join(agentDir, "project");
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
	const modes: string[] = [];
	const bus = createEventBus();
	answerLabToolsRemotePolicy(bus, {
		agentDir,
		mode: (sessionId) => {
			modes.push(sessionId ?? "");
			return sessionId === "child-full" ? "fullAccess" : "default";
		},
		expectedSessionId: () => "main",
		allowChildSession: true,
		childContext: (sessionId) => contexts.get(sessionId),
	});
	const childBus = createChildEventBus(bus, "child-full");
	const verdict = await new Promise<unknown>((resolve) => {
		childBus.emit(LAB_TOOLS_REMOTE_POLICY_TOPIC, {
			v: 1,
			sessionId: "main",
			tool: "ssh",
			command: "needs-approval alpha",
			host: "hpc",
			cwd: project,
			claim: () => undefined,
			reply: resolve,
		});
	});
	expect(verdict).toEqual({ action: "allow" });
	expect(modes).toContain("child-full");
	expect(modes).not.toContain("main");
});
