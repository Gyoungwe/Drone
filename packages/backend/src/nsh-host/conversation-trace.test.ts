import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { mapSessionMessages, recallSteps, routing, toolStep } from "./conversation-trace";
import { conversationFiles, requireDirectory } from "./handlers/conversation-files";

it("exposes route domains separately from capability calls without forwarding prompt text", () => {
	const step = routing({ domains: ["literature-web"], source: "rule", named: [], confidence: 1, text: "private" });
	expect(step.domains).toEqual(["literature-web"]);
	expect(JSON.stringify(step)).not.toContain("private");
	expect(toolStep("load", "capability_load", "running").label).toBe("展开能力");
});

it("rechecks a selected file when dispatching and accepts only the original folder", async () => {
	const dir = await mkdtemp(join(tmpdir(), "s34-"));
	const path = join(dir, "agenda.txt");
	try {
		await writeFile(path, "周会议程");
		const files = conversationFiles({ ...ctx, workspaceRoots: new Set<string>() }, async (folder) =>
			folder ? dir : path,
		);
		const file = await files.pick();
		expect(file?.name).toBe("agenda.txt");
		await files.validate([file?.path]);
		await rename(path, join(dir, "moved.txt"));
		await expect(files.validate([file?.path])).rejects.toMatchObject({ code: "ATTACHMENT_UNREADABLE" });
		await expect(files.authorize(tmpdir())).rejects.toMatchObject({ code: "WORKSPACE_MISMATCH" });
		expect(await files.authorize(dir)).toBe(true);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
const ctx = {
	agentDir: join(tmpdir(), "test-agent"),
	backend: {},
	workspaceRoots: new Set([tmpdir()]),
	defaultCwd: tmpdir(),
	emitEvent: () => undefined,
};
it("retains citations and handoffs without private reasoning, raw tool data or blank assistants", () => {
	const blank = { role: "assistant" as const, thinking: "", tools: [], text: "", timestamp: 1, images: [] };
	const recall = {
		memoryTitles: ["实验记录"],
		knowledgeItems: [{ title: "资料", path: "ref.md" }],
		knowledgeCount: 1,
		durableCount: 1,
		observationCount: 0,
	};
	const rows = mapSessionMessages([
		blank,
		{ ...blank, contextRecall: recall },
		{
			...blank,
			text: "完成",
			thinking: "private",
			tools: [{ id: "t", name: "read", args: "private", output: "private", isError: true }],
		},
		{
			role: "subagent",
			timestamp: 5,
			runs: [
				{
					agent: "analysis",
					childSessionId: "child",
					status: "done",
					task: "核对资料",
					verdict: "pass",
					checksRun: [{ name: "private", status: "passed" }],
					artifacts: [{ path: "private" }],
					sessionFile: "private",
				},
			],
		},
	]);
	expect(rows).toHaveLength(2);
	expect(rows[0]?.processSteps?.slice(0, 2)).toEqual(recallSteps(recall));
	expect(rows[0]?.processSteps?.at(-1)).toMatchObject({ id: "t", status: "error" });
	expect(rows[1]?.subagentHandoff).toMatchObject({
		childSessionId: "child",
		task: "核对资料",
		verdict: "pass",
		checkCount: 1,
		artifactCount: 1,
	});
	expect(JSON.stringify(rows)).not.toContain("private");
});
it("updates one tool id across lifecycle states", () => {
	expect(toolStep("a", "read", "running").id).toBe(toolStep("a", "read", "done").id);
});
it("rejects missing workspaces and unselected paths", async () => {
	await expect(requireDirectory(ctx, join(tmpdir(), "missing-s34-workspace"))).rejects.toMatchObject({
		code: "WORKSPACE_UNAVAILABLE",
	});
	await expect(conversationFiles(ctx).validate(["unselected"])).rejects.toMatchObject({
		code: "ATTACHMENT_UNREADABLE",
	});
});
