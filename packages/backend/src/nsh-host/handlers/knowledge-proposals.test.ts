import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import type { KnowledgeProposal, KnowledgeProposalPreview, NshHostContext, RpcHandler } from "../types";
import { createKnowledgeHandlers } from "./knowledge";
import { isProtectedPath, normalizePosixTargetPath } from "./knowledge-proposals";

const UUID_A = "550e8400-e29b-41d4-a716-446655440001";
const UUID_B = "550e8400-e29b-41d4-a716-446655440002";
const UUID_MISSING = "550e8400-e29b-41d4-a716-446655440099";

type KbRead = NonNullable<NshHostContext["backend"]["knowledgeRead"]>;
const mockKb = (query: unknown, act: unknown = vi.fn()) => ({ query, act }) as unknown as KbRead;

function invoke(handlers: Record<string, RpcHandler>, name: string, ...args: unknown[]) {
	const fn = handlers[name];
	if (!fn) throw new Error(`Missing handler: ${name}`);
	return fn(...args);
}

const expectErr = (p: unknown, code: string) => expect(p).rejects.toMatchObject({ code });

async function createFixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "kb-prop-")));
	const [agentDir, projA, projB, outside] = ["agent", "proj-a", "proj-b", "outside"].map((d) =>
		join(root, d),
	) as [string, string, string, string];
	await Promise.all([agentDir, projA, projB, outside].map((d) => mkdir(d, { recursive: true })));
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
	const itemA = {
		id: UUID_A,
		path: "Wiki\\Biology\\CellAtlas.md",
		title: "Cell Atlas",
		proposalHash: "hash-a-1",
		status: "pending",
	};
	return vi.fn(async (q: string, input: Record<string, unknown>, cwd?: string) => {
		if (q === "binding") return { vault: "/vault", revision: 7 };
		if (q === "reviews" && cwd === projA)
			return {
				items: [{ ...itemA, expiresAt: Date.parse("2026-12-12T10:00:00.000Z") + 86_400_000 }],
				nextOffset: null,
			};
		if (q === "reviews" && cwd === projB)
			return {
				items: [
					{ ...itemA, title: "Cell Atlas Duplicate", createdAt: "2026-12-12T10:00:00.000Z" },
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
		if (q === "previewReview" && input.id === UUID_A)
			return {
				...itemA,
				rationale: "新增细胞图谱综述条目",
				before: "",
				after: "# Cell Atlas\n\nContent",
				modelReview: { verdict: "approve", summary: "证据充分" },
			};
		return null;
	});
}

it("normalizes Windows backslash, /./, and .. segments to safe POSIX relative paths", () => {
	for (const [raw, want] of [
		["Wiki\\Methods\\scRNA.md", "Wiki/Methods/scRNA.md"],
		["./Wiki//Methods\\nested.md", "Wiki/Methods/nested.md"],
		["/Wiki/Topic.md", "Wiki/Topic.md"],
		["Wiki/Biology/../Protocol.md", "Wiki/Protocol.md"],
		["Wiki\\..\\..\\secret.md", "secret.md"],
		["../../etc/passwd", "etc/passwd"],
		["Wiki/./.", "Wiki"],
	])
		expect(normalizePosixTargetPath(raw)).toBe(want);
});

it("returns [] gracefully when knowledgeRead is missing or unbound", async () => {
	const { ctx } = await createFixture();
	const handlers = createKnowledgeHandlers(ctx);
	expect(await invoke(handlers, "knowledge.listProposals")).toEqual([]);
	ctx.backend.knowledgeRead = mockKb(vi.fn(async () => null));
	expect(await invoke(handlers, "knowledge.listProposals")).toEqual([]);
});

it("aggregates, deduplicates, and sorts proposals descending across active projects with summary caching", async () => {
	const { ctx, projA, projB } = await createFixture();
	const longRationale = `${"这是一段非常长的科研知识沉淀说明，包含阈值 p < 0.01 与队列样本量 n = 128。".repeat(5)}\n第二行补充细节。`;
	const completeSummary = vi.fn(async () => "精简中文摘要：记录了队列样本量 n=128 及 p<0.01 阈值结论。");
	ctx.backend.completeSummary = completeSummary;
	ctx.backend.knowledgeRead = mockKb(createAggregateQuery(projA, projB, longRationale));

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
	ctx.backend.knowledgeRead = mockKb(query);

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
		warnings: [
			"Proposal has expired",
			"Target note changed since proposal was created",
			"Source note changed: Library/Papers/p1.md",
		],
	});
	expect(preview.diffPreview).toContain("-old line\n+new line");
	await expectErr(invoke(handlers, "knowledge.previewProposal", UUID_MISSING), "NOT_FOUND");
});

it("resolves proposals via reviewApply / reviewReject and enforces proposalHash conflict checks", async () => {
	const { ctx, projA } = await createFixture();
	const query = vi.fn(async (q: string) => {
		if (q === "binding") return { vault: "/vault", revision: 9 };
		if (q === "reviews")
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
		return null;
	});
	const act = vi.fn(async (action: string) => ({
		id: UUID_A,
		status: action === "reviewApply" ? "applied" : "rejected",
		path: "Wiki\\Notes\\A.md",
	}));
	ctx.backend.knowledgeRead = mockKb(query, act);
	const handlers = createKnowledgeHandlers(ctx);

	const resolve = (...a: unknown[]) => invoke(handlers, "knowledge.resolveProposal", ...a);
	for (const opts of [undefined, {}, { proposalHash: "" }])
		await expectErr(resolve(UUID_A, "accept", opts), "INVALID_ARGS");
	await expectErr(resolve(UUID_A, "accept", { proposalHash: "hash-stale" }), "CONFLICT");
	expect(act).not.toHaveBeenCalled();

	expect(await resolve(UUID_A, "accept", { proposalHash: "hash-live", projectCwd: projA })).toEqual({
		id: UUID_A,
		status: "applied",
		targetPath: "Wiki/Notes/A.md",
	});
	expect(act).toHaveBeenCalledWith(
		"reviewApply",
		{ revision: 9, id: UUID_A, expectedProposalHash: "hash-live" },
		projA,
	);
	expect(await resolve(UUID_A, "reject")).toEqual({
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
	await expectErr(resolve(UUID_A, "accept", { proposalHash: "hash-live" }), "CONFLICT");
});

it("blocks UUID path injection, invalid decisions/options, private agentDir, and symlink escapes", async () => {
	const { ctx, agentDir, projA, outside } = await createFixture();
	const [linkToOutside, linkToAgent, danglingLink] = [
		join(projA, "link-outside"),
		join(projA, "link-agent"),
		join(projA, "dangling-link"),
	];
	await Promise.all([
		mkdir(join(outside, "sub"), { recursive: true }),
		symlink(outside, linkToOutside),
		symlink(agentDir, linkToAgent),
		symlink(join(outside, "missing-target"), danglingLink),
	]);
	ctx.backend.knowledgeRead = mockKb(vi.fn());
	const handlers = createKnowledgeHandlers(ctx);

	for (const badId of ["", "../etc/passwd", "a/b", "not-a-uuid", `${UUID_A}\n`, 123]) {
		await expectErr(invoke(handlers, "knowledge.previewProposal", badId), "INVALID_ARGS");
		await expectErr(invoke(handlers, "knowledge.resolveProposal", badId, "accept"), "INVALID_ARGS");
	}
	for (const args of [
		[UUID_A, "approve"],
		[UUID_A, "accept", "bad-opts"],
		[UUID_A, "accept", { proposalHash: "has space" }],
	])
		await expectErr(invoke(handlers, "knowledge.resolveProposal", ...args), "INVALID_ARGS");

	const cases: [string, string][] = [
		["", "INVALID_PATH"],
		["relative/proj", "INVALID_PATH"],
		[`${projA}\0bad`, "INVALID_PATH"],
		[danglingLink, "INVALID_PATH"],
		[agentDir, "PRIVATE_PATH"],
		[join(agentDir, "sub"), "PRIVATE_PATH"],
		[linkToAgent, "PRIVATE_PATH"],
		[join(linkToAgent, "sub"), "PRIVATE_PATH"],
		[outside, "PATH_OUTSIDE_WORKSPACE"],
		[linkToOutside, "PATH_OUTSIDE_WORKSPACE"],
		[join(linkToOutside, "sub"), "PATH_OUTSIDE_WORKSPACE"],
	];
	for (const method of [
		"knowledge.listProposals",
		"knowledge.previewProposal",
		"knowledge.resolveProposal",
	]) {
		for (const [cwd, code] of cases) {
			const call =
				method === "knowledge.listProposals"
					? invoke(handlers, method, cwd)
					: method === "knowledge.previewProposal"
						? invoke(handlers, method, UUID_A, cwd)
						: invoke(handlers, method, UUID_A, "accept", { proposalHash: "h", projectCwd: cwd });
			await expectErr(call, code);
		}
	}
});

it("blocks protected system, home, daily, and Windows drive-letter case-folded roots", async () => {
	const { ctx, projA } = await createFixture();
	const [homeReal, tmpReal] = [await realpath(homedir()), await realpath(tmpdir())];
	const broad = createKnowledgeHandlers({ ...ctx, workspaceRoots: new Set([projA, homeReal, tmpReal]) });
	for (const p of ["~", homeReal.toUpperCase(), tmpdir(), join(homeReal, ".drone", "daily")])
		await expectErr(invoke(broad, "knowledge.listProposals", p), "INVALID_PATH");
	const win = {
		platform: "win32",
		home: "C:\\Users\\Alice",
		daily: "C:\\Users\\Alice\\.drone\\daily",
		tmp: "C:\\Temp",
	} as const;
	for (const p of "c:\\|c:\\users\\alice|C:\\USERS|c:\\windows|c:\\Windows\\System32|c:\\temp".split("|"))
		expect(isProtectedPath(p, win)).toBe(true);
	expect(isProtectedPath("c:\\Users\\Alice\\Projects\\Lab", win)).toBe(false);
	const mac = {
		platform: "darwin",
		home: "/Users/alice",
		daily: "/Users/alice/.drone/daily",
		tmp: "/tmp",
	} as const;
	expect(isProtectedPath("/SYSTEM", mac)).toBe(true);
});

it("enforces projectTrust boundaries, rejects file/missing projectCwd, and maps preview/disappeared conflicts", async () => {
	const { ctx, projA, projB } = await createFixture();
	const [regularFile, missingDir] = [join(projA, "note.md"), join(projA, "does-not-exist")];
	await writeFile(regularFile, "# not a dir\n");
	const query = vi.fn(async (q: string, _input: Record<string, unknown>, cwd?: string) => {
		if (q === "binding") return { vault: "/vault", revision: 5 };
		if (q === "reviews") {
			const isA = cwd === projA;
			return {
				items: [
					{
						id: isA ? UUID_A : UUID_B,
						path: isA ? "Wiki\\./A.md" : "Wiki\\B.md",
						title: isA ? "Trusted Note" : "Untrusted Note",
						proposalHash: isA ? "hash-a" : "hash-b",
						status: "pending",
					},
				],
			};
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
	ctx.backend.knowledgeRead = mockKb(query, act);
	ctx.backend.projectTrust = { read } as unknown as NshHostContext["backend"]["projectTrust"];
	const handlers = createKnowledgeHandlers(ctx);
	const listed = (await invoke(handlers, "knowledge.listProposals")) as KnowledgeProposal[];
	expect(listed).toHaveLength(1);
	expect(listed[0]).toMatchObject({ id: UUID_A, targetPath: "Wiki/A.md" });
	expect(query).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), projB);
	for (const call of [
		() => invoke(handlers, "knowledge.listProposals", projB),
		() => invoke(handlers, "knowledge.previewProposal", UUID_B, projB),
		() =>
			invoke(handlers, "knowledge.resolveProposal", UUID_B, "accept", {
				proposalHash: "hash-b",
				projectCwd: projB,
			}),
	])
		await expectErr(call(), "UNTRUSTED");
	for (const p of [regularFile, missingDir])
		await expectErr(invoke(handlers, "knowledge.listProposals", p), "INVALID_PATH");
	await expectErr(invoke(handlers, "knowledge.previewProposal", UUID_A, projA), "CONFLICT");
	await expectErr(
		invoke(handlers, "knowledge.resolveProposal", UUID_A, "accept", {
			proposalHash: "hash-a",
			projectCwd: projA,
		}),
		"CONFLICT",
	);
});
