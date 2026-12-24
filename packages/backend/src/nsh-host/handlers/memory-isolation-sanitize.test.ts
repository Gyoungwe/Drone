import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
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

async function buildAdversarialFixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "mem-iso-adv-")));
	const agentDir = join(root, "agent");
	const projectA = join(root, "project-a");
	const projectASecret = join(root, "project-a-secret");
	const outsideLink = join(projectA, "escape-link");
	await mkdir(agentDir, { recursive: true });
	await mkdir(projectA, { recursive: true });
	await mkdir(projectASecret, { recursive: true });
	await symlink(projectASecret, outsideLink);
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	const projectEntries = [
		{
			ref: { kind: "file", layer: "project", file: "u.md" },
			layer: "project",
			title: "User edited legacy flag",
			body: 'cd "/Users/alice/project-a" && python3 check.py',
			editedByUser: false,
			userEdited: true,
			updatedAt: 200,
		},
	];
	const globalEntries = [
		{
			ref: { kind: "file", layer: "global", file: "g.md" },
			layer: "global",
			title: "Global rule",
			body: "Always keep 600 DPI.",
			updatedAt: 201,
		},
	];
	const ctx: NshHostContext = {
		backend: {
			memory: {
				entries: async (cwd: string | null) => ({
					project: cwd === projectA ? projectEntries : [],
					global: globalEntries,
				}),
			} as unknown as NonNullable<NshHostContext["backend"]["memory"]>,
		},
		agentDir,
		defaultCwd: projectA,
		workspaceRoots: new Set([projectA]),
		emitEvent: () => undefined,
	};
	return { root, projectA, projectASecret, outsideLink, ctx };
}

it("P2-2 adversarial: blocks traversal/relative/root/symlink escapes in memory.list", async () => {
	const { projectA, projectASecret, outsideLink, ctx } = await buildAdversarialFixture();
	const handlers = createMemoryHandlers(ctx);

	for (const bad of ["   ", ".", "../project-a-secret"]) {
		await expect(invoke(handlers, "memory.list", "project", bad)).rejects.toMatchObject({
			code: "INVALID_PATH",
		});
	}
	for (const escaped of [`${projectA}/../project-a-secret`, projectASecret, "/", outsideLink]) {
		await expect(invoke(handlers, "memory.list", "project", escaped)).rejects.toMatchObject({
			code: "PATH_OUTSIDE_WORKSPACE",
		});
	}
});

it("P2-2 adversarial: handles trailing slash, macOS case, unset defaultCwd, and userEdited fallback", async () => {
	const { root, projectA, ctx } = await buildAdversarialFixture();
	const handlers = createMemoryHandlers(ctx);

	const withSlash = (await invoke(handlers, "memory.list", "project", `${projectA}/`)) as MemoryItem[];
	expect(withSlash).toHaveLength(1);
	expect(withSlash[0]?.content).toBe('cd "/Users/alice/project-a" && python3 check.py');

	if (process.platform === "darwin") {
		const upperRes = (await invoke(
			handlers,
			"memory.list",
			"project",
			join(root, "PROJECT-A"),
		)) as MemoryItem[];
		expect(upperRes).toHaveLength(1);
	}

	const emptyCwdHandlers = createMemoryHandlers({ ...ctx, defaultCwd: "" });
	expect(await invoke(emptyCwdHandlers, "memory.list", "project")).toEqual([]);
	expect(
		((await invoke(emptyCwdHandlers, "memory.list", "global")) as MemoryItem[]).map((m) => m.title),
	).toEqual(["Global rule"]);
	expect(((await invoke(emptyCwdHandlers, "memory.list")) as MemoryItem[]).map((m) => m.title)).toEqual([
		"Global rule",
	]);

	// Carbon R1: protected root "/" in defaultCwd / workspaceRoots must never grant access to arbitrary paths.
	const rootCtx: NshHostContext = {
		...ctx,
		defaultCwd: "/",
		workspaceRoots: new Set(["/"]),
	};
	const rootHandlers = createMemoryHandlers(rootCtx);
	await expect(invoke(rootHandlers, "memory.list", "project", "/tmp")).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
});
