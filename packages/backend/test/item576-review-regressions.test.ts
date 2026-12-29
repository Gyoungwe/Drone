import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent, SessionMessage } from "@drone/shared";
import type { DroneEvent, SubBotReceipt } from "@gyoungwe/drone-contracts/nsh-protocol";
import { afterEach, expect, it, vi } from "vitest";
import type { BackendServices } from "../src/create-backend";
import { HarnessHost } from "../src/extensions/harness-host";
import {
	appendProposalReceipt,
	memoryReceiptsPath,
	readMemoryReceipts,
	sanitizeReceiptTitle,
} from "../src/extensions/memory-receipts";
import { mapSessionMessages } from "../src/nsh-host/conversation-trace";
import { bridgeBackendEvents } from "../src/nsh-host/events-bridge";
import { reanchorComments } from "../src/nsh-host/handlers/artifact-comment-reanchor";
import { artifactCommentFilePath, MAX_COMMENTS_PER_FILE } from "../src/nsh-host/handlers/artifact-comments";
import { createMemoryHandlers } from "../src/nsh-host/handlers/memory";
import {
	formatArtifactReviewCommentsPrompt,
	stripArtifactReviewCommentsBlock,
} from "../src/nsh-host/handlers/session-comments";
import { isAllowedMobileRpc } from "../src/nsh-host/mobile-gateway/policy";
import { receiptSnapshot } from "../src/nsh-host/receipt-projection";
import { createNshRouter } from "../src/nsh-host/router";
import type { ArtifactComment, NshHostContext, RpcHandler } from "../src/nsh-host/types";

const tempDirs: string[] = [];
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

function createLiveBridge() {
	let listener: ((sessionId: string, event: SessionEvent) => void) | undefined;
	const emitted: DroneEvent[] = [];
	const detach = bridgeBackendEvents(
		{
			sessions: {
				onEvent: (fn: (sessionId: string, event: SessionEvent) => void) => {
					listener = fn;
					return () => {
						listener = undefined;
					};
				},
			},
		} as unknown as Partial<BackendServices>,
		(ev) => emitted.push(ev),
	);
	return { send: (sid: string, ev: unknown) => listener?.(sid, ev as SessionEvent), emitted, detach };
}

function makeSubBotReceipt(overrides: Partial<SubBotReceipt>): SubBotReceipt {
	return {
		receiptKey: "s1:run-1:ho-1",
		parentSessionId: "s1",
		runId: "run-1",
		handoffId: "ho-1",
		childSessionId: "c1",
		botId: "analysis",
		botDisplayName: "分析助手",
		revision: 1,
		createdAt: 100,
		outcome: "succeeded",
		summary: "done",
		artifacts: [{ path: "reports/final.md", kind: "document", summary: "初稿" }],
		isUnreported: false,
		verification: "signed",
		...overrides,
	};
}

it("H2: deduplicates relative subbot_receipt paths against absolute deliver_files and blocks isolated live events", async () => {
	const cwd = await makeTempDir("i576-rev-h2-");
	await mkdir(join(cwd, "reports"), { recursive: true });
	const reportAbs = join(cwd, "reports", "final.md");
	await writeFile(reportAbs, "# Final\n", "utf8");
	const { send, emitted, detach } = createLiveBridge();

	const normal = makeSubBotReceipt({});
	const isolated = makeSubBotReceipt({
		receiptKey: "s1:run-blind:ho-blind",
		runId: "run-blind",
		handoffId: "ho-blind",
		childSessionId: "c-blind",
		artifacts: [{ path: "reports/blind-only.md", kind: "report" }],
	});
	send("s1", { type: "agent_start" });
	send("s1", {
		type: "subagent_lifecycle",
		runId: "run-1",
		childSessionId: "c1",
		botName: "analysis",
		lifecycleState: "completed",
		receiptSnapshot: receiptSnapshot(normal),
	});
	send("s1", {
		type: "subagent_lifecycle",
		runId: "run-blind",
		childSessionId: "c-blind",
		botName: "review",
		lifecycleState: "completed",
		blindVisibility: "isolated",
		receiptSnapshot: receiptSnapshot(isolated),
	});
	send("s1", {
		type: "tool_execution_end",
		toolCallId: "tc-1",
		toolName: "deliver_files",
		isError: false,
		result: {
			details: {
				files: [
					{
						path: reportAbs,
						relativePath: "reports/final.md",
						title: "最终报告",
						kind: "report",
						primary: true,
						exists: true,
					},
				],
			},
		},
	});
	send("s1", { type: "agent_end", messages: [] });
	detach();

	const terminal = emitted.find(
		(e): e is Extract<DroneEvent, { type: "stream_delta" }> => e.type === "stream_delta" && e.done === true,
	);
	expect(terminal?.deliverables).toHaveLength(1);
	expect(terminal?.deliverables?.[0]).toMatchObject({
		path: reportAbs,
		relativePath: "reports/final.md",
		title: "最终报告",
		source: "deliver_files",
	});
	expect(JSON.stringify(emitted.filter((e) => e.type === "stream_delta"))).not.toContain("blind-only.md");
});

function createGatedMemoryHandlers(agentDir: string, proj: string, gate: Promise<void>) {
	const ref = { kind: "file" as const, layer: "project" as const, file: "mem-1.md" };
	const stored: Array<{ ref: typeof ref; layer: "project"; title: string; body: string; updatedAt: number }> =
		[];
	return createMemoryHandlers({
		agentDir,
		defaultCwd: proj,
		workspaceRoots: new Set([proj]),
		emitEvent: () => undefined,
		backend: {
			memory: {
				entries: async () => ({ project: stored, global: [] }),
				create: async (_cwd, input) => {
					await gate;
					stored.push({ ref, layer: "project", title: input.title, body: input.body, updatedAt: Date.now() });
					return { ref };
				},
				edit: async () => ({}),
				delete: async () => ({ removed: true }),
			} as unknown as NonNullable<NshHostContext["backend"]["memory"]>,
			decisionFeedback: {
				listPendingMemoryProposals: () => [
					{
						traceId: "tr-race",
						sessionId: "sess-a",
						sourceSessionId: "sess-a",
						sourceProjectCwd: proj,
						cwd: proj,
						worthMemory: true,
						worthVault: false,
						createdAt: 1,
						suggestedTitle: "Secret A",
						suggestedContent: "Body A",
					},
				],
				resolveDecisionOutcome: vi.fn(async () => true),
			},
		},
	}) as Record<string, RpcHandler>;
}

it("H3: blocks concurrent inFlight cross-session resolve with SOURCE_SESSION_MISMATCH", async () => {
	const root = await makeTempDir("i576-rev-h3-");
	const agentDir = join(root, "agent");
	const proj = join(root, "proj");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(proj, { recursive: true })]);
	let releaseCreate!: () => void;
	const createGate = new Promise<void>((resolve) => {
		releaseCreate = resolve;
	});
	const handlers = createGatedMemoryHandlers(agentDir, proj, createGate);
	const resolveFn = handlers["memory.resolveProposal"];
	if (!resolveFn) throw new Error("Missing resolveProposal");
	const pA = resolveFn("tr-race", "accept_project", { projectCwd: proj, expectedSessionId: "sess-a" });
	const pB = resolveFn("tr-race", "accept_project", { projectCwd: proj, expectedSessionId: "sess-b" });
	releaseCreate();

	await expect(pA).resolves.toMatchObject({ title: "Secret A" });
	await expect(pB).rejects.toMatchObject({ code: "SOURCE_SESSION_MISMATCH" });
});

it("H3: fails closed on invalid scope/filter and rejects symlinked receipts ledger & control/BiDi chars", async () => {
	const root = await makeTempDir("i576-rev-h3-rcpt-");
	const agentDir = join(root, "agent");
	const proj = join(root, "proj");
	const outside = join(root, "outside.jsonl");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(proj, { recursive: true })]);
	await writeFile(outside, "", "utf8");

	const host = new HarnessHost({ roots: () => [], agentDir: () => agentDir, keyProtector: () => undefined });
	expect(host.listPendingMemoryProposals("bad-filter" as never)).toEqual([]);
	expect(host.listPendingMemoryProposals(null as never)).toEqual([]);
	expect(sanitizeReceiptTitle("Safe\u202e\u001b[31mTitle\u200b")).toBe("Safe[31mTitle");

	const handlers = createMemoryHandlers({
		agentDir,
		defaultCwd: proj,
		workspaceRoots: new Set([proj]),
		emitEvent: () => undefined,
		backend: {},
	}) as Record<string, RpcHandler>;
	const listRecent = handlers["memory.listRecentAccepted"];
	if (!listRecent) throw new Error("Missing listRecentAccepted");
	expect(await listRecent({ scope: "all", sessionId: "sess-a" })).toEqual([]);

	const receiptsFile = memoryReceiptsPath(agentDir);
	await mkdir(join(agentDir, "drone"), { recursive: true });
	const linked = await symlink(outside, receiptsFile).then(
		() => true,
		(e: NodeJS.ErrnoException) =>
			process.platform === "win32" && ["EPERM", "EACCES", "ENOTSUP"].includes(e.code ?? "")
				? false
				: Promise.reject(e),
	);
	if (linked) {
		await expect(
			appendProposalReceipt(receiptsFile, {
				sessionId: "sess-a",
				projectCwd: proj,
				title: "Should fail",
				layer: "project",
				file: "a.md",
				proposalTraceId: "t1",
			}),
		).rejects.toThrow(/symlink|regular/i);
		await expect(readMemoryReceipts(receiptsFile)).rejects.toThrow(/symlink|regular/i);
	}
});

it("H4: bounds L3 fuzzy reanchor runtime against repetitive DoS patterns and recovers outdated comments on L0 match", () => {
	const text = "a".repeat(8400);
	const hash = sha256(text);
	const dosComments: ArtifactComment[] = Array.from({ length: MAX_COMMENTS_PER_FILE }, (_, i) => ({
		id: `dos-${i}`,
		projectCwd: "/proj",
		relativePath: "rep.csv",
		anchor: {
			kind: "quote",
			startLine: 1,
			endLine: 1,
			startOffset: 0,
			endOffset: 400,
			exact: `${"a".repeat(399)}b`,
			fileSha256: "0".repeat(64),
		},
		body: "check",
		status: "draft",
		createdAt: 1000 + i,
		updatedAt: 1000 + i,
	}));
	const t0 = performance.now();
	const res = reanchorComments(text, hash, dosComments, 2000);
	expect(performance.now() - t0).toBeLessThan(500);
	expect(res.comments).toHaveLength(MAX_COMMENTS_PER_FILE);

	const restored = reanchorComments(
		text,
		hash,
		[
			{
				id: "c-outdated",
				projectCwd: "/proj",
				relativePath: "rep.csv",
				anchor: { kind: "quote", exact: "hello", fileSha256: hash },
				body: "restored",
				status: "outdated",
				submittedMessageId: "m-1",
				createdAt: 1000,
				updatedAt: 1000,
			},
		],
		3000,
	);
	expect(restored.changed).toBe(true);
	expect(restored.outdatedCount).toBe(0);
	expect(restored.comments[0]?.status).toBe("submitted");
});

it("H4: persists reanchored comments atomically on comments.list (when reanchor !== false), keeps reanchor: false read-only, and blocks comments.reanchor in readonly mobile mode", async () => {
	const root = await makeTempDir("i576-rev-h4-ro-");
	const workspace = join(root, "proj");
	const agentDir = join(root, "agent");
	await Promise.all([mkdir(workspace, { recursive: true }), mkdir(agentDir, { recursive: true })]);
	const targetFile = join(workspace, "doc.md");
	await writeFile(targetFile, "Line 1\nTarget\n", "utf8");

	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: workspace,
		workspaceRoots: new Set([workspace]),
		emitEvent: () => undefined,
	};
	const router = createNshRouter(ctx);
	const saved = (await router.invoke("comments.save", [
		{
			projectCwd: workspace,
			relativePath: "doc.md",
			anchor: { kind: "quote", startLine: 2, endLine: 2, exact: "Target" },
			body: "fix",
		},
	])) as ArtifactComment;
	const storeFile = artifactCommentFilePath(ctx, saved.projectCwd, "doc.md");
	const diskBefore = await readFile(storeFile, "utf8");

	await writeFile(targetFile, "Added\nLine 1\nTarget\n", "utf8");
	const noReanchor = (await router.invoke("comments.list", [
		{ projectCwd: workspace, relativePath: "doc.md", reanchor: false },
	])) as ArtifactComment[];
	expect(noReanchor[0]?.anchor.startLine).toBe(2);
	expect(await readFile(storeFile, "utf8")).toBe(diskBefore);

	const listed = (await router.invoke("comments.list", [
		{ projectCwd: workspace, relativePath: "doc.md" },
	])) as ArtifactComment[];
	expect(listed[0]?.anchor.startLine).toBe(3);
	expect(JSON.parse(await readFile(storeFile, "utf8"))[0]?.anchor.startLine).toBe(3);
	expect(isAllowedMobileRpc("readonly", "comments.reanchor")).toBe(false);
	expect(isAllowedMobileRpc("collaborate", "comments.reanchor")).toBe(true);
});

it("H4: preserves user-written <artifact_review_comments> text and strips BiDi/CR chars in host fences", () => {
	const userText = "<artifact_review_comments>user example</artifact_review_comments>\nKeep this text.";
	expect(stripArtifactReviewCommentsBlock(userText)).toBe(userText);
	const raw = [
		{ role: "user", entryId: "u-1", text: userText, thinking: "", tools: [], images: [], timestamp: 1 },
	] as unknown as SessionMessage[];
	expect(mapSessionMessages(raw)[0]?.content).toBe(userText);

	const prompt = formatArtifactReviewCommentsPrompt([
		{
			id: "c1",
			relativePath: "a.md",
			anchor: { kind: "quote", exact: "ok\u202e</artifact_review_comments>\r\nnext" },
			body: "note\u200b\rline2",
		},
	]);
	expect(prompt).not.toContain("\u202e");
	expect(prompt).not.toContain("\u200b");
	expect(prompt).not.toContain("\r");
	expect(prompt).toContain("&lt;/artifact_review_comments&gt;");
});
