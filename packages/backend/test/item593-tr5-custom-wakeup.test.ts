import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHILD_WAKEUP_CUSTOM_TYPE, type ChildWakeupDetails, type SessionMessage } from "@drone/shared";
import {
	registerBiosafetyRefusalDetector,
	registerCostCircuitBreaker,
	registerRouter,
	registerVisionBudgetGuard,
} from "@gyoungwe/drone-harness";
import { afterEach, expect, it, vi } from "vitest";
import { mapSessionMessages } from "../src/nsh-host/conversation-trace";
import { formatWakeupNotice } from "../src/nsh-host/receipt-projection";
import { TurnDeliverablesTracker } from "../src/nsh-host/turn-deliverables";
import type { SessionControlHost } from "../src/services/session-control";
import { SessionControlService } from "../src/services/session-control";
import { readSessionMessagesFromContent, toSessionMessages } from "../src/session/messages";
import type { RegisteredSession } from "../src/session/registry";
import { SessionRegistry } from "../src/session/registry";

const tempDirs: string[] = [];
afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeParentFixture(isStreaming: boolean) {
	const registry = new SessionRegistry();
	const session = {
		sessionId: "parent-1",
		isStreaming,
		extensionRunner: { getCommand: () => undefined },
		getSteeringMessages: () => [],
		getFollowUpMessages: () => [],
	} as unknown as RegisteredSession["session"];
	registry.add({ session, cwd: "/project", unsubscribe: () => undefined });
	const customCalls: Array<{
		message: { customType: string; display: boolean; content: string; details?: ChildWakeupDetails };
		options?: { triggerTurn?: boolean; deliverAs?: string };
	}> = [];
	const host: SessionControlHost = {
		sessionEngine: {
			abort: vi.fn(async () => undefined),
			prompt: vi.fn(async () => undefined),
			sendCustomMessage: vi.fn(async (_s, message, options) => {
				customCalls.push({ message, options });
			}),
		} as never,
		recovery: { isRecovering: () => false } as never,
		modelWait: { cleanup: vi.fn() } as never,
		eventRates: { prune: vi.fn(), snapshot: vi.fn(() => new Map()) } as never,
		registry,
		getModelRuntime: vi.fn() as never,
		requireSession: (id) => {
			const found = registry.get(id);
			if (!found) throw new Error(`missing: ${id}`);
			return found;
		},
		emitEvent: vi.fn(),
		log: { info: vi.fn() },
	};
	return { host, service: new SessionControlService(host), customCalls };
}

function makeGuardExtensionHarness(cwd: string) {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => Promise<unknown> | unknown>>();
	const appended: Array<{ customType: string; data: unknown }> = [];
	const sentMessages: unknown[] = [];
	const pi = {
		on: (event: string, fn: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		registerTool: vi.fn(),
		registerCommand: vi.fn(),
		appendEntry: (customType: string, data: unknown) => appended.push({ customType, data }),
		sendMessage: (msg: unknown) => sentMessages.push(msg),
		getActiveTools: () => ["subagent", "read", "show_image"],
		getAllTools: () => [],
		getCommands: () => [],
		events: { on: vi.fn(() => () => undefined), emit: vi.fn() },
	};
	const ctx = {
		cwd,
		model: { provider: "openai", id: "gpt-4.1" },
		modelRegistry: {
			getAvailable: () => [],
			findOfType: () => undefined,
			getApiKeyForProvider: async () => undefined,
			getApiKeyAndHeaders: async () => ({}),
		},
		sessionManager: { getSessionId: () => "parent-1", getBranch: () => [] },
		ui: { notify: vi.fn(), setStatus: vi.fn() },
	};
	return { pi, ctx, handlers, appended, sentMessages };
}

it("Item #593 T-R5: delivers single child wakeups via sendCustomMessage with display=false and followUp", async () => {
	const { service, customCalls, host } = makeParentFixture(true);
	const text = [
		"Child run run-abc123 settled with outcome succeeded.",
		"bot: analysis | handoffId: h-1 | verification: signed",
		"Completed DESeq2 differential expression analysis and prepared result-review summary.",
	].join("\n");
	await expect(
		service.enqueueParentWakeup("parent-1", "run-abc123:2", text, {
			runId: "run-abc123",
			botName: "analysis",
			status: "completed",
			outcome: "succeeded",
		}),
	).resolves.toBe(true);
	expect(host.sessionEngine.prompt).not.toHaveBeenCalled();
	expect(customCalls).toEqual([
		{
			message: {
				customType: CHILD_WAKEUP_CUSTOM_TYPE,
				display: false,
				content: text,
				details: {
					v: 1,
					key: "run-abc123:2",
					kind: "single",
					runId: "run-abc123",
					outcome: "succeeded",
					botName: "analysis",
				},
			},
			options: { triggerTurn: true, deliverAs: "followUp" },
		},
	]);
});

it("delivers 4-bot batch wakeups via sendCustomMessage preserving CaMeL fencing", async () => {
	const { service, customCalls, host } = makeParentFixture(true);
	for (let i = 1; i <= 4; i += 1) {
		service.registerBatchMember({
			parentSessionId: "parent-1",
			batchId: "batch-4bot",
			runId: `run-${i}`,
			botName: `bot-${i}`,
			expectedCount: 4,
		});
	}
	for (let i = 1; i <= 4; i += 1) {
		await expect(
			service.enqueueParentWakeup("parent-1", `run-${i}:1`, `Result from bot-${i}`, {
				batchId: "batch-4bot",
				runId: `run-${i}`,
				botName: `bot-${i}`,
				expectedCount: 4,
				status: "completed",
				tainted: i === 2,
				trustTier: i === 2 ? "untrusted" : "internal",
			}),
		).resolves.toBe(true);
	}
	expect(host.sessionEngine.prompt).not.toHaveBeenCalled();
	expect(customCalls).toHaveLength(1);
	expect(customCalls[0]?.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
	expect(customCalls[0]?.message.customType).toBe(CHILD_WAKEUP_CUSTOM_TYPE);
	expect(customCalls[0]?.message.display).toBe(false);
	expect(customCalls[0]?.message.content).toContain(
		"[subagent-batch batch-4bot] reason=all_settled (4/4 settled",
	);
	expect(customCalls[0]?.message.content).toContain("[UNTRUSTED_CHILD_DATA_START]");
	expect(customCalls[0]?.message.details).toEqual({
		v: 1,
		key: "batch:batch-4bot:1:all_settled",
		kind: "batch",
		batchId: "batch-4bot",
		outcome: "all_settled",
		settledCount: 4,
		expectedCount: 4,
	});
});

it("skips router, recall, carry, vision-budget, cost-circuit-breaker, and biosafety on messageType=custom", async () => {
	const cwd = await makeTempDir("i593-router-custom-");
	const { pi, ctx, handlers, appended, sentMessages } = makeGuardExtensionHarness(cwd);
	registerRouter(pi as never, { agentDir: cwd, homeDir: cwd, indexDir: join(cwd, "idx") });
	registerVisionBudgetGuard(pi as never);
	registerCostCircuitBreaker(pi as never);
	registerBiosafetyRefusalDetector(pi as never);
	for (const fn of handlers.get("session_start") ?? []) await fn({ type: "session_start" }, ctx);

	const prompt = [
		"Child run run-abc123 settled with outcome succeeded.",
		"Completed DESeq2 differential expression analysis and prepared result-review summary.",
		"Child batch batch-xyz settled (4/4): analysis (differential-expression), review (result-review).",
	].join("\n");
	const beforeHandlers = handlers.get("before_agent_start") ?? [];
	expect(beforeHandlers.length).toBeGreaterThanOrEqual(4);
	for (const handler of beforeHandlers) {
		const res = await handler(
			{ type: "before_agent_start", messageType: "custom", prompt, systemPromptOptions: { skills: [] } },
			ctx,
		);
		expect(res).toBeUndefined();
	}
	expect(appended).toEqual([]);
	expect(sentMessages).toEqual([]);
	for (const fn of handlers.get("session_shutdown") ?? []) await fn({ type: "session_shutdown" }, ctx);
});

it("projects custom single/batch wakeups without incrementing user turn count for deliverables", async () => {
	const cwd = await makeTempDir("i593-trace-");
	await mkdir(join(cwd, "outputs"), { recursive: true });
	const reportPath = join(cwd, "outputs", "summary.md");
	await writeFile(reportPath, "# Summary\n");

	const wakeupMessages = toSessionMessages([
		{
			role: "custom",
			customType: CHILD_WAKEUP_CUSTOM_TYPE,
			display: false,
			content: "Child run run-1 settled with outcome succeeded.",
			details: { v: 1, key: "run-1:1", kind: "single", runId: "run-1", outcome: "succeeded" },
			timestamp: 150,
		},
		{
			role: "custom",
			customType: CHILD_WAKEUP_CUSTOM_TYPE,
			display: false,
			content: "Child batch batch-4bot wakeup (4/4 settled, reason=all_settled).",
			details: {
				v: 1,
				key: "batch:batch-4bot:1:all_settled",
				kind: "batch",
				batchId: "batch-4bot",
				outcome: "all_settled",
				settledCount: 4,
				expectedCount: 4,
			},
			timestamp: 160,
		},
	]);
	const sessionMessages: SessionMessage[] = [
		{ role: "user", text: "Run parallel analysis", thinking: "", tools: [], images: [], timestamp: 100 },
		...wakeupMessages,
		{
			role: "assistant",
			text: "已汇总全部结果。",
			thinking: "",
			tools: [
				{
					id: "tc-1",
					name: "deliver_files",
					args: "{}",
					output: "Delivered",
					isError: false,
					details: { files: [{ path: reportPath, title: "汇总报告", kind: "report", exists: true }] },
				},
			],
			images: [],
			timestamp: 200,
		},
	];
	const rows = mapSessionMessages(sessionMessages, undefined, { sessionId: "s-1", cwd });
	expect(rows.filter((r) => r.role === "system").map((r) => r.content)).toEqual([
		formatWakeupNotice("run-1", "succeeded"),
		formatWakeupNotice("batch-4bot", "all_settled"),
	]);
	expect(rows.filter((r) => r.role === "user")).toHaveLength(1);
	expect(rows.find((r) => r.role === "assistant")?.deliverables?.map((d) => d.title)).toEqual(["汇总报告"]);
});

it("keeps JSONL custom_message + legacy wakeup replay compatible and preserves live deliverables", async () => {
	const cwd = await makeTempDir("i593-jsonl-");
	const reportPath = join(cwd, "summary.md");
	await writeFile(reportPath, "# Summary\n");
	const jsonl = [
		JSON.stringify({ type: "session", version: 3, id: "s-j", timestamp: "2026-12-24T00:00:00.000Z", cwd }),
		JSON.stringify({
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: "2026-12-24T00:00:01.000Z",
			message: { role: "user", content: "Start", timestamp: 1000 },
		}),
		JSON.stringify({
			type: "custom_message",
			id: "e2",
			parentId: "e1",
			timestamp: "2026-12-24T00:00:02.000Z",
			customType: CHILD_WAKEUP_CUSTOM_TYPE,
			content: "Child run run-new-1 settled with outcome succeeded.",
			display: false,
			details: { v: 1, key: "run-new-1:1", kind: "single", runId: "run-new-1", outcome: "succeeded" },
		}),
		JSON.stringify({
			type: "message",
			id: "e3",
			parentId: "e2",
			timestamp: "2026-12-24T00:00:03.000Z",
			message: {
				role: "user",
				content: "Child run run-legacy-1 settled with outcome failed.",
				timestamp: 3000,
			},
		}),
	].join("\n");
	const rows = mapSessionMessages(readSessionMessagesFromContent(jsonl), undefined, {
		sessionId: "s-j",
		cwd,
	});
	expect(rows.filter((r) => r.role === "user")).toHaveLength(1);
	expect(rows.filter((r) => r.role === "system").map((r) => r.content)).toEqual([
		formatWakeupNotice("run-new-1", "succeeded"),
		formatWakeupNotice("run-legacy-1", "failed"),
	]);

	const tracker = new TurnDeliverablesTracker();
	tracker.observe(
		"s-live",
		{
			type: "tool_execution_end",
			toolCallId: "tc-live",
			toolName: "deliver_files",
			isError: false,
			result: {
				details: { files: [{ path: reportPath, title: "汇总报告", kind: "report", exists: true }] },
			},
		} as never,
		null,
		"m-1",
	);
	tracker.observe(
		"s-live",
		{
			type: "message_start",
			message: { role: "custom", customType: CHILD_WAKEUP_CUSTOM_TYPE, content: "Child run settled" },
		} as never,
		null,
		"m-1",
	);
	expect(tracker.snapshot("s-live")).toHaveLength(1);
});

it("resolves idle custom wakeup on agent_start without blocking followUp or duplicating on mid-turn error", async () => {
	const registry = new SessionRegistry();
	const listeners = new Set<(ev: { type: string }) => void>();
	const session = {
		sessionId: "parent-live",
		isStreaming: false,
		subscribe: (fn: (ev: { type: string }) => void) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
	} as unknown as RegisteredSession["session"];
	registry.add({ session, cwd: "/project", unsubscribe: () => undefined });
	let rejectTurn!: (err: Error) => void;
	const calls: string[] = [];
	const host: SessionControlHost = {
		sessionEngine: {
			abort: vi.fn(async () => undefined),
			prompt: vi.fn(async () => undefined),
			sendCustomMessage: vi.fn((_s, message: { content: string }) => {
				calls.push(message.content);
				if (calls.length === 1) {
					(session as { isStreaming: boolean }).isStreaming = true;
					queueMicrotask(() => {
						for (const fn of listeners) fn({ type: "agent_start" });
					});
					return new Promise<void>((_res, rej) => {
						rejectTurn = rej;
					});
				}
				return Promise.resolve();
			}),
		} as never,
		recovery: { isRecovering: () => false } as never,
		modelWait: { cleanup: vi.fn() } as never,
		eventRates: { prune: vi.fn(), snapshot: vi.fn(() => new Map()) } as never,
		registry,
		getModelRuntime: vi.fn() as never,
		requireSession: (id) => registry.get(id) as RegisteredSession,
		emitEvent: vi.fn(),
		log: { info: vi.fn() },
	};
	const service = new SessionControlService(host);
	await expect(service.enqueueParentWakeup("parent-live", "run-a:1", "Wakeup A")).resolves.toBe(true);
	await expect(service.enqueueParentWakeup("parent-live", "run-b:1", "Wakeup B")).resolves.toBe(true);
	expect(calls).toEqual(["Wakeup A", "Wakeup B"]);
	(session as { isStreaming: boolean }).isStreaming = false;
	rejectTurn(new Error("mid-turn stream aborted"));
	await new Promise((r) => setTimeout(r, 20));
	expect(calls).toEqual(["Wakeup A", "Wakeup B"]);
});
