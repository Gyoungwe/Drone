import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
	CONTEXT_EVICTED_EVENT,
	createEvapState,
	DEFAULT_EVAP_CONFIG,
	EVAP_BATCH_ENTRY,
	type EvapConfig,
	type EvapWireMessage,
	evapConfigFile,
	evaporateWire,
	IMAGE_STUB_TEXT,
	inspectParts,
	RESEARCH_CONTEXT_EVICTED_EVENT,
	readContextManagerMode,
	readEvapConfig,
	registerEvapExtension,
	writeContextManagerMode,
} from "../src/evaporation/index.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

async function makeTempDir(prefix: string): Promise<string> {
	await mkdir("/tmp/T779a", { recursive: true });
	const dir = await mkdtemp(join("/tmp/T779a", prefix));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

describe("evaporation core & split modules", () => {
	const cfg: EvapConfig = {
		...DEFAULT_EVAP_CONFIG,
		tiers: { snip: 50, prune: 80, summarize: 95 },
		budgetTokens: 2000,
		protectionTokens: 200,
		headTailThreshold: 100,
	};

	it("snips old read outputs at Tier 1 and upgrades to stub at Tier 2 while protecting tail", () => {
		const bigRead = Array.from({ length: 60 }, (_, i) => `line-${i + 1}: ${"x".repeat(40)}`).join("\n");
		const wire: EvapWireMessage[] = [
			{ role: "user", content: "read the file" },
			{
				role: "toolResult",
				toolCallId: "tc-old-read",
				toolName: "read",
				content: [{ type: "text", text: bigRead }],
			},
			{
				role: "toolResult",
				toolCallId: "tc-recent",
				toolName: "read",
				content: [{ type: "text", text: "recent tail ".repeat(100) }],
			},
		];
		const state = createEvapState();

		// Tier 1 (60% usage)
		const r1 = evaporateWire(wire, state, cfg, { windowTokens: 2000, usageTokens: 1200 });
		expect(r1.batch.tier).toBe(1);
		expect(r1.batch.snipped).toBe(1);
		expect(r1.messages).not.toBe(wire);
		const snippedText =
			((r1.messages[1]?.content as Array<{ text: string }> | undefined) ?? [])[0]?.text ?? "";
		expect(snippedText).toContain("已截断");

		// Tier 2 (90% usage) upgrades snip -> stub monotonically
		const r2 = evaporateWire(wire, state, cfg, { windowTokens: 2000, usageTokens: 1800 });
		expect(r2.batch.pruned).toBe(1);
		const stubText = ((r2.messages[1]?.content as Array<{ text: string }> | undefined) ?? [])[0]?.text ?? "";
		expect(stubText).toContain("输出已淘汰");
		expect(inspectParts(wire, state, cfg).find((p) => p.toolCallId === "tc-old-read")?.level).toBe("stub");
	});

	it("replaces evicted images with IMAGE_STUB_TEXT at Tier 2", () => {
		const wire: EvapWireMessage[] = [
			{
				role: "toolResult",
				toolCallId: "tc-img",
				toolName: "read",
				content: [{ type: "image", data: "a".repeat(200), mimeType: "image/png" }],
			},
			{ role: "user", content: "recent ".repeat(150) },
		];
		const state = createEvapState();
		const res = evaporateWire(wire, state, cfg, { windowTokens: 2000, usageTokens: 1800 });
		expect(res.batch.pruned).toBeGreaterThan(0);
		expect(((res.messages[0]?.content as Array<{ text: string }> | undefined) ?? [])[0]?.text).toBe(
			IMAGE_STUB_TEXT,
		);
	});
});

describe("evaporation config (<agentDir>/drone/evaporation.json + legacy fallback)", () => {
	it("reads legacy settings.json fallback and writes atomically to drone/evaporation.json", async () => {
		const agentDir = await makeTempDir("evap-cfg-");
		await writeFile(
			join(agentDir, "settings.json"),
			JSON.stringify({ contextEvaporation: { enabled: false, budgetTokens: 123456 } }),
		);
		expect(readContextManagerMode(agentDir)).toBe("off");
		expect(readEvapConfig(agentDir).budgetTokens).toBe(123456);

		writeContextManagerMode(agentDir, "evaporation");
		expect(readContextManagerMode(agentDir)).toBe("evaporation");
		await writeFile(evapConfigFile(agentDir), '{"enabled":false,"tiers":{"snip":20}}');
		expect(readContextManagerMode(agentDir)).toBe("off");
		expect(readEvapConfig(agentDir).tiers.snip).toBe(20);
		await writeFile(evapConfigFile(agentDir), "{");
		expect(() => writeContextManagerMode(agentDir, "off")).toThrow();
		expect(evapConfigFile(agentDir)).toBe(join(agentDir, "drone", "evaporation.json"));
	});
});

describe("evaporation extension (pi-core:host.context-evicted + drone-evap-batch)", () => {
	it("emits pi-core:host.context-evicted and appends drone-evap-batch on eviction", async () => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>();
		const appended: Array<{ type: string; data: unknown }> = [];
		const bus = createEventBus();
		const evictedEvents: unknown[] = [];
		const researchEvictedEvents: unknown[] = [];
		bus.on(CONTEXT_EVICTED_EVENT, (payload) => evictedEvents.push(payload));
		bus.on(RESEARCH_CONTEXT_EVICTED_EVENT, (payload) => researchEvictedEvents.push(payload));

		const pi = {
			events: bus,
			on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => {
				handlers.set(event, fn);
				return () => undefined;
			},
			appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
		} as unknown as ExtensionAPI;

		const cfg: EvapConfig = {
			...DEFAULT_EVAP_CONFIG,
			tiers: { snip: 50, prune: 80, summarize: 95 },
			budgetTokens: 2000,
			protectionTokens: 100,
			headTailThreshold: 100,
		};
		registerEvapExtension(pi, { isEnabled: () => true, getConfig: () => cfg });

		const ctx = {
			model: { contextWindow: 2000 },
			sessionManager: { getSessionId: () => "sess-evap" },
			getContextUsage: () => ({ tokens: 1300, contextWindow: 2000 }),
		};
		await handlers.get("session_start")?.({}, ctx);

		const bigRead = Array.from({ length: 50 }, (_, i) => `row-${i}: ${"z".repeat(40)}`).join("\n");
		const out = await handlers.get("context")?.(
			{
				messages: [
					{
						role: "toolResult",
						toolCallId: "tc-evict-1",
						toolName: "read",
						content: [{ type: "text", text: bigRead }],
					},
					{ role: "user", content: "keep ".repeat(100) },
				],
			},
			ctx,
		);
		expect(out).toBeDefined();
		expect(appended.some((e) => e.type === EVAP_BATCH_ENTRY)).toBe(true);
		expect(evictedEvents).toEqual([{ v: 1, sessionId: "sess-evap", toolCallIds: ["tc-evict-1"] }]);
		expect(researchEvictedEvents).toEqual([{ v: 1, sessionId: "sess-evap", toolCallIds: ["tc-evict-1"] }]);
	});
});
