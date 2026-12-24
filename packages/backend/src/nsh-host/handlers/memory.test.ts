import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { PiCoreLibraryLoader } from "../../extensions/pi-core-library";
import { createProjectRoster } from "../../project/project-roster";
import { createMemoryServicePort } from "../../services/memory-port";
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

	const defaultScoped = (await invoke(handlers, "memory.list")) as MemoryItem[];
	expect(defaultScoped.map((i) => i.id)).toEqual([aItem.id, gItem.id]);
	const all = (await invoke(handlers, "memory.list", undefined, "*")) as MemoryItem[];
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

it("enriches proposals without secondary LLM polishing and enforces genuine gateTraceId feedback", async () => {
	const { ctx, projectB } = await createMemoryFixture();
	const resolveDecisionOutcome = vi.fn(async () => true);
	const longBody =
		"Line 1: We ran scVI integration with n_latent=30 across 4 lung-gut datasets.\nLine 2: Rare tuft cell preservation requires dispersion='gene-batch' and min_cells=5.";
	const completeSummary = vi.fn(async () => "should never be called");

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
				gateTraceId: "gate-tr-1",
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
		summary: longBody,
	});
	expect(first[1]).toMatchObject({
		id: "tr-2",
		sourceSessionTitle: "全局写作习惯",
		suggestedScope: "global",
		summary: "Always include exact p-values and effect sizes.",
	});
	expect(completeSummary).not.toHaveBeenCalled();

	await expect(
		invoke(handlers, "memory.resolveProposal", "tr-1", "accept_project", { projectCwd: "" }),
	).rejects.toMatchObject({ code: "INVALID_PATH" });

	const accepted = (await invoke(handlers, "memory.resolveProposal", "tr-1", "accept_project", {
		projectCwd: projectB,
	})) as MemoryItem;
	expect(accepted).toMatchObject({ scope: "project", projectCwd: projectB, title: "scVI 保真参数" });
	expect(resolveDecisionOutcome).toHaveBeenCalledWith("memory-write-gate.v1", "gate-tr-1", {
		userAction: "accepted",
	});

	// Proposal without gateTraceId must never fabricate outcome/v1 feedback.
	resolveDecisionOutcome.mockClear();
	const noGate = (await invoke(handlers, "memory.resolveProposal", "tr-2", "accept_global")) as MemoryItem;
	expect(noGate).toMatchObject({ scope: "global", title: "全局统计报告偏好" });
	expect(resolveDecisionOutcome).not.toHaveBeenCalled();
});

it("accepts a global proposal with genuine gateTraceId even when its source cwd is empty", async () => {
	const { ctx } = await createMemoryFixture();
	const resolveDecisionOutcome = vi.fn(async () => true);
	ctx.backend.decisionFeedback = {
		listPendingMemoryProposals: () => [
			{
				traceId: "tr-global-empty",
				gateTraceId: "gate-global-1",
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
	expect(resolveDecisionOutcome).toHaveBeenCalledWith("memory-write-gate.v1", "gate-global-1", {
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

function makePiCorePendingProposals(cwd: string, resolvedChoices: string[]) {
	const mk = (traceId: string, createdAt: number, title: string, content: string, gateTraceId?: string) => ({
		traceId,
		...(gateTraceId ? { gateTraceId } : {}),
		sessionId: "sess-1",
		cwd,
		worthMemory: true,
		worthVault: false,
		createdAt,
		suggestedTitle: title,
		suggestedContent: content,
		resolve: (c?: string) => resolvedChoices.push(`${traceId}:${c ?? ""}`),
	});
	return [
		mk("prop-accept", 1, "Batch correction", "Prefer scVI with n_latent=30.", "gate-accept-1"),
		mk("prop-dismiss", 2, "Temp note", "Discard this temporary hypothesis.", "gate-dismiss-1"),
		mk("prop-no-gate", 3, "Manual proposal", "Legacy proposal without a fastbrain gate trace."),
	];
}

async function createHermeticPiCoreLoader(rootDir: string) {
	const root = join(rootDir, "ext-stub", "@gyoungwe", "pi-core");
	await mkdir(root, { recursive: true });
	const manifest = { name: "@gyoungwe/pi-core", version: "1.4.1", type: "module", main: "./index.mjs" };
	await writeFile(join(root, "package.json"), JSON.stringify(manifest));
	const stubCode = [
		'const saved = new Map(); export const memoryHistory = () => ({ revisions: [] }); export const listMemories = (loc) => ({ entries: saved.get(loc.layer + ":" + (loc.projectPath ?? "")) ?? [] });',
		"export function resolveMemoryProposal(input) {",
		"  const name = (input.editedName ?? input.proposal.name).trim(), body = (input.editedBody ?? input.proposal.body).trim();",
		"  const edited = name !== input.proposal.name.trim() || body !== input.proposal.body.trim(), gateTraceId = input.proposal.gateTraceId;",
		'  const userAction = input.choice === "discard" ? "rejected" : edited ? "edited" : "accepted";',
		'  if (gateTraceId) input.events?.emit("pi-fastbrain:outcome/v1", { traceId: gateTraceId, userAction });',
		"  input.appendResolution?.({ v: 1, traceId: input.proposal.traceId, choice: input.choice, ...(gateTraceId ? { gateTraceId } : {}) });",
		'  if (input.choice === "discard") return { traceId: input.proposal.traceId, choice: "discard", userAction, outcomeEmitted: Boolean(gateTraceId) };',
		'  const file = input.proposal.traceId + ".md", key = input.choice + ":" + (input.choice === "project" ? input.projectPath : "");',
		'  saved.set(key, [{ file, name, description: "", type: "note", body, author: null, claim: "judgment", externallyModified: false, hash: "h1" }]);',
		"  return { traceId: input.proposal.traceId, choice: input.choice, userAction, outcomeEmitted: Boolean(gateTraceId), saved: { layer: input.choice, file, revisionId: 1 } }; }",
	].join("\n");
	await writeFile(join(root, "index.mjs"), stubCode);
	const pkg = {
		name: "@gyoungwe/pi-core" as const,
		key: "pi-core",
		version: "1.4.1",
		root,
		entries: [],
		skills: [],
	};
	return new PiCoreLibraryLoader(() => pkg);
}

it("delegates proposal resolution to bundled @gyoungwe/pi-core and gates outcome/v1 strictly on gateTraceId", async () => {
	const { ctx, projectA } = await createMemoryFixture();
	ctx.backend.memory = createMemoryServicePort(await createHermeticPiCoreLoader(ctx.agentDir));

	const resolvedChoices: string[] = [];
	const resolveDecisionOutcome = vi.fn(async () => true);
	const pending = makePiCorePendingProposals(projectA, resolvedChoices);
	ctx.backend.decisionFeedback = { listPendingMemoryProposals: () => pending, resolveDecisionOutcome };

	const handlers = createMemoryHandlers(ctx);
	const saved = (await invoke(handlers, "memory.resolveProposal", "prop-accept", "accept_project", {
		projectCwd: projectA,
		editedTitle: "Batch correction (edited)",
	})) as MemoryItem;
	expect(saved).toMatchObject({ scope: "project", projectCwd: projectA, title: "Batch correction (edited)" });
	expect(resolveDecisionOutcome).toHaveBeenCalledTimes(1);
	expect(resolveDecisionOutcome).toHaveBeenCalledWith("memory-write-gate.v1", "gate-accept-1", {
		userAction: "edited",
	});

	resolveDecisionOutcome.mockClear();
	expect(await invoke(handlers, "memory.resolveProposal", "prop-dismiss", "dismiss")).toBeNull();
	expect(resolveDecisionOutcome).toHaveBeenCalledTimes(1);
	expect(resolveDecisionOutcome).toHaveBeenCalledWith("memory-write-gate.v1", "gate-dismiss-1", {
		userAction: "rejected",
	});

	resolveDecisionOutcome.mockClear();
	expect(await invoke(handlers, "memory.resolveProposal", "prop-no-gate", "dismiss")).toBeNull();
	expect(resolveDecisionOutcome).not.toHaveBeenCalled();
	expect(resolvedChoices).toEqual(["prop-accept:project", "prop-dismiss:discard", "prop-no-gate:discard"]);
});
