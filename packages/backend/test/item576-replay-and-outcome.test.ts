import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { HarnessHost } from "../src/extensions/harness-host";
import { mapSessionMessages } from "../src/nsh-host/conversation-trace";
import {
	buildPromptWithCommentRefs,
	DRONE_ARTIFACT_COMMENTS_REF_ENTRY,
} from "../src/nsh-host/handlers/session-comments";
import { customEntryRawMessage } from "../src/session/custom-entries";
import { readSessionMessagesFromContent } from "../src/session/messages";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

it("passes drone:artifact-comments-ref/v1 through custom-entries and restores commentRefs on sessions.get replay", () => {
	const ref = {
		id: "c-ce",
		relativePath: "draft.md",
		anchor: { kind: "quote" as const, startLine: 2, endLine: 2, exact: "Target" },
		body: "Tighten wording.",
	};
	const entry = {
		type: "custom",
		customType: DRONE_ARTIFACT_COMMENTS_REF_ENTRY,
		data: { v: 1, messageId: "u-1", commentRefs: [ref] },
		timestamp: "2026-12-23T00:00:01.000Z",
	};
	expect(customEntryRawMessage(entry)).toMatchObject({
		role: "custom",
		customType: DRONE_ARTIFACT_COMMENTS_REF_ENTRY,
	});
	const jsonl = [
		JSON.stringify({
			type: "session",
			version: 3,
			id: "s1",
			timestamp: "2026-12-23T00:00:00.000Z",
			cwd: "/proj",
		}),
		JSON.stringify({
			type: "message",
			id: "u-1",
			parentId: null,
			timestamp: "2026-12-23T00:00:00.500Z",
			message: { role: "user", content: buildPromptWithCommentRefs("Apply note", [ref]), timestamp: 1000 },
		}),
		JSON.stringify({ ...entry, id: "ce-1", parentId: "u-1" }),
	].join("\n");
	const replayed = readSessionMessagesFromContent(jsonl);
	const userMsg = replayed.find((m) => m.role === "user");
	if (userMsg) userMsg.entryId = "u-1";
	expect(mapSessionMessages(replayed)).toEqual([
		expect.objectContaining({ id: "u-1", role: "user", content: "Apply note", commentRefs: [ref] }),
	]);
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
