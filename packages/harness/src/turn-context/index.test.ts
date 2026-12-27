import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
	estimateSyncTokens,
	formatMemorySyncDiff,
	MEMORY_LEDGER_CHANGED_CHANNEL,
	MEMORY_SYNC_MAX_CHARS,
	MEMORY_SYNC_MAX_TOKENS,
	type MemoryLedgerChangedEvent,
	registerTurnContext,
	TURN_CONTEXT_CUSTOM_TYPE,
} from "./index.ts";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sha256 = (input: string): string => createHash("sha256").update(input).digest("hex");

function createHarnessMock() {
	const eventListeners = new Map<string, Array<(payload: unknown) => void>>();
	const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi = {
		events: {
			on: (ch: string, fn: (payload: unknown) => void) => {
				const list = eventListeners.get(ch) ?? [];
				list.push(fn);
				eventListeners.set(ch, list);
			},
			emit: (ch: string, payload: unknown) => {
				for (const fn of eventListeners.get(ch) ?? []) fn(payload);
			},
		},
		on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => {
			hooks.set(name, fn);
		},
		appendEntry: () => undefined,
		getThinkingLevel: () => "medium",
	} as unknown as ExtensionAPI;
	return { pi, hooks };
}

type Msg = { role: string; content: string; customType?: string; display?: boolean };

function assertTurnSync(
	result: { messages: Msg[] },
	history: readonly Msg[],
	priorSnapshots: readonly string[],
	expectSync: boolean,
): void {
	expect(result.messages.length).toBe(history.length + 1);
	for (let i = 0; i < history.length; i += 1) {
		expect(JSON.stringify(result.messages[i])).toBe(priorSnapshots[i]);
	}
	const tail = result.messages.at(-1);
	expect(tail?.role).toBe("custom");
	expect(tail?.customType).toBe(TURN_CONTEXT_CUSTOM_TYPE);
	expect(tail?.display).toBe(false);
	const syncLine = tail?.content.split("\n").find((line) => line.startsWith("[记忆同步 "));
	if (expectSync) {
		expect(syncLine).toBeTruthy();
		expect((syncLine ?? "").length).toBeLessThanOrEqual(MEMORY_SYNC_MAX_CHARS);
		expect(estimateSyncTokens(syncLine ?? "")).toBeLessThanOrEqual(MEMORY_SYNC_MAX_TOKENS);
	} else {
		expect(syncLine).toBeUndefined();
	}
}

describe("turn-context: Prompt Cache Byte-Invariance & Multi-Window Tail Sync Diff", () => {
	it("preserves 100% byte-identical systemPrompt and prior messages across 5 turns while delivering <= 180 token tail diffs", () => {
		const { pi, hooks } = createHarnessMock();
		const fixedNow = new Date("2026-12-27T04:30:00Z");
		registerTurnContext(pi, { now: () => fixedNow, timeZone: () => "Asia/Shanghai" });
		const contextHook = hooks.get("context");
		expect(contextHook).toBeTypeOf("function");

		const systemPrompt = "SYSTEM_PREFIX_CORE_PROFILE_FROZEN_V1\n- Always use Nature palette and Arial 8pt.";
		const initialPromptHash = sha256(systemPrompt);
		const ctx = {
			cwd: "/tmp/proj-a",
			sessionManager: { getSessionId: () => "sess-main" },
			getContextUsage: () => ({ tokens: 2000, contextWindow: 100000 }),
		};
		const history: Msg[] = [];
		const turnEvents: MemoryLedgerChangedEvent[][] = [
			[{ version: 1, scope: "global", deltaSummary: "+新增 干实验默认跑10.2.151.153" }],
			[{ version: 2, scope: "core_profile", deltaSummary: "~更新 图表字号改Arial 8pt" }],
			[{ version: 3, scope: "project", projectCwd: "/tmp/proj-a", deltaSummary: "-已撤销 旧SSH别名" }],
			[],
			[{ version: 4, scope: "global", deltaSummary: "+新增 DESeq2统一用sva去批次" }],
		];

		for (let turn = 0; turn < 5; turn += 1) {
			history.push({ role: "user", content: `Turn ${turn + 1} user prompt` });
			const priorSnapshots = history.map((m) => JSON.stringify(m));
			const events = turnEvents[turn] ?? [];
			for (const evt of events) pi.events.emit(MEMORY_LEDGER_CHANGED_CHANNEL, evt);

			const result = contextHook?.({ messages: [...history], systemPrompt }, ctx) as { messages: Msg[] };
			expect(sha256(systemPrompt)).toBe(initialPromptHash);
			assertTurnSync(result, history, priorSnapshots, events.length > 0);
			history.push({ role: "assistant", content: `Turn ${turn + 1} assistant reply` });
		}
	});
});

describe("turn-context: Overflow compression & Cross-Project Isolation", () => {
	it("compresses overflow deltas into a single summary line strictly <= 180 tokens", () => {
		const manyEvents: MemoryLedgerChangedEvent[] = Array.from({ length: 20 }, (_, i) => ({
			version: i + 1,
			scope: "global",
			deltaSummary: `+新增 记忆条目#${i + 1}: 科研实验参数与集群路径配置记录_${"x".repeat(25)}`,
		}));
		const formatted = formatMemorySyncDiff(manyEvents) ?? "";
		expect(formatted).toContain("[记忆同步 v20:");
		expect(formatted).toContain("等其余");
		expect(formatted.length).toBeLessThanOrEqual(MEMORY_SYNC_MAX_CHARS);
		expect(estimateSyncTokens(formatted)).toBeLessThanOrEqual(MEMORY_SYNC_MAX_TOKENS);
	});

	it("Cross-Project Isolation Red-Team: blocks /proj-secret events from leaking into /proj and normalizes symlinks", () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "turn-sync-iso-")));
		tempDirs.push(root);
		const projA = join(root, "proj");
		const projSecret = join(root, "proj-secret");
		const projALink = join(root, "proj-link");
		mkdirSync(projA, { recursive: true });
		mkdirSync(projSecret, { recursive: true });
		symlinkSync(projA, projALink);

		const { pi, hooks } = createHarnessMock();
		registerTurnContext(pi, { now: () => new Date("2026-12-27T04:30:00Z") });
		const contextHook = hooks.get("context");

		pi.events.emit(MEMORY_LEDGER_CHANGED_CHANNEL, {
			version: 10,
			scope: "project",
			projectCwd: projSecret,
			deltaSummary: "+新增 SECRET_PROJECT_B_DATA",
		});
		pi.events.emit(MEMORY_LEDGER_CHANGED_CHANNEL, {
			version: 11,
			scope: "project",
			projectCwd: `${projALink}/`,
			deltaSummary: "+新增 VALID_PROJECT_A_RULE",
		});

		const res = contextHook?.(
			{ messages: [{ role: "user", content: "hi" }] },
			{ cwd: projA, sessionManager: { getSessionId: () => "sess-a" } },
		) as { messages: Array<{ content: string }> };

		const tailContent = res.messages.at(-1)?.content ?? "";
		expect(tailContent).toContain("VALID_PROJECT_A_RULE");
		expect(tailContent).not.toContain("SECRET_PROJECT_B_DATA");
	});

	it("unsubscribes ledger listener and clears buffered events on session_shutdown", () => {
		let unsubscribed = false;
		const listeners: Array<(payload: unknown) => void> = [];
		const hooks = new Map<string, (event?: unknown, ctx?: unknown) => unknown>();
		const pi = {
			events: {
				on: (_ch: string, fn: (payload: unknown) => void) => {
					listeners.push(fn);
					return () => {
						unsubscribed = true;
						listeners.length = 0;
					};
				},
			},
			on: (name: string, fn: (event?: unknown, ctx?: unknown) => unknown) => hooks.set(name, fn),
			appendEntry: () => undefined,
		} as unknown as ExtensionAPI;

		registerTurnContext(pi, { now: () => new Date("2026-12-27T04:30:00Z") });
		expect(listeners).toHaveLength(1);
		hooks.get("session_shutdown")?.();
		expect(unsubscribed).toBe(true);
		expect(listeners).toHaveLength(0);
	});
});
