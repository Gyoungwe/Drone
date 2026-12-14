import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { makeCapabilityAcquireTool } from "./capability-acquire";

it("rejects project-scoped install_skill when projectTrusted returns false", async ({ onTestFinished }) => {
	const root = await mkdtemp(join(tmpdir(), "drone-cap-trust-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const cwd = join(root, "untrusted-project");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);

	const tool = makeCapabilityAcquireTool({
		agentDir,
		defaultCwd: cwd,
		projectTrusted: () => false,
	});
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
