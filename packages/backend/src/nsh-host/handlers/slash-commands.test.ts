import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { NshHostContext } from "../types";
import { createSessionHandlers } from "./sessions";

async function makeSlashFixture(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const rawRoot = await mkdtemp(join(tmpdir(), "drone-slash-"));
	onTestFinished(() => rm(rawRoot, { recursive: true, force: true }));
	const root = await realpath(rawRoot);
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });

	const listSlashCommands = vi.fn(async () => [
		{ name: "compact", description: "Compress session context", source: "builtin" as const, supported: true },
		{
			name: "skill:capability-request",
			description: "Acquire capability",
			source: "skill" as const,
			supported: true,
		},
		{ name: "bot", description: "Switch bot", source: "extension" as const, supported: true },
		{ name: "daily-brief", description: "Daily brief prompt", source: "template" as const, supported: true },
	]);
	const listSlashCommandsForCwd = vi.fn(async () => [
		{
			name: "skill:bio-study-design",
			description: "Bio study design",
			source: "skill" as const,
			supported: true,
		},
	]);
	const promptSpy = vi.fn(async () => ({ kind: "command", assistantMessageId: "cmd-msg-1" }));
	const emitted: unknown[] = [];
	const sessions = {
		listAllSessions: async () => [
			{
				sessionId: "s1",
				cwd,
				name: "Research",
				botId: "main",
				createdAt: 1,
				modifiedAt: 1,
				active: true,
				readOnly: false,
			},
		],
		listActiveSessionRuntime: () => [{ sessionId: "s1", streaming: false }],
		listArchivedSessionIds: async () => [],
		listSlashCommands,
		listSlashCommandsForCwd,
		prompt: promptSpy,
	} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>;

	const ctx: NshHostContext = {
		backend: { sessions },
		agentDir,
		defaultCwd: cwd,
		messageIds: new Map<string, string>(),
		workspaceRoots: new Set([cwd]),
		emitEvent: (ev) => emitted.push(ev),
	};
	return { cwd, ctx, emitted, listSlashCommands, listSlashCommandsForCwd };
}

it("lists real slash commands for active session or cwd, merges builtins, and closes local command streams cleanly", async ({
	onTestFinished,
}) => {
	const { cwd, ctx, emitted, listSlashCommands, listSlashCommandsForCwd } =
		await makeSlashFixture(onTestFinished);
	const handlers = createSessionHandlers(ctx);

	const activeCmds = (await handlers["sessions.listSlashCommands"]?.("s1")) as Array<{
		name: string;
		source: string;
	}>;
	expect(listSlashCommands).toHaveBeenCalledWith("s1");
	expect(activeCmds.map((c) => c.name)).toEqual(
		expect.arrayContaining([
			"compact",
			"reload",
			"bot",
			"swarm",
			"mcp",
			"name",
			"skill:capability-request",
			"daily-brief",
		]),
	);
	const names = activeCmds.map((c) => c.name);
	expect(names.indexOf("swarm")).toBe(names.indexOf("bot") + 1);
	expect(activeCmds.find((c) => c.name === "swarm")).toEqual({
		name: "swarm",
		description: "发起多 Bot 科研协作（研究工单账本）",
		source: "builtin",
		argumentHint: "<研究目标 | status | recover | handoff | budget +2m>",
	});
	expect(activeCmds.find((c) => c.name === "daily-brief")?.source).toBe("prompt");
	expect(activeCmds.filter((c) => c.name === "compact")).toHaveLength(1);

	const cwdCmds = (await handlers["sessions.listSlashCommands"]?.("inactive-id", cwd)) as Array<{
		name: string;
	}>;
	expect(listSlashCommandsForCwd).toHaveBeenCalledWith(cwd);
	expect(cwdCmds.map((c) => c.name)).toContain("skill:bio-study-design");
	expect(cwdCmds.map((c) => c.name)).toContain("swarm");

	const res = await handlers["sessions.send"]?.("s1", "/compact");
	expect(res).toEqual({ messageId: "cmd-msg-1" });
	expect(emitted).toContainEqual({
		type: "stream_delta",
		sessionId: "s1",
		messageId: "cmd-msg-1",
		delta: "已执行 /compact",
		done: true,
	});
});

it("deduplicates /swarm when extension registers swarm command", async ({ onTestFinished }) => {
	const { ctx, listSlashCommands } = await makeSlashFixture(onTestFinished);
	listSlashCommands.mockResolvedValueOnce([
		{
			name: "swarm",
			description: "Extension swarm coordinator",
			source: "extension" as const,
			supported: true,
		},
	]);
	const handlers = createSessionHandlers(ctx);
	const cmds = (await handlers["sessions.listSlashCommands"]?.("s1")) as Array<{
		name: string;
		source: string;
		description: string;
		argumentHint?: string;
	}>;
	const swarmCmds = cmds.filter((c) => c.name === "swarm");
	expect(swarmCmds).toHaveLength(1);
	expect(swarmCmds[0]).toEqual({
		name: "swarm",
		description: "Extension swarm coordinator",
		source: "extension",
		argumentHint: "<研究目标 | status | recover | handoff | budget +2m>",
	});
});
