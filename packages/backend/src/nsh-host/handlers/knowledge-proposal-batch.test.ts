import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { NshHostContext, RpcHandler } from "../types";
import { createKnowledgeHandlers } from "./knowledge";
import type {
	KnowledgeActivityEvent,
	KnowledgeProposalHistoryItem,
	ResolveKnowledgeProposalBatchResult,
	UndoKnowledgeProposalResult,
} from "./knowledge-proposal-batch";

const UUID_1 = "550e8400-e29b-41d4-a716-446655440101";
const UUID_2 = "550e8400-e29b-41d4-a716-446655440102";
const UUID_3 = "550e8400-e29b-41d4-a716-446655440103";
const UUID_4 = "550e8400-e29b-41d4-a716-446655440104";
const UUID_MISSING = "550e8400-e29b-41d4-a716-446655440199";

type KbRead = NonNullable<NshHostContext["backend"]["knowledgeRead"]>;
const mockKb = (query: unknown, act: unknown = vi.fn()) => ({ query, act }) as unknown as KbRead;
const expectErr = (p: unknown, code: string) => expect(p).rejects.toMatchObject({ code });

function invoke(handlers: Record<string, RpcHandler>, name: string, ...args: unknown[]) {
	const fn = handlers[name];
	if (!fn) throw new Error(`Missing handler: ${name}`);
	return fn(...args);
}

async function createFixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "kb-batch-")));
	const [agentDir, projA, projB, outside] = ["agent", "proj-a", "proj-b", "outside"].map((d) =>
		join(root, d),
	) as [string, string, string, string];
	await Promise.all([agentDir, projA, projB, outside].map((d) => mkdir(d, { recursive: true })));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const events: unknown[] = [];
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: projA,
		workspaceRoots: new Set([projA, projB]),
		emitEvent: (ev) => void events.push(ev),
	};
	return { root, agentDir, projA, projB, outside, ctx, events };
}

const histItem = (
	id: string,
	path: string,
	tier: "K1" | "K2" | "K3",
	afterHash: string,
	reviewedIso: string,
	extra: Record<string, unknown> = {},
) => ({
	id,
	path,
	tier,
	status: "applied",
	autoApplied: true,
	reviewedAt: Date.parse(reviewedIso),
	afterHash,
	beforeHash: null,
	...extra,
});

function createHistoryQuery(projA: string, projB: string) {
	return vi.fn(async (q: string, input: Record<string, unknown>, cwd?: string) => {
		if (q === "binding") return { vault: "/vault", revision: 11 };
		if (q === "reviewHistory" && cwd === projA)
			return {
				items: [
					histItem(UUID_1, "Wiki\\AutoNote.md", "K1", "sha-k1-clean", "2026-12-27T10:00:00.000Z", {
						title: "Auto K1 Note",
						summary: "Created new method card",
					}),
					histItem(UUID_2, "Wiki\\Appended.md", "K2", "sha-k2-after", "2026-12-27T09:00:00.000Z", {
						title: "Appended K2 Note",
						autoApplied: undefined,
						reviewMethod: "automatic",
						beforeHash: "sha-k2-before",
						summary: "Appended references",
						batchId: "batch-42",
					}),
					histItem(UUID_3, "Wiki\\Rewrite.md", "K3", "sha-k3-after", "2026-12-27T08:00:00.000Z", {
						title: "Rejected K3 Rewrite",
						status: "rejected",
						autoApplied: false,
						beforeHash: "sha-k3-before",
					}),
				],
			};
		if (q === "reviewHistory" && cwd === projB)
			return {
				items: [
					histItem(UUID_4, "Projects\\proj-b\\Wiki\\OnlyB.md", "K1", "sha-b-1", "2026-12-27T11:00:00.000Z"),
				],
			};
		if (q === "readNote") {
			if (input.path === "Wiki/AutoNote.md") return { missing: false, hash: "sha-k1-clean" };
			if (input.path === "Wiki/Appended.md") return { missing: false, hash: "sha-k2-edited-by-user" };
			if (input.path === "Projects/proj-b/Wiki/OnlyB.md") return { missing: true };
		}
		return null;
	});
}

function createUndoQuery(liveHashes: Record<string, string | null>) {
	return vi.fn(async (q: string, input: Record<string, unknown>) => {
		if (q === "binding") return { vault: "/vault", revision: 12 };
		if (q === "reviewHistory")
			return {
				items: [
					histItem(UUID_1, "Wiki\\K1New.md", "K1", "sha-k1", "2026-12-27T10:00:00.000Z"),
					histItem(UUID_2, "Wiki\\K2Appended.md", "K2", "sha-k2", "2026-12-27T10:05:00.000Z", {
						beforeHash: "sha-k2-before",
					}),
				],
			};
		if (q === "readNote") {
			const h = liveHashes[String(input.path)];
			return h === null ? { missing: true } : { missing: false, hash: h };
		}
		return null;
	});
}

it("lists K1/K2/K3 proposal history with accurate reversible flags, limit clamping, and projectCwd isolation", async () => {
	const { ctx, projA, projB, outside } = await createFixture();
	ctx.backend.knowledgeRead = mockKb(createHistoryQuery(projA, projB));
	const handlers = createKnowledgeHandlers(ctx);

	const all = (await invoke(handlers, "knowledge.listProposalHistory", {})) as KnowledgeProposalHistoryItem[];
	expect(all.map((x) => x.id)).toEqual([UUID_4, UUID_1, UUID_2, UUID_3]);
	expect(all[0]).toMatchObject({
		id: UUID_4,
		relPath: "Projects/proj-b/Wiki/OnlyB.md",
		tier: "K1",
		reversible: false,
		sourceProjectCwd: projB,
	});
	expect(all[1]).toMatchObject({
		id: UUID_1,
		relPath: "Wiki/AutoNote.md",
		tier: "K1",
		status: "applied",
		autoApplied: true,
		beforeHash: null,
		reversible: true,
	});
	expect(all[2]).toMatchObject({ id: UUID_2, tier: "K2", batchId: "batch-42", reversible: false });
	expect(all[3]).toMatchObject({ id: UUID_3, tier: "K3", status: "rejected", reversible: false });

	const limited = (await invoke(handlers, "knowledge.listProposalHistory", {
		projectCwd: projA,
		limit: 2,
	})) as KnowledgeProposalHistoryItem[];
	expect(limited.map((x) => x.id)).toEqual([UUID_1, UUID_2]);
	expect(
		await invoke(handlers, "knowledge.listProposalHistory", { projectCwd: projA, limit: 0 }),
	).toHaveLength(1);
	await expectErr(
		invoke(handlers, "knowledge.listProposalHistory", { projectCwd: outside }),
		"PATH_OUTSIDE_WORKSPACE",
	);
	await expectErr(invoke(handlers, "knowledge.listProposalHistory", { limit: Number.NaN }), "INVALID_ARGS");
});

it("undoes clean K1 auto-created and K2 appended notes, emits knowledge_activity, and refuses CONFLICT on external edit", async () => {
	const { ctx, projA, events } = await createFixture();
	const liveHashes: Record<string, string | null> = {
		"Wiki/K1New.md": "sha-k1",
		"Wiki/K2Appended.md": "sha-k2",
	};
	const act = vi.fn(async (action: string, input: Record<string, unknown>) => {
		expect(action).toBe("reviewUndo");
		return { status: "reverted", path: input.id === UUID_1 ? "Wiki\\K1New.md" : "Wiki\\K2Appended.md" };
	});
	ctx.backend.knowledgeRead = mockKb(createUndoQuery(liveHashes), act);
	const handlers = createKnowledgeHandlers(ctx);

	const k1Res = (await invoke(handlers, "knowledge.undoProposal", {
		id: UUID_1,
		projectCwd: projA,
	})) as UndoKnowledgeProposalResult;
	expect(k1Res).toEqual({ id: UUID_1, status: "reverted", relPath: "Wiki/K1New.md", tier: "K1" });
	expect(act).toHaveBeenCalledWith("reviewUndo", { revision: 12, id: UUID_1, expectedHash: "sha-k1" }, projA);
	const k2Res = (await invoke(handlers, "knowledge.undoProposal", {
		id: UUID_2,
		expectedHash: "sha-k2",
		projectCwd: projA,
	})) as UndoKnowledgeProposalResult;
	expect(k2Res).toEqual({ id: UUID_2, status: "reverted", relPath: "Wiki/K2Appended.md", tier: "K2" });
	expect(events).toEqual([
		{
			type: "knowledge_activity",
			action: "reverted",
			id: UUID_1,
			relPath: "Wiki/K1New.md",
			tier: "K1",
			projectCwd: projA,
		},
		{
			type: "knowledge_activity",
			action: "reverted",
			id: UUID_2,
			relPath: "Wiki/K2Appended.md",
			tier: "K2",
			projectCwd: projA,
		},
	] satisfies KnowledgeActivityEvent[]);

	act.mockClear();
	events.length = 0;
	liveHashes["Wiki/K1New.md"] = "sha-user-edited";
	await expectErr(invoke(handlers, "knowledge.undoProposal", { id: UUID_1, projectCwd: projA }), "CONFLICT");
	liveHashes["Wiki/K2Appended.md"] = null;
	await expectErr(invoke(handlers, "knowledge.undoProposal", { id: UUID_2, projectCwd: projA }), "CONFLICT");
	liveHashes["Wiki/K1New.md"] = "sha-k1";
	await expectErr(
		invoke(handlers, "knowledge.undoProposal", { id: UUID_1, expectedHash: "sha-stale", projectCwd: projA }),
		"CONFLICT",
	);
	expect(act).not.toHaveBeenCalled();
	act.mockRejectedValueOnce(Object.assign(new Error("CONFLICT: Wiki changed"), { code: "CONFLICT" }));
	await expectErr(invoke(handlers, "knowledge.undoProposal", { id: UUID_1, projectCwd: projA }), "CONFLICT");
	expect(events).toHaveLength(0);
	await expectErr(invoke(handlers, "knowledge.undoProposal", { id: UUID_MISSING }), "NOT_FOUND");
});

it("processes resolveProposalBatch sequentially with mixed partial success without swallowing CONFLICT errors", async () => {
	const { ctx, projA, events } = await createFixture();
	const callOrder: string[] = [];
	const query = vi.fn(async (q: string) => {
		if (q === "binding") return { vault: "/vault", revision: 15 };
		if (q === "reviews")
			return {
				items: [
					{ id: UUID_1, path: "Wiki/One.md", title: "One", proposalHash: "h-1", status: "pending" },
					{ id: UUID_2, path: "Wiki/Two.md", title: "Two", proposalHash: "h-2-live", status: "pending" },
					{ id: UUID_3, path: "Wiki/Three.md", title: "Three", proposalHash: "h-3", status: "pending" },
				],
			};
		return null;
	});
	const act = vi.fn(async (action: string, input: Record<string, unknown>) => {
		callOrder.push(`start:${action}:${input.id}`);
		await new Promise((r) => setTimeout(r, 5));
		callOrder.push(`end:${action}:${input.id}`);
		return {
			id: input.id,
			status: action === "reviewApply" ? "applied" : "rejected",
			path: input.id === UUID_1 ? "Wiki/One.md" : "Wiki/Three.md",
		};
	});
	ctx.backend.knowledgeRead = mockKb(query, act);
	const handlers = createKnowledgeHandlers(ctx);

	const res = (await invoke(handlers, "knowledge.resolveProposalBatch", {
		items: [
			{ id: UUID_1, proposalHash: "h-1", decision: "approve", projectCwd: projA },
			{ id: UUID_2, proposalHash: "h-2-stale", decision: "approve", projectCwd: projA },
			{ id: UUID_3, proposalHash: "h-3", decision: "reject", projectCwd: projA },
		],
	})) as ResolveKnowledgeProposalBatchResult;

	expect(res.results[0]).toEqual({ id: UUID_1, ok: true, status: "applied", targetPath: "Wiki/One.md" });
	expect(res.results[1]).toMatchObject({ id: UUID_2, ok: false, code: "CONFLICT" });
	expect(res.results[2]).toEqual({ id: UUID_3, ok: true, status: "rejected", targetPath: "Wiki/Three.md" });
	expect(callOrder).toEqual([
		`start:reviewApply:${UUID_1}`,
		`end:reviewApply:${UUID_1}`,
		`start:reviewReject:${UUID_3}`,
		`end:reviewReject:${UUID_3}`,
	]);
	expect(events).toEqual([
		{ type: "knowledge_activity", action: "batch_resolved", count: 2, succeededIds: [UUID_1, UUID_3] },
	]);

	events.length = 0;
	const allFailed = (await invoke(handlers, "knowledge.resolveProposalBatch", {
		items: [{ id: UUID_2, proposalHash: "wrong-hash", decision: "approve", projectCwd: projA }],
	})) as ResolveKnowledgeProposalBatchResult;
	expect(allFailed.results[0]).toMatchObject({ id: UUID_2, ok: false, code: "CONFLICT" });
	expect(events).toHaveLength(0);
});

it("rejects traversal IDs, invalid decisions, invalid hashes, and oversized batches (> 50)", async () => {
	const { ctx } = await createFixture();
	ctx.backend.knowledgeRead = mockKb(vi.fn());
	const handlers = createKnowledgeHandlers(ctx);

	for (const badId of ["../evil", "../../etc/passwd", "a/b", "not-a-uuid", `${UUID_1}\n`]) {
		await expectErr(invoke(handlers, "knowledge.undoProposal", { id: badId }), "INVALID_ARGS");
		await expectErr(
			invoke(handlers, "knowledge.resolveProposalBatch", {
				items: [{ id: badId, proposalHash: "h-1", decision: "approve" }],
			}),
			"INVALID_ARGS",
		);
	}
	for (const badDecision of ["accept", "delete", "", null, 42]) {
		await expectErr(
			invoke(handlers, "knowledge.resolveProposalBatch", {
				items: [{ id: UUID_1, proposalHash: "h-1", decision: badDecision }],
			}),
			"INVALID_ARGS",
		);
	}
	await expectErr(
		invoke(handlers, "knowledge.resolveProposalBatch", {
			items: [{ id: UUID_1, proposalHash: "has space", decision: "approve" }],
		}),
		"INVALID_ARGS",
	);
	const oversized = Array.from({ length: 51 }, (_, idx) => ({
		id: `550e8400-e29b-41d4-a716-44665544${String(idx).padStart(4, "0")}`,
		proposalHash: `h-${idx}`,
		decision: "approve" as const,
	}));
	await expectErr(invoke(handlers, "knowledge.resolveProposalBatch", { items: oversized }), "INVALID_ARGS");
});

it("surfaces tier, batchId, and autoApplied on listProposals and previewProposal with K3 fallback for legacy proposals", async () => {
	const { ctx, projA } = await createFixture();
	const query = vi.fn(async (q: string, input: Record<string, unknown>) => {
		if (q === "binding") return { vault: "/vault", revision: 8 };
		if (q === "reviews")
			return {
				items: [
					{
						id: UUID_1,
						path: "Wiki/Tiered.md",
						title: "Tiered K2",
						proposalHash: "h-t1",
						status: "pending",
						summary: "Appended K2 note",
						tier: "K2",
						batchId: "batch-9",
						autoApplied: false,
						createdAt: "2026-12-27T10:00:00.000Z",
					},
					{
						id: UUID_2,
						path: "Wiki/Legacy.md",
						title: "Legacy Proposal",
						proposalHash: "h-t2",
						status: "pending",
						summary: "Legacy without tier",
						createdAt: "2026-12-27T09:00:00.000Z",
					},
				],
			};
		if (q === "previewReview")
			return input.id === UUID_1
				? {
						id: UUID_1,
						path: "Wiki/Tiered.md",
						title: "Tiered K2",
						proposalHash: "h-t1",
						before: "old",
						after: "old\nnew",
						tier: "K2",
						batchId: "batch-9",
						autoApplied: false,
					}
				: {
						id: UUID_2,
						path: "Wiki/Legacy.md",
						title: "Legacy Proposal",
						proposalHash: "h-t2",
						before: "old",
						after: "rewritten",
					};
		return null;
	});
	ctx.backend.knowledgeRead = mockKb(query);
	const handlers = createKnowledgeHandlers(ctx);

	const listed = (await invoke(handlers, "knowledge.listProposals", projA)) as Array<Record<string, unknown>>;
	expect(listed[0]).toMatchObject({ id: UUID_1, tier: "K2", batchId: "batch-9", autoApplied: false });
	expect(listed[1]).toMatchObject({ id: UUID_2, tier: "K3" });
	expect(listed[1]).not.toHaveProperty("batchId");
	expect(await invoke(handlers, "knowledge.previewProposal", UUID_1, projA)).toMatchObject({
		id: UUID_1,
		tier: "K2",
		batchId: "batch-9",
		autoApplied: false,
	});
	expect(await invoke(handlers, "knowledge.previewProposal", UUID_2, projA)).toMatchObject({
		id: UUID_2,
		tier: "K3",
	});
});
