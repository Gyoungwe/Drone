import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createProjectRoster } from "../../project/project-roster";
import type { MemoryItem, MemoryProposal, NshHostContext, RpcHandler } from "../types";
import { createMemoryHandlers } from "./memory";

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

async function createMemoryFixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "mem-host-")));
	const agentDir = join(root, "agent");
	const projectA = join(root, "project-a");
	const projectB = join(root, "project-b");
	const outsider = join(root, "outsider");
	await mkdir(agentDir, { recursive: true });
	await mkdir(projectA, { recursive: true });
	await mkdir(projectB, { recursive: true });
	await mkdir(outsider, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	const roster = createProjectRoster({ agentDir, listSessionCwds: async () => [] });
	await roster.add(projectB);

	const projectStore = new Map<string, Map<string, FakeEntry>>();
	const globalStore = new Map<string, FakeEntry>();
	let seq = 0;

	const getProjectMap = (cwd: string) => {
		let map = projectStore.get(cwd);
		if (!map) {
			map = new Map();
			projectStore.set(cwd, map);
		}
		return map;
	};

	const deleteSpy = vi.fn(async (cwd: string, ref: { layer: "project" | "global"; file: string }) => {
		if (ref.layer === "global") globalStore.delete(ref.file);
		else getProjectMap(cwd).delete(ref.file);
		return { removed: true };
	});

	const memoryPort = {
		entries: async (cwd: string) => ({
			project: [...getProjectMap(cwd).values()],
			global: [...globalStore.values()],
		}),
		create: async (cwd: string, input: { layer: "project" | "global"; title: string; body: string }) => {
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
			else getProjectMap(cwd).set(ref.file, entry);
			return { ref };
		},
		edit: async (
			cwd: string,
			ref: { layer: "project" | "global"; file: string },
			patch: { title: string; body: string },
		) => {
			const map = ref.layer === "global" ? globalStore : getProjectMap(cwd);
			const prev = map.get(ref.file);
			if (prev) map.set(ref.file, { ...prev, title: patch.title, body: patch.body, updatedAt: Date.now() });
		},
		delete: deleteSpy,
	};

	const ctx: NshHostContext = {
		backend: { memory: memoryPort as unknown as NonNullable<NshHostContext["backend"]["memory"]> },
		agentDir,
		defaultCwd: projectA,
		workspaceRoots: new Set([projectA]),
		emitEvent: () => undefined,
	};

	return { ctx, projectA, projectB, outsider, deleteSpy };
}

it("lists, upserts, and deletes memories across multiple registered projects while blocking outsiders", async () => {
	const { ctx, projectA, projectB, outsider, deleteSpy } = await createMemoryFixture();
	const handlers = createMemoryHandlers(ctx);

	const aItem = (await invoke(handlers, "memory.upsert", {
		scope: "project",
		projectCwd: projectA,
		title: "Project A Rule",
		content: "Use scVI",
	})) as MemoryItem;
	const bItem = (await invoke(handlers, "memory.upsert", {
		scope: "project",
		projectCwd: projectB,
		title: "Project B Rule",
		content: "Use Harmony",
	})) as MemoryItem;
	const gItem = (await invoke(handlers, "memory.upsert", {
		scope: "global",
		title: "Global Preference",
		content: "Always report FDR",
	})) as MemoryItem;

	const all = (await invoke(handlers, "memory.list")) as MemoryItem[];
	expect(all).toHaveLength(3);
	expect(all).toContainEqual(expect.objectContaining({ id: aItem.id, projectCwd: projectA }));
	expect(all).toContainEqual(expect.objectContaining({ id: bItem.id, projectCwd: projectB }));
	expect(all.filter((i) => i.scope === "global")).toHaveLength(1);

	const bOnly = (await invoke(handlers, "memory.list", "project", projectB)) as MemoryItem[];
	expect(bOnly.map((i) => i.id)).toEqual([bItem.id]);

	await invoke(handlers, "memory.remove", bItem.id, projectB);
	expect(deleteSpy).toHaveBeenCalledWith(projectB, {
		kind: "file",
		layer: "project",
		file: expect.any(String),
	});
	expect(await invoke(handlers, "memory.list", "project", projectB)).toEqual([]);
	expect(((await invoke(handlers, "memory.list", "global")) as MemoryItem[]).map((i) => i.id)).toEqual([
		gItem.id,
	]);

	await expect(invoke(handlers, "memory.list", "project", outsider)).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	await expect(invoke(handlers, "memory.remove", aItem.id, outsider)).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
});

it("enriches proposals with session title, dynamic scope, cached summary polishing, and validates resolveProposal projectCwd", async () => {
	const { ctx, projectB } = await createMemoryFixture();
	const resolveDecisionOutcome = vi.fn(async () => true);
	const longBody =
		"Line 1: We ran scVI integration with n_latent=30 across 4 lung-gut datasets.\nLine 2: Rare tuft cell preservation requires dispersion='gene-batch' and min_cells=5.";
	const completeSummary = vi.fn(
		async () => "scVI 整合采用 n_latent=30 与 dispersion='gene-batch' 以保留稀有亚群。",
	);

	ctx.backend.sessions = {
		listAllSessions: async () => [
			{ sessionId: "sess-1", name: "肺肠轴单细胞整合", cwd: projectB },
			{ sessionId: "sess-2", name: "全局写作习惯", cwd: "" },
		],
	} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>;
	ctx.backend.decisionFeedback = {
		listPendingMemoryProposals: () => [
			{
				traceId: "tr-1",
				sessionId: "sess-1",
				cwd: projectB,
				worthMemory: true,
				worthVault: false,
				createdAt: 1,
				suggestedTitle: "scVI 保真参数",
				suggestedContent: longBody,
			},
			{
				traceId: "tr-2",
				sessionId: "sess-2",
				cwd: "",
				worthMemory: true,
				worthVault: false,
				createdAt: 2,
				suggestedTitle: "全局统计报告偏好",
				suggestedContent: "Always include exact p-values and effect sizes.",
			},
		],
		resolveDecisionOutcome,
	};
	ctx.backend.completeSummary = completeSummary;

	const handlers = createMemoryHandlers(ctx);
	const first = (await invoke(handlers, "memory.listProposals")) as MemoryProposal[];
	expect(first).toHaveLength(2);
	expect(first[0]).toMatchObject({
		id: "tr-1",
		sourceSessionTitle: "肺肠轴单细胞整合",
		suggestedScope: "project",
		summary: "scVI 整合采用 n_latent=30 与 dispersion='gene-batch' 以保留稀有亚群。",
	});
	expect(first[1]).toMatchObject({
		id: "tr-2",
		sourceSessionTitle: "全局写作习惯",
		suggestedScope: "global",
		summary: "Always include exact p-values and effect sizes.",
	});
	expect(completeSummary).toHaveBeenCalledTimes(1);

	await invoke(handlers, "memory.listProposals");
	expect(completeSummary).toHaveBeenCalledTimes(1);

	await expect(
		invoke(handlers, "memory.resolveProposal", "tr-1", "accept_project", { projectCwd: "" }),
	).rejects.toMatchObject({ code: "INVALID_PATH" });

	const accepted = (await invoke(handlers, "memory.resolveProposal", "tr-1", "accept_project", {
		projectCwd: projectB,
	})) as MemoryItem;
	expect(accepted).toMatchObject({ scope: "project", projectCwd: projectB, title: "scVI 保真参数" });
	expect(resolveDecisionOutcome).toHaveBeenCalledWith("memory-write-gate.v1", "tr-1", {
		userAction: "accepted",
	});
});

it("accepts a global proposal even when its source cwd is empty", async () => {
	const { ctx } = await createMemoryFixture();
	const resolveDecisionOutcome = vi.fn(async () => true);
	ctx.backend.decisionFeedback = {
		listPendingMemoryProposals: () => [
			{
				traceId: "tr-global-empty",
				sessionId: "sess-g",
				cwd: "",
				worthMemory: true,
				worthVault: false,
				createdAt: 1,
				suggestedTitle: "全局统计报告偏好",
				suggestedContent: "Always include exact p-values and effect sizes.",
			},
		],
		resolveDecisionOutcome,
	};
	const handlers = createMemoryHandlers(ctx);
	const acceptedGlobal = (await invoke(
		handlers,
		"memory.resolveProposal",
		"tr-global-empty",
		"accept_global",
	)) as MemoryItem;
	expect(acceptedGlobal).toMatchObject({ scope: "global", title: "全局统计报告偏好" });
	expect(resolveDecisionOutcome).toHaveBeenCalledWith("memory-write-gate.v1", "tr-global-empty", {
		userAction: "accepted",
	});
});

it("blocks empty and PRIVATE_PATH projectCwd across memory RPCs", async () => {
	const { ctx, projectA, outsider } = await createMemoryFixture();
	const handlers = createMemoryHandlers(ctx);

	await expect(invoke(handlers, "memory.list", "project", "")).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	await expect(invoke(handlers, "memory.list", "project", ctx.agentDir)).rejects.toMatchObject({
		code: "PRIVATE_PATH",
	});
	await expect(
		invoke(handlers, "memory.upsert", { scope: "project", projectCwd: "", title: "T", content: "C" }),
	).rejects.toMatchObject({ code: "INVALID_PATH" });
	await expect(
		invoke(handlers, "memory.upsert", {
			scope: "project",
			projectCwd: ctx.agentDir,
			title: "T",
			content: "C",
		}),
	).rejects.toMatchObject({ code: "PRIVATE_PATH" });
	await expect(invoke(handlers, "memory.remove", "file:project:m-1.md", "")).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	await expect(invoke(handlers, "memory.remove", "file:project:m-1.md", ctx.agentDir)).rejects.toMatchObject({
		code: "PRIVATE_PATH",
	});
	await expect(invoke(handlers, "memory.remove", "obs:project:", projectA)).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(invoke(handlers, "memory.remove", "obs:project:-1", projectA)).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});

	ctx.backend.decisionFeedback = {
		listPendingMemoryProposals: () => [
			{
				traceId: "tr-priv",
				sessionId: "sess-x",
				cwd: projectA,
				worthMemory: true,
				worthVault: false,
				createdAt: 1,
				suggestedTitle: "Guard",
				suggestedContent: "Body",
			},
		],
		resolveDecisionOutcome: vi.fn(async () => true),
	};
	await expect(
		invoke(handlers, "memory.resolveProposal", "tr-priv", "accept_global", { projectCwd: outsider }),
	).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
	await expect(
		invoke(handlers, "memory.resolveProposal", "tr-priv", "accept_global", { projectCwd: ctx.agentDir }),
	).rejects.toMatchObject({ code: "PRIVATE_PATH" });
});

it("safely degrades completeSummary throws without secret leaks and bounds summaryCache size", async () => {
	const { ctx, projectA } = await createMemoryFixture();
	const handlers = createMemoryHandlers(ctx);
	const rawBody = "Line 1: keep raw content intact.\nLine 2: do not leak upstream API exception strings.";
	const baseProposal = {
		traceId: "tr-sync-err",
		sessionId: "sess-x",
		cwd: projectA,
		worthMemory: true,
		worthVault: false,
		createdAt: 1,
		suggestedTitle: "Sync err",
		suggestedContent: rawBody,
	};
	let currentProposal = baseProposal;
	ctx.backend.decisionFeedback = {
		listPendingMemoryProposals: () => [currentProposal],
		resolveDecisionOutcome: vi.fn(async () => true),
	};
	ctx.backend.completeSummary = () => {
		throw new Error("upstream secret=sk-sensitive-token-999");
	};
	const degraded = (await invoke(handlers, "memory.listProposals")) as MemoryProposal[];
	expect(degraded).toHaveLength(1);
	expect(degraded[0]?.summary).toBe(rawBody);
	expect(JSON.stringify(degraded)).not.toContain("sk-sensitive-token-999");

	let summaryCalls = 0;
	ctx.backend.completeSummary = async (_prompt, text) => {
		summaryCalls += 1;
		return `summary-${summaryCalls}:${text.slice(0, 12)}`;
	};
	for (let i = 0; i < 260; i += 1) {
		currentProposal = {
			...baseProposal,
			traceId: `tr-cap-${i}`,
			suggestedContent: `Line 1: proposal ${i}\nLine 2: details for bounded cache eviction check`,
		};
		await invoke(handlers, "memory.listProposals");
	}
	expect(summaryCalls).toBe(260);
	currentProposal = {
		...baseProposal,
		traceId: "tr-cap-0",
		suggestedContent: "Line 1: proposal 0\nLine 2: details for bounded cache eviction check",
	};
	await invoke(handlers, "memory.listProposals");
	expect(summaryCalls).toBe(261);
});
