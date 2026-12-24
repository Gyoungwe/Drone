import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { createProjectRoster } from "../../project/project-roster";
import type { MemoryItem, NshHostContext, RpcHandler } from "../types";
import { createMemoryHandlers } from "./memory";

function invoke(handlers: Record<string, RpcHandler>, name: string, ...args: unknown[]) {
	const fn = handlers[name];
	if (!fn) throw new Error(`Missing handler: ${name}`);
	return fn(...args);
}

function buildTestEntries(projectA: string, projectB: string) {
	return new Map<string, Array<Record<string, unknown>>>([
		[
			projectA,
			[
				{
					ref: { kind: "file", layer: "project", file: "auto-mixed.md" },
					layer: "project",
					title: "改稿偏好",
					body: [
						"改稿时保留原文占位符。",
						'cd "/Users/alice/旌蛉文章" && python3 scripts/run.py --force',
						'[task_failure_context: host observations {"exitCode": 1, "errors": ["boom"]}]',
					].join("\n"),
					editedByUser: false,
					updatedAt: 100,
				},
				{
					ref: { kind: "file", layer: "project", file: "auto-noise-only.md" },
					layer: "project",
					title: "纯命令残留",
					body: 'bash -lc "python3 /tmp/run.py"\n[task_progress_context: {"step": 1}]',
					editedByUser: false,
					updatedAt: 101,
				},
				{
					ref: { kind: "file", layer: "project", file: "user-edited.md" },
					layer: "project",
					title: "用户手写命令备忘",
					body: 'cd "/Users/alice/project-a" && python3 check.py\n[task_failure_context: kept]',
					editedByUser: true,
					updatedAt: 102,
				},
			],
		],
		[
			projectB,
			[
				{
					ref: { kind: "file", layer: "project", file: "other-project.md" },
					layer: "project",
					title: "旌蛉文章汇总卡",
					body: 'cd "/Users/alice/旌蛉文章" && python3 fig.py',
					editedByUser: false,
					updatedAt: 103,
				},
			],
		],
	]);
}

it("P2-2: isolates project memories by cwd, strips raw shell and task_failure_context, preserves editedByUser, and falls back on noise-only cards", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "mem-iso-")));
	const agentDir = join(root, "agent");
	const projectA = join(root, "project-a");
	const projectB = join(root, "project-b");
	await mkdir(agentDir, { recursive: true });
	await mkdir(projectA, { recursive: true });
	await mkdir(projectB, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	const roster = createProjectRoster({ agentDir, listSessionCwds: async () => [] });
	await roster.add(projectB);

	const rawEntriesByCwd = buildTestEntries(projectA, projectB);
	const ctx: NshHostContext = {
		backend: {
			memory: {
				entries: async (cwd: string) => ({ project: rawEntriesByCwd.get(cwd) ?? [], global: [] }),
			} as unknown as NonNullable<NshHostContext["backend"]["memory"]>,
		},
		agentDir,
		defaultCwd: projectA,
		workspaceRoots: new Set([projectA]),
		emitEvent: () => undefined,
	};

	const handlers = createMemoryHandlers(ctx);
	const currentOnly = (await invoke(handlers, "memory.list", undefined, projectA)) as MemoryItem[];
	expect(currentOnly.map((m) => m.title)).toEqual(["改稿偏好", "纯命令残留", "用户手写命令备忘"]);
	expect(currentOnly.find((m) => m.title === "改稿偏好")?.content).toBe("改稿时保留原文占位符。");
	expect(currentOnly.find((m) => m.title === "纯命令残留")?.content).toBe("（已省略原始命令与宿主诊断信息）");
	expect(currentOnly.find((m) => m.title === "用户手写命令备忘")?.content).toBe(
		'cd "/Users/alice/project-a" && python3 check.py\n[task_failure_context: kept]',
	);

	// Default list (without "*") stays scoped to defaultCwd (projectA) and never leaks projectB.
	const defaultList = (await invoke(handlers, "memory.list")) as MemoryItem[];
	expect(defaultList.some((m) => m.title === "旌蛉文章汇总卡")).toBe(false);

	// Explicit "*" returns cross-project memories for the global memory manager (still sanitized).
	const crossProject = (await invoke(handlers, "memory.list", undefined, "*")) as MemoryItem[];
	const foreignCard = crossProject.find((m) => m.title === "旌蛉文章汇总卡");
	expect(foreignCard).toBeDefined();
	expect(foreignCard?.content).toBe("（已省略原始命令与宿主诊断信息）");
});
