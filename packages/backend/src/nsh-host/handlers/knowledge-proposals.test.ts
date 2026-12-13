import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { KnowledgeProposal, KnowledgeProposalPreview, NshHostContext, RpcHandler } from "../types";
import { createKnowledgeHandlers } from "./knowledge";
import { normalizePosixTargetPath } from "./knowledge-proposals";

const UUID_A = "550e8400-e29b-41d4-a716-446655440001";
const UUID_B = "550e8400-e29b-41d4-a716-446655440002";
const UUID_MISSING = "550e8400-e29b-41d4-a716-446655440099";

function invoke(handlers: Record<string, RpcHandler>, name: string, ...args: unknown[]) {
	const fn = handlers[name];
	if (!fn) throw new Error(`Missing handler: ${name}`);
	return fn(...args);
}

const expectErr = (p: unknown, code: string) => expect(p).rejects.toMatchObject({ code });

async function createFixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "kb-prop-")));
	const agentDir = join(root, "agent");
	const projA = join(root, "proj-a");
	const projB = join(root, "proj-b");
	const outside = join(root, "outside");
	await Promise.all([
		mkdir(agentDir, { recursive: true }),
		mkdir(projA, { recursive: true }),
		mkdir(projB, { recursive: true }),
		mkdir(outside, { recursive: true }),
	]);
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: projA,
		workspaceRoots: new Set([projA, projB]),
		emitEvent: () => undefined,
	};
	return { root, agentDir, projA, projB, outside, ctx };
}

function createAggregateQuery(projA: string, projB: string, longRationale: string) {
	return vi.fn(async (q: string, input: Record<string, unknown>, cwd?: string) => {
		if (q === "binding") return { vault: "/vault", revision: 7 };
		if (q === "reviews" && cwd === projA) {
			return {
				items: [
					{
						id: UUID_A,
						path: "Wiki\\Biology\\CellAtlas.md",
						title: "Cell Atlas",
						proposalHash: "hash-a-1",
						status: "pending",
						expiresAt: Date.parse("2026-12-12T10:00:00.000Z") + 24 * 60 * 60 * 1000,
					},
				],
				nextOffset: null,
			};
		}
		if (q === "reviews" && cwd === projB) {
			return {
				items: [
					{
						id: UUID_A,
						path: "Wiki\\Biology\\CellAtlas.md",
						title: "Cell Atlas Duplicate",
						proposalHash: "hash-a-1",
						status: "pending",
						createdAt: "2026-12-12T10:00:00.000Z",
					},
					{
						id: UUID_B,
						path: "Projects\\proj-b\\Wiki\\Protocol.md",
						title: "Protocol Update",
						proposalHash: "hash-b-2",
						status: "pending",
						summary: longRationale,
						kind: "update",
						sourceSessionTitle: "单细胞分析会话",
						createdAt: "2026-12-13T08:00:00.000Z",
					},
				],
				nextOffset: null,
			};
		}
		if (q === "previewReview" && input.id === UUID_A) {
			return {
				id: UUID_A,
				path: "Wiki\\Biology\\CellAtlas.md",
				title: "Cell Atlas",
				proposalHash: "hash-a-1",
				rationale: "新增细胞图谱综述条目",
				before: "",
				after: "# Cell Atlas\n\nContent",
				modelReview: { verdict: "approve", summary: "证据充分" },
			};
		}
		return null;
	});
}

it("normalizes Windows backslash and redundant prefixes to POSIX relative paths", () => {
	expect(normalizePosixTargetPath("Wiki\\Methods\\scRNA.md")).toBe("Wiki/Methods/scRNA.md");
	expect(normalizePosixTargetPath("./Wiki//Methods\\nested.md")).toBe("Wiki/Methods/nested.md");
	expect(normalizePosixTargetPath("/Wiki/Topic.md")).toBe("Wiki/Topic.md");
});

it("returns [] gracefully when knowledgeRead is missing or unbound", async () => {
	const { ctx } = await createFixture();
	const handlers = createKnowledgeHandlers(ctx);
	expect(await invoke(handlers, "knowledge.listProposals")).toEqual([]);

	ctx.backend.knowledgeRead = {
		query: vi.fn(async () => null),
		act: vi.fn(),
	} as unknown as NonNullable<NshHostContext["backend"]["knowledgeRead"]>;
	expect(await invoke(handlers, "knowledge.listProposals")).toEqual([]);
});

it("aggregates, deduplicates, and sorts proposals descending across active projects with summary caching", async () => {
	const { ctx, projA, projB } = await createFixture();
	const longRationale = `${"这是一段非常长的科研知识沉淀说明，包含阈值 p < 0.01 与队列样本量 n = 128。".repeat(5)}\n第二行补充细节。`;
	const completeSummary = vi.fn(async () => "精简中文摘要：记录了队列样本量 n=128 及 p<0.01 阈值结论。");
	ctx.backend.completeSummary = completeSummary;
	ctx.backend.knowledgeRead = {
		query: createAggregateQuery(projA, projB, longRationale),
		act: vi.fn(),
	} as unknown as NonNullable<NshHostContext["backend"]["knowledgeRead"]>;

	const handlers = createKnowledgeHandlers(ctx);
	const first = (await invoke(handlers, "knowledge.listProposals")) as KnowledgeProposal[];
	expect(first).toHaveLength(2);
	expect(first[0]).toMatchObject({
		id: UUID_B,
		targetPath: "Projects/proj-b/Wiki/Protocol.md",
		summary: "精简中文摘要：记录了队列样本量 n=128 及 p<0.01 阈值结论。",
		kind: "update",
		sourceProjectCwd: projB,
		sourceProjectName: "proj-b",
		sourceSessionTitle: "单细胞分析会话",
		status: "pending",
	});
	expect(first[1]).toMatchObject({
		id: UUID_A,
		targetPath: "Wiki/Biology/CellAtlas.md",
		summary: "新增细胞图谱综述条目",
		kind: "create",
		sourceProjectCwd: projA,
		sourceProjectName: "proj-a",
		modelReviewSummary: "approve: 证据充分",
	});
	expect(first[1]?.diffPreview).toContain("+++ b/Wiki/Biology/CellAtlas.md");

	await invoke(handlers, "knowledge.listProposals", projB);
	expect(completeSummary).toHaveBeenCalledTimes(1);

	ctx.backend.completeSummary = vi.fn(async () => {
		throw new Error("fast brain offline");
	});
	const fallback = (await invoke(
		createKnowledgeHandlers(ctx),
		"knowledge.listProposals",
		projB,
	)) as KnowledgeProposal[];
	expect(fallback.find((p) => p.id === UUID_B)?.summary).toBe(longRationale.trim());
});

it("previews a proposal with normalized POSIX path, unified diff, and warnings", async () => {
	const { ctx, projB } = await createFixture();
	const query = vi.fn(async (q: string, input: Record<string, unknown>, cwd?: string) => {
		if (q === "binding") return { vault: "/vault", revision: 4 };
		if (q === "reviews") {
			return cwd === projB
				? {
						items: [
							{ id: UUID_B, path: "Wiki\\Topic.md", title: "Topic", proposalHash: "h-b", status: "pending" },
						],
					}
				: { items: [] };
		}
		if (q === "previewReview" && input.id === UUID_B && input.expectedProposalHash === "h-b") {
			return {
				id: UUID_B,
				path: "Wiki\\Topic.md",
				title: "Topic",
				proposalHash: "h-b",
				before: "# Topic\nold line",
				after: "# Topic\nnew line",
				expired: true,
				targetChanged: true,
				canApply: false,
				sources: [{ path: "Library\\Papers\\p1.md", changed: true }],
				modelReview: { verdict: "warn", rationale: "需要人工确认来源变更" },
			};
		}
		return null;
	});
	ctx.backend.knowledgeRead = { query, act: vi.fn() } as unknown as NonNullable<
		NshHostContext["backend"]["knowledgeRead"]
	>;

	const handlers = createKnowledgeHandlers(ctx);
	const preview = (await invoke(handlers, "knowledge.previewProposal", UUID_B)) as KnowledgeProposalPreview;
	expect(preview).toMatchObject({
		id: UUID_B,
		proposalHash: "h-b",
		title: "Topic",
		targetPath: "Wiki/Topic.md",
		currentMarkdown: "# Topic\nold line",
		proposedMarkdown: "# Topic\nnew line",
		modelReviewSummary: "warn: 需要人工确认来源变更",
	});
	expect(preview.diffPreview).toContain("-old line");
	expect(preview.diffPreview).toContain("+new line");
	expect(preview.warnings).toEqual([
		"Proposal has expired",
		"Target note changed since proposal was created",
		"Source note changed: Library/Papers/p1.md",
	]);
	await expectErr(invoke(handlers, "knowledge.previewProposal", UUID_MISSING), "NOT_FOUND");
});

it("resolves proposals via reviewApply / reviewReject and enforces proposalHash conflict checks", async () => {
	const { ctx, projA } = await createFixture();
	const query = vi.fn(async (q: string) => {
		if (q === "binding") return { vault: "/vault", revision: 9 };
		if (q === "reviews") {
			return {
				items: [
					{
						id: UUID_A,
						path: "Wiki\\Notes\\A.md",
						title: "Note A",
						proposalHash: "hash-live",
						status: "pending",
					},
				],
			};
		}
		return null;
	});
	const act = vi.fn(async (action: string) => ({
		id: UUID_A,
		status: action === "reviewApply" ? "applied" : "rejected",
		path: "Wiki\\Notes\\A.md",
	}));
	ctx.backend.knowledgeRead = { query, act } as unknown as NonNullable<
		NshHostContext["backend"]["knowledgeRead"]
	>;
	const handlers = createKnowledgeHandlers(ctx);

	await expectErr(
		invoke(handlers, "knowledge.resolveProposal", UUID_A, "accept", { proposalHash: "hash-stale" }),
		"CONFLICT",
	);
	expect(act).not.toHaveBeenCalled();

	expect(
		await invoke(handlers, "knowledge.resolveProposal", UUID_A, "accept", {
			proposalHash: "hash-live",
			projectCwd: projA,
		}),
	).toEqual({ id: UUID_A, status: "applied", targetPath: "Wiki/Notes/A.md" });
	expect(act).toHaveBeenCalledWith(
		"reviewApply",
		{ revision: 9, id: UUID_A, expectedProposalHash: "hash-live" },
		projA,
	);

	expect(await invoke(handlers, "knowledge.resolveProposal", UUID_A, "reject")).toEqual({
		id: UUID_A,
		status: "rejected",
		targetPath: "Wiki/Notes/A.md",
	});
	expect(act).toHaveBeenCalledWith(
		"reviewReject",
		{ revision: 9, id: UUID_A, expectedProposalHash: "hash-live" },
		projA,
	);

	act.mockRejectedValueOnce(new Error("The reviewed candidate changed; preview it again"));
	await expectErr(invoke(handlers, "knowledge.resolveProposal", UUID_A, "accept"), "CONFLICT");
});

it("blocks UUID path injection, invalid decisions/options, private agentDir, symlinks, and protected roots", async () => {
	const { ctx, agentDir, projA, outside } = await createFixture();
	const linkToOutside = join(projA, "link-outside");
	const linkToAgent = join(projA, "link-agent");
	await symlink(outside, linkToOutside);
	await symlink(agentDir, linkToAgent);

	ctx.backend.knowledgeRead = { query: vi.fn(), act: vi.fn() } as unknown as NonNullable<
		NshHostContext["backend"]["knowledgeRead"]
	>;
	const handlers = createKnowledgeHandlers(ctx);

	for (const badId of ["", "../etc/passwd", "a/b", "not-a-uuid", `${UUID_A}\n`, 123]) {
		await expectErr(invoke(handlers, "knowledge.previewProposal", badId), "INVALID_ARGS");
		await expectErr(invoke(handlers, "knowledge.resolveProposal", badId, "accept"), "INVALID_ARGS");
	}
	await expectErr(invoke(handlers, "knowledge.resolveProposal", UUID_A, "approve"), "INVALID_ARGS");
	await expectErr(
		invoke(handlers, "knowledge.resolveProposal", UUID_A, "accept", "bad-opts"),
		"INVALID_ARGS",
	);
	await expectErr(
		invoke(handlers, "knowledge.resolveProposal", UUID_A, "accept", { proposalHash: "has space" }),
		"INVALID_ARGS",
	);

	for (const method of [
		"knowledge.listProposals",
		"knowledge.previewProposal",
		"knowledge.resolveProposal",
	]) {
		const callWithCwd = (cwd: string) =>
			method === "knowledge.listProposals"
				? invoke(handlers, method, cwd)
				: method === "knowledge.previewProposal"
					? invoke(handlers, method, UUID_A, cwd)
					: invoke(handlers, method, UUID_A, "accept", { projectCwd: cwd });

		await expectErr(callWithCwd("relative/proj"), "INVALID_PATH");
		await expectErr(callWithCwd(`${projA}\0bad`), "INVALID_PATH");
		await expectErr(callWithCwd(agentDir), "PRIVATE_PATH");
		await expectErr(callWithCwd(join(agentDir, "sub")), "PRIVATE_PATH");
		await expectErr(callWithCwd(linkToAgent), "PRIVATE_PATH");
		await expectErr(callWithCwd(outside), "PATH_OUTSIDE_WORKSPACE");
		await expectErr(callWithCwd(linkToOutside), "PATH_OUTSIDE_WORKSPACE");
	}

	const homeReal = await realpath(homedir());
	const tmpReal = await realpath(tmpdir());
	const broadHandlers = createKnowledgeHandlers({
		...ctx,
		workspaceRoots: new Set([projA, homeReal, tmpReal]),
	});
	await expectErr(invoke(broadHandlers, "knowledge.listProposals", "~"), "INVALID_PATH");
	await expectErr(invoke(broadHandlers, "knowledge.listProposals", tmpdir()), "INVALID_PATH");
	await expectErr(
		invoke(broadHandlers, "knowledge.listProposals", join(homeReal, ".drone", "daily")),
		"INVALID_PATH",
	);
});

it("enforces projectTrust boundaries, rejects file/missing projectCwd, and maps preview/disappeared conflicts", async () => {
	const { ctx, projA, projB } = await createFixture();
	const regularFile = join(projA, "note.md");
	await writeFile(regularFile, "# not a dir\n");
	const missingDir = join(projA, "does-not-exist");
	const query = vi.fn(async (q: string, _input: Record<string, unknown>, cwd?: string) => {
		if (q === "binding") return { vault: "/vault", revision: 5 };
		if (q === "reviews") {
			const isA = cwd === projA;
			const item = {
				id: isA ? UUID_A : UUID_B,
				path: isA ? "Wiki\\./A.md" : "Wiki\\B.md",
				title: isA ? "Trusted Note" : "Untrusted Note",
				proposalHash: isA ? "hash-a" : "hash-b",
				status: "pending",
			};
			return { items: [item] };
		}
		if (q === "previewReview") throw new Error("Wiki proposal changed; refresh before previewing");
		return null;
	});
	const act = vi.fn(async () => {
		throw new Error("Wiki proposal disappeared; refresh the list");
	});
	const read = (dir: string) => ({
		trusted: dir === projA,
		decision: dir === projA,
		protectedResources: false,
	});
	ctx.backend.knowledgeRead = { query, act } as unknown as NshHostContext["backend"]["knowledgeRead"];
	ctx.backend.projectTrust = { read } as unknown as NshHostContext["backend"]["projectTrust"];
	const handlers = createKnowledgeHandlers(ctx);
	const listed = (await invoke(handlers, "knowledge.listProposals")) as KnowledgeProposal[];
	expect(listed).toHaveLength(1);
	expect(listed[0]).toMatchObject({ id: UUID_A, targetPath: "Wiki/A.md" });
	for (const call of [
		() => invoke(handlers, "knowledge.listProposals", projB),
		() => invoke(handlers, "knowledge.previewProposal", UUID_B, projB),
		() => invoke(handlers, "knowledge.resolveProposal", UUID_B, "accept", { projectCwd: projB }),
	])
		await expectErr(call(), "UNTRUSTED");
	await expectErr(invoke(handlers, "knowledge.listProposals", regularFile), "INVALID_PATH");
	await expectErr(invoke(handlers, "knowledge.listProposals", missingDir), "INVALID_PATH");
	await expectErr(invoke(handlers, "knowledge.previewProposal", UUID_A, projA), "CONFLICT");
	await expectErr(
		invoke(handlers, "knowledge.resolveProposal", UUID_A, "accept", {
			proposalHash: "hash-a",
			projectCwd: projA,
		}),
		"CONFLICT",
	);
});
