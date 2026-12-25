import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createProjectRoster } from "../../project/project-roster";
import type { MemoryItem, NshHostContext, RpcHandler } from "../types";
import { createMemoryHandlers } from "./memory";
import { ProposalResolutionIdempotency, resolveMemoryProposal } from "./memory-proposal-resolve";

interface FakeEntry {
	ref: { kind: "file"; layer: "project" | "global"; file: string };
	layer: "project" | "global";
	title: string;
	body: string;
	updatedAt: number;
}

function invoke(handlers: Record<string, RpcHandler>, name: string, ...args: unknown[]) {
	const fn = handlers[name];
	if (!fn) throw new Error(`Missing handler: ${name}`);
	return fn(...args);
}

function createInitialStores(projectA: string) {
	const projectStore = new Map<string, Map<string, FakeEntry>>([
		[
			projectA,
			new Map([
				[
					"proj-1.md",
					{
						ref: { kind: "file", layer: "project", file: "proj-1.md" },
						layer: "project",
						title: "Project A Secret",
						body: "Only for project A.",
						updatedAt: 10,
					},
				],
			]),
		],
	]);
	const globalStore = new Map<string, FakeEntry>(
		[1, 2, 3, 4].map((n) => [
			`global-${n}.md`,
			{
				ref: { kind: "file", layer: "global", file: `global-${n}.md` },
				layer: "global",
				title: `Global Memory ${n}`,
				body: `Global body ${n}`,
				updatedAt: 100 + n,
			},
		]),
	);
	return { projectStore, globalStore };
}

function createFakeMemoryPort(projectA: string) {
	const { projectStore, globalStore } = createInitialStores(projectA);
	let seq = 4;
	const entriesSpy = vi.fn(async (cwd: string | null) => ({
		project: cwd ? [...(projectStore.get(cwd)?.values() ?? [])] : null,
		global: [...globalStore.values()],
	}));
	const createSpy = vi.fn(
		async (cwd: string | null, input: { layer: "project" | "global"; title: string; body: string }) => {
			seq += 1;
			const ref = { kind: "file" as const, layer: input.layer, file: `m-${seq}.md` };
			const entry: FakeEntry = {
				ref,
				layer: input.layer,
				title: input.title,
				body: input.body,
				updatedAt: Date.now(),
			};
			if (input.layer === "global") globalStore.set(ref.file, entry);
			else if (cwd) {
				const map = projectStore.get(cwd) ?? new Map<string, FakeEntry>();
				map.set(ref.file, entry);
				projectStore.set(cwd, map);
			}
			return { ref };
		},
	);
	const deleteSpy = vi.fn(async (cwd: string | null, ref: { layer: "project" | "global"; file: string }) => {
		if (ref.layer === "global") globalStore.delete(ref.file);
		else if (cwd) projectStore.get(cwd)?.delete(ref.file);
		return { removed: true };
	});
	const port = {
		entries: entriesSpy,
		create: createSpy,
		edit: async () => ({}),
		delete: deleteSpy,
	} as unknown as NonNullable<NshHostContext["backend"]["memory"]>;
	return { port, entriesSpy, createSpy, deleteSpy };
}

async function createPackagedFixture(options: { registerProject?: boolean } = {}) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "mem-packaged-")));
	const agentDir = join(root, "agent");
	const projectA = join(root, "project-a");
	const outsider = join(root, "outsider");
	const symlinkEscape = join(projectA, "escape-link");
	await mkdir(agentDir, { recursive: true });
	await mkdir(projectA, { recursive: true });
	await mkdir(outsider, { recursive: true });
	await symlink(outsider, symlinkEscape);
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	if (options.registerProject !== false) {
		const roster = createProjectRoster({ agentDir, listSessionCwds: async () => [] });
		await roster.add(projectA);
	}

	const { port, entriesSpy, createSpy, deleteSpy } = createFakeMemoryPort(projectA);
	const home = homedir();
	const ctx: NshHostContext = {
		backend: { memory: port },
		agentDir,
		defaultCwd: home,
		workspaceRoots: new Set([home]),
		emitEvent: () => undefined,
	};

	return { ctx, home, projectA, outsider, symlinkEscape, entriesSpy, createSpy, deleteSpy };
}

it("I613-F1: lists, upserts, removes, and resolves global memories when packaged defaultCwd is homedir()", async () => {
	const { ctx, projectA, entriesSpy, createSpy, deleteSpy } = await createPackagedFixture();
	const handlers = createMemoryHandlers(ctx);

	const globalList = (await invoke(handlers, "memory.list", "global")) as MemoryItem[];
	expect(globalList).toHaveLength(4);
	expect(globalList.every((m) => m.scope === "global")).toBe(true);
	expect(entriesSpy).toHaveBeenLastCalledWith(null);

	const wildcardGlobal = (await invoke(handlers, "memory.list", "global", "*")) as MemoryItem[];
	expect(wildcardGlobal).toHaveLength(4);

	// scope="all" / undefined with protected defaultCwd degrades safely to global-only (never leaks projectA).
	for (const scopeArg of [undefined, "all"]) {
		const allList = (await invoke(handlers, "memory.list", scopeArg)) as MemoryItem[];
		expect(allList).toHaveLength(4);
		expect(allList.some((m) => m.scope === "project")).toBe(false);
		expect(allList.some((m) => m.title === "Project A Secret")).toBe(false);
	}

	// Explicit registered project path still works normally.
	const projectAList = (await invoke(handlers, "memory.list", "project", projectA)) as MemoryItem[];
	expect(projectAList.map((m) => m.title)).toEqual(["Project A Secret"]);

	// Global upsert and remove without explicit projectCwd succeed under packaged defaultCwd=homedir().
	const created = (await invoke(handlers, "memory.upsert", {
		scope: "global",
		title: "Global New Rule",
		content: "Keep figures vector-ready.",
	})) as MemoryItem;
	expect(created).toMatchObject({ scope: "global", title: "Global New Rule" });
	expect(createSpy).toHaveBeenCalledWith(null, expect.objectContaining({ layer: "global" }));

	await invoke(handlers, "memory.remove", created.id);
	expect(deleteSpy).toHaveBeenCalledWith(null, expect.objectContaining({ layer: "global" }));

	// Accepting a global proposal with no projectCwd also succeeds under packaged defaultCwd=homedir().
	ctx.backend.decisionFeedback = {
		listPendingMemoryProposals: () => [
			{
				traceId: "tr-packaged-global",
				sessionId: "sess-g",
				cwd: "",
				worthMemory: true,
				worthVault: false,
				createdAt: 1,
				suggestedTitle: "Packaged Global Proposal",
				suggestedContent: "Always use SI units.",
			},
		],
		resolveDecisionOutcome: vi.fn(async () => true),
	};
	const accepted = (await invoke(
		handlers,
		"memory.resolveProposal",
		"tr-packaged-global",
		"accept_global",
	)) as MemoryItem;
	expect(accepted).toMatchObject({ scope: "global", title: "Packaged Global Proposal" });
});

it("I613-F1: wildcard list with zero registered projects under packaged homedir() returns global memories safely", async () => {
	const { ctx } = await createPackagedFixture({ registerProject: false });
	const handlers = createMemoryHandlers(ctx);

	const allWildcard = (await invoke(handlers, "memory.list", undefined, "*")) as MemoryItem[];
	expect(allWildcard).toHaveLength(4);
	expect(allWildcard.every((m) => m.scope === "global")).toBe(true);

	const projWildcard = (await invoke(handlers, "memory.list", "project", "*")) as MemoryItem[];
	expect(projWildcard).toEqual([]);
});

it("I613-F1 fail-closed: rejects protected defaultCwd for project scope and rejects illegal explicit projectCwd in any scope", async () => {
	const { ctx, home, projectA, outsider, symlinkEscape } = await createPackagedFixture();
	const handlers = createMemoryHandlers(ctx);

	// scope="project", "all", or omitted without explicit projectCwd when defaultCwd=homedir() must fail closed on write/project read.
	await expect(invoke(handlers, "memory.list", "project")).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	for (const writeScope of ["project", "all", undefined] as const) {
		await expect(
			invoke(handlers, "memory.upsert", { scope: writeScope, title: "Blocked", content: "No cwd" }),
		).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
	}
	await expect(invoke(handlers, "memory.remove", "file:project:proj-1.md")).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});

	const invalidPaths = [
		"",
		"   ",
		"../escape",
		"relative/sub",
		`${projectA}/bad\0dir`,
		`${projectA}\n`,
		`${projectA}/sub\x07dir`,
		"\n*\n",
	];
	const outsidePaths = ["/", home, "~", "~/i613-unregistered-sub", outsider, symlinkEscape];

	for (const scope of ["global", "project", "all", undefined] as const) {
		for (const bad of invalidPaths) {
			await expect(invoke(handlers, "memory.list", scope, bad)).rejects.toMatchObject({
				code: "INVALID_PATH",
			});
		}
		for (const escaped of outsidePaths) {
			await expect(invoke(handlers, "memory.list", scope, escaped)).rejects.toMatchObject({
				code: "PATH_OUTSIDE_WORKSPACE",
			});
		}
		await expect(invoke(handlers, "memory.list", scope, ctx.agentDir)).rejects.toMatchObject({
			code: "PRIVATE_PATH",
		});
	}

	for (const scope of ["global", "project"] as const) {
		for (const bad of invalidPaths) {
			await expect(
				invoke(handlers, "memory.upsert", { scope, projectCwd: bad, title: "Bad", content: "Body" }),
			).rejects.toMatchObject({ code: "INVALID_PATH" });
			await expect(invoke(handlers, "memory.remove", `file:${scope}:m-1.md`, bad)).rejects.toMatchObject({
				code: "INVALID_PATH",
			});
		}
		for (const escaped of outsidePaths) {
			await expect(
				invoke(handlers, "memory.upsert", { scope, projectCwd: escaped, title: "Bad", content: "Body" }),
			).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
			await expect(invoke(handlers, "memory.remove", `file:${scope}:m-1.md`, escaped)).rejects.toMatchObject({
				code: "PATH_OUTSIDE_WORKSPACE",
			});
		}
	}
});

it("I613-F1 adversarial: preserves global list when wildcard root fails and enforces proposal resolve boundaries", async () => {
	const { ctx, home, projectA, outsider, entriesSpy } = await createPackagedFixture();
	entriesSpy.mockImplementationOnce(async (cwd: string | null) => {
		if (cwd === projectA) throw new Error("corrupt project dir");
		return { project: null, global: [] };
	});
	const handlers = createMemoryHandlers(ctx);
	const recovered = (await invoke(handlers, "memory.list", "all", "*")) as MemoryItem[];
	expect(recovered).toHaveLength(4);
	expect(recovered.every((m) => m.scope === "global")).toBe(true);

	ctx.backend.decisionFeedback = {
		listPendingMemoryProposals: () => [
			{
				traceId: "tr-adv-1",
				sessionId: "sess-g",
				cwd: home,
				worthMemory: true,
				worthVault: false,
				createdAt: 1,
				suggestedTitle: "Adversarial Proposal",
				suggestedContent: "Body",
			},
		],
		resolveDecisionOutcome: vi.fn(async () => true),
	};
	for (const [badCwd, code] of [
		["", "INVALID_PATH"],
		["   ", "INVALID_PATH"],
		[`${projectA}\n`, "INVALID_PATH"],
		[home, "PATH_OUTSIDE_WORKSPACE"],
		[outsider, "PATH_OUTSIDE_WORKSPACE"],
	] as const) {
		await expect(
			invoke(handlers, "memory.resolveProposal", "tr-adv-1", "accept_global", { projectCwd: badCwd }),
		).rejects.toMatchObject({ code });
	}
	await expect(
		invoke(handlers, "memory.resolveProposal", "tr-adv-1", "accept_project"),
	).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });

	// Non-NshHostError from resolveMemoryCwd must not be swallowed during accept_global fallback.
	await expect(
		resolveMemoryProposal(
			ctx,
			{
				encodeRefId: () => "file:global:x.md",
				resolveMemoryCwd: async () => {
					throw new Error("unexpected fs failure");
				},
				listFromSingleCwd: async () => [],
				upsert: async () => {
					throw new Error("should not reach upsert");
				},
			},
			new ProposalResolutionIdempotency(),
			"tr-adv-1",
			"accept_global",
			undefined,
		),
	).rejects.toThrow("unexpected fs failure");

	// JSON null projectCwd behaves like omitted without throwing TypeError.
	const accepted = (await invoke(handlers, "memory.resolveProposal", "tr-adv-1", "accept_global", {
		projectCwd: null,
	})) as MemoryItem;
	expect(accepted).toMatchObject({ scope: "global", title: "Adversarial Proposal" });
});
