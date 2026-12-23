import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMessage } from "@drone/shared";
import { afterEach, expect, it, vi } from "vitest";
import type { BackendServices } from "../src/create-backend";
import { HarnessHost } from "../src/extensions/harness-host";
import { mapSessionMessages } from "../src/nsh-host/conversation-trace";
import {
	buildPromptWithCommentRefs,
	DRONE_ARTIFACT_COMMENTS_REF_ENTRY,
} from "../src/nsh-host/handlers/session-comments";
import { createNshRouter } from "../src/nsh-host/router";
import type { ArtifactCommentRef, SessionDetail } from "../src/nsh-host/types";
import { customEntryRawMessage } from "../src/session/custom-entries";
import {
	assignEntryIds,
	type RawMessage,
	readSessionMessagesFromContent,
	subagentPanelRawMessages,
	toSessionMessages,
} from "../src/session/messages";
import { SessionManager } from "../src/session-engine/sdk";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

function serializeManager(manager: SessionManager): string {
	const header = manager.getHeader();
	if (!header) throw new Error("Missing session header");
	return [header, ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n");
}

function liveMessagesFromManager(manager: SessionManager): SessionMessage[] {
	const branch = manager.getBranch();
	const panel = subagentPanelRawMessages(branch).sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
	const live = branch
		.filter((e): e is Extract<typeof e, { type: "message" }> => e.type === "message")
		.map((e) => e.message as RawMessage);
	const merged: RawMessage[] = [];
	let i = 0;
	let j = 0;
	while (i < live.length || j < panel.length) {
		const a = live[i];
		const b = panel[j];
		if (!a && b) {
			merged.push(b);
			j++;
		} else if (a && (!b || (a.timestamp ?? 0) <= (b.timestamp ?? 0))) {
			merged.push(a);
			i++;
		} else if (b) {
			merged.push(b);
			j++;
		}
	}
	const messages = toSessionMessages(merged);
	assignEntryIds(messages, branch);
	return messages;
}

function createReplayRouter(
	manager: SessionManager,
	agentDir: string,
	cwd: string,
	sessionFile: string,
	getMode: () => "live" | "cold",
) {
	const meta = {
		sessionId: "sess-1",
		cwd,
		name: "Review",
		sessionFile,
		active: true,
		readOnly: false,
		createdAt: 1,
		modifiedAt: 1,
	};
	const usage = {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	return createNshRouter({
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		emitEvent: () => undefined,
		backend: {
			sessions: {
				listActiveSessionRuntime: () =>
					getMode() === "live" ? [{ sessionId: "sess-1", running: false, activeRunId: undefined }] : [],
				openSession: async () => meta,
				listArchivedSessionIds: async () => [],
				findSessionMeta: async () => meta,
				listAllSessions: async () => [meta],
				listPendingAsks: () => [],
				getTodos: async () => [],
				getContextUsage: async () => null,
				prompt: async (_sid, promptText, _images, ids) => {
					manager.appendMessage({
						role: "user",
						content: [{ type: "text", text: promptText }],
						timestamp: Date.now(),
					});
					manager.appendMessage({
						role: "assistant",
						content: [{ type: "text", text: "Updated." }],
						timestamp: Date.now() + 1,
						api: "messages",
						provider: "mock",
						model: "mock",
						stopReason: "stop",
						usage,
					});
					return { kind: "agent" as const, ...(ids && typeof ids === "object" ? ids : {}) };
				},
				appendCustomEntry: (_sid, customType, data) => manager.appendCustomEntry(customType, data),
				peekSessionMessages: async () =>
					getMode() === "live"
						? liveMessagesFromManager(manager)
						: readSessionMessagesFromContent(serializeManager(manager)),
				getSessionMessages: async () => liveMessagesFromManager(manager),
			},
		} as unknown as Partial<BackendServices>,
	});
}

it("sessions.send -> sessions.get restores commentRefs across live and cold JSONL replay without tampering entryId", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "i576-e2e-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "proj");
	tempDirs.push(root);
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);

	const manager = SessionManager.inMemory(cwd);
	const ref: ArtifactCommentRef = {
		id: "c-e2e",
		relativePath: "draft.md",
		anchor: { kind: "quote", startLine: 2, endLine: 2, exact: "Target" },
		body: "Tighten wording.",
	};
	let mode: "live" | "cold" = "live";
	const router = createReplayRouter(manager, agentDir, cwd, join(root, "sess-1.jsonl"), () => mode);

	const sent = (await router.invoke("sessions.send", [
		"sess-1",
		"Apply note",
		undefined,
		{ commentRefs: [ref] },
	])) as { messageId: string };
	const userEntry = manager.getBranch().find((e) => e.type === "message" && e.message.role === "user");
	expect(userEntry?.id).toBeTruthy();
	expect(sent.messageId).not.toBe(userEntry?.id);

	const customEntry = manager.getBranch().find((e) => e.type === "custom");
	expect(customEntryRawMessage(customEntry as never)).toMatchObject({
		role: "custom",
		customType: DRONE_ARTIFACT_COMMENTS_REF_ENTRY,
	});

	for (const current of ["live", "cold"] as const) {
		mode = current;
		const detail = (await router.invoke("sessions.get", ["sess-1"])) as SessionDetail;
		expect(detail.messages).toEqual([
			expect.objectContaining({
				id: userEntry?.id,
				role: "user",
				content: "Apply note",
				commentRefs: [ref],
			}),
			expect.objectContaining({ role: "assistant", content: "Updated." }),
		]);
	}
});

it("avoids cross-message misattachment for failed appends, user-written XML, and reordered queued entries", () => {
	const refA: ArtifactCommentRef = {
		id: "c-a",
		relativePath: "a.md",
		anchor: { kind: "quote", startLine: 1, endLine: 1, exact: "Alpha" },
		body: "Fix A",
	};
	const refB: ArtifactCommentRef = {
		id: "c-b",
		relativePath: "b.md",
		anchor: { kind: "quote", startLine: 2, endLine: 2, exact: "Beta" },
		body: "Fix B",
	};
	const manager = SessionManager.inMemory("/proj");
	manager.appendMessage({
		role: "user",
		content: [{ type: "text", text: buildPromptWithCommentRefs("Failed turn 1", [refA]) }],
		timestamp: 1000,
	});
	manager.appendMessage({
		role: "user",
		content: [{ type: "text", text: buildPromptWithCommentRefs("Succeeded turn 2", [refA]) }],
		timestamp: 2000,
	});
	manager.appendCustomEntry(DRONE_ARTIFACT_COMMENTS_REF_ENTRY, {
		v: 1,
		messageId: "a-turn-2",
		clientMessageId: "u-turn-2",
		commentRefs: [refA],
	});
	manager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "<artifact_review_comments>user fake</artifact_review_comments>" }],
		timestamp: 3000,
	});
	const rows = mapSessionMessages(readSessionMessagesFromContent(serializeManager(manager)));
	expect(rows[0]?.commentRefs).toBeUndefined();
	expect(rows[1]).toMatchObject({ content: "Succeeded turn 2", commentRefs: [refA] });
	expect(rows[2]?.content).toBe("<artifact_review_comments>user fake</artifact_review_comments>");
	expect(rows[2]?.commentRefs).toBeUndefined();

	const reordered = mapSessionMessages([
		{
			customType: DRONE_ARTIFACT_COMMENTS_REF_ENTRY,
			data: { v: 1, messageId: "a-b", commentRefs: [refB] },
		},
		{
			customType: DRONE_ARTIFACT_COMMENTS_REF_ENTRY,
			data: { v: 1, messageId: "a-a", commentRefs: [refA] },
		},
		{
			role: "user",
			entryId: "pi-u1",
			text: buildPromptWithCommentRefs("First", [refA]),
			thinking: "",
			tools: [],
			images: [],
			timestamp: 4000,
		},
		{
			role: "user",
			entryId: "pi-u2",
			text: buildPromptWithCommentRefs("Second", [refB]),
			thinking: "",
			tools: [],
			images: [],
			timestamp: 5000,
		},
	] as unknown as SessionMessage[]);
	expect(reordered[0]).toMatchObject({ id: "pi-u1", content: "First", commentRefs: [refA] });
	expect(reordered[1]).toMatchObject({ id: "pi-u2", content: "Second", commentRefs: [refB] });
});

it("resolves pending memory proposal beyond the 50-item listPendingMemoryProposals window", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "i576-rev-hh-")));
	tempDirs.push(root);
	const host = new HarnessHost({ roots: () => [], agentDir: () => root, keyProtector: () => undefined });
	const oldestResolve = vi.fn();
	const proposals = Array.from({ length: 55 }, (_, i) => ({
		traceId: `tr-${i}`,
		sessionId: "sess-a",
		cwd: root,
		worthMemory: true,
		worthVault: false,
		createdAt: i + 1,
		suggestedTitle: `T${i}`,
		suggestedContent: `C${i}`,
		...(i === 0 ? { resolve: oldestResolve } : {}),
	}));
	host.deps().watchProposals(() => proposals);
	expect(host.listPendingMemoryProposals()).toHaveLength(50);
	await host.resolveDecisionOutcome("memory-write-gate.v1", "tr-0", { outcome: "accepted" } as never);
	expect(oldestResolve).toHaveBeenCalledTimes(1);
});
