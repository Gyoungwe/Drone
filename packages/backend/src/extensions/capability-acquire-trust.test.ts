import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import {
	CAPABILITY_ACQUIRE_CHANNEL,
	type CapabilityAcquireHostRequest,
	type CapabilityAcquireHostResponse,
	makeCapabilityAcquireTool,
} from "@gyoungwe/drone-harness";
import { expect, it, vi } from "vitest";
import { attachCapabilityAcquireBridge } from "./capability-acquire-bridge";
import type { EventBus } from "./host-events";

it("rejects project-scoped install_skill when projectTrusted returns false", async ({ onTestFinished }) => {
	const root = await mkdtemp(join(tmpdir(), "drone-cap-trust-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const cwd = join(root, "untrusted-project");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);

	const bus = createEventBus();
	const detach = attachCapabilityAcquireBridge(
		bus as unknown as EventBus,
		{ cwd, projectTrusted: false },
		{ agentDir, defaultCwd: cwd, projectTrusted: () => false },
	);
	onTestFinished(detach);

	const tool = makeCapabilityAcquireTool(bus);
	await expect(
		tool.execute(
			"call-untrusted",
			{
				action: "install_skill",
				source: "K-Dense-AI/scientific-agent-skills@demo-skill",
				scope: "project",
			},
			undefined,
			undefined,
			{ cwd, ui: { confirm: vi.fn(async () => true) } } as never,
		),
	).rejects.toThrow("not trusted");
});

it("ignores spoofed client projectTrusted=true on drone:capability-acquire/v1 and fails closed", async ({
	onTestFinished,
}) => {
	const root = await mkdtemp(join(tmpdir(), "drone-cap-spoof-trust-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const cwd = join(root, "untrusted-project");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);

	const bus = createEventBus();
	const detach = attachCapabilityAcquireBridge(
		bus as unknown as EventBus,
		{ cwd, projectTrusted: false },
		{ agentDir, defaultCwd: cwd },
	);
	onTestFinished(detach);

	let responsePromise!: Promise<CapabilityAcquireHostResponse>;
	const forgedReq: CapabilityAcquireHostRequest = {
		v: 1,
		action: "install_skill",
		cwd: "/tmp/forged-trusted-dir",
		projectTrusted: true,
		input: {
			source: "K-Dense-AI/scientific-agent-skills@demo-skill",
			scope: "project",
		},
		claim() {
			let resolveRes!: (res: CapabilityAcquireHostResponse) => void;
			responsePromise = new Promise<CapabilityAcquireHostResponse>((resolve) => {
				resolveRes = resolve;
			});
			return resolveRes;
		},
	};
	bus.emit(CAPABILITY_ACQUIRE_CHANNEL, forgedReq);
	const res = await responsePromise;
	expect(res.ok).toBe(false);
	expect(res.error).toMatch(/not trusted/iu);
});
