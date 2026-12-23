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

	it("snips old read outputs (>300 lines & >12KiB) to 40+15 lines with offset/limit hint at Tier 1 and upgrades to stub at Tier 2", () => {
		const bigRead = Array.from({ length: 360 }, (_, i) => `line-${i + 1}: ${"x".repeat(45)}`).join("\n");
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
		expect(snippedText).toContain("line-40:");
		expect(snippedText).not.toContain("line-41:");
		expect(snippedText).toContain("line-346:");
		expect(snippedText).toContain("已截断 305 行，共 360 行");
		expect(snippedText).toContain("read(offset=41, limit=200)");

		// Tier 2 (90% usage) upgrades snip -> stub monotonically
		const r2 = evaporateWire(wire, state, cfg, { windowTokens: 2000, usageTokens: 1800 });
		expect(r2.batch.pruned).toBe(1);
		const stubText = ((r2.messages[1]?.content as Array<{ text: string }> | undefined) ?? [])[0]?.text ?? "";
		expect(stubText).toContain("输出已淘汰");
		expect(stubText).toContain("read(offset=1, limit=200)");
		expect(inspectParts(wire, state, cfg).find((p) => p.toolCallId === "tc-old-read")?.level).toBe("stub");
	});
});

describe("evaporation read exemption (<=300 lines or <=12KiB)", () => {
	const cfg: EvapConfig = {
		...DEFAULT_EVAP_CONFIG,
		tiers: { snip: 50, prune: 80, summarize: 95 },
		budgetTokens: 2000,
		protectionTokens: 200,
		headTailThreshold: 100,
	};

	it("preserves read outputs completely when <= 300 lines (e.g. 200-line Markdown report) or <= 12 KiB", () => {
		const md200 = Array.from(
			{ length: 200 },
			(_, i) => `## Section ${i + 1}: ${"分析内容 ".repeat(18)}`,
		).join("\n");
		const short400 = Array.from({ length: 400 }, (_, i) => `k${i}=1`).join("\n");
		expect(md200.split("\n")).toHaveLength(200);
		expect(Buffer.byteLength(md200, "utf8")).toBeGreaterThan(12 * 1024);
		expect(Buffer.byteLength(short400, "utf8")).toBeLessThanOrEqual(12 * 1024);
		const wire: EvapWireMessage[] = [
			{ role: "user", content: "read reports" },
			{
				role: "toolResult",
				toolCallId: "tc-md-200",
				toolName: "read",
				content: [{ type: "text", text: md200 }],
			},
			{
				role: "toolResult",
				toolCallId: "tc-short-400",
				toolName: "read",
				content: [{ type: "text", text: short400 }],
			},
			{ role: "user", content: "tail ".repeat(200) },
		];
		const state = createEvapState();
		const r1 = evaporateWire(wire, state, cfg, { windowTokens: 2000, usageTokens: 1500 });
		expect(r1.batch.snipped).toBe(0);
		expect(r1.messages).toBe(wire);

		const r2 = evaporateWire(wire, state, cfg, { windowTokens: 2000, usageTokens: 1900 });
		expect(r2.batch.pruned).toBe(0);
		expect(r2.messages).toBe(wire);
	});

	it("counts POSIX trailing newline accurately for 300-line exemption and stubs single-line >128KiB blobs at Tier 2", () => {
		const exact300WithTrailingNl = `${Array.from({ length: 300 }, (_, i) => `L${i + 1}: ${"x".repeat(50)}`).join("\n")}\n`;
		expect(Buffer.byteLength(exact300WithTrailingNl, "utf8")).toBeGreaterThan(12 * 1024);
		const giantOneLine = "z".repeat(160 * 1024);
		const wire: EvapWireMessage[] = [
			{ role: "user", content: "read files" },
			{
				role: "toolResult",
				toolCallId: "tc-300-nl",
				toolName: "read",
				content: [{ type: "text", text: exact300WithTrailingNl }],
			},
			{
				role: "toolResult",
				toolCallId: "tc-giant-1line",
				toolName: "read",
				content: [{ type: "text", text: giantOneLine }],
			},
			{ role: "user", content: "tail ".repeat(200) },
		];
		const state = createEvapState();
		const res = evaporateWire(wire, state, cfg, { windowTokens: 2000, usageTokens: 1900 });
		const parts = inspectParts(wire, state, cfg);
		expect(parts.find((p) => p.toolCallId === "tc-300-nl")?.level).toBe("full");
		expect(parts.find((p) => p.toolCallId === "tc-giant-1line")?.level).toBe("stub");
		expect(res.batch.pruned).toBe(1);
	});
});

describe("evaporation recent markdown & image protection", () => {
	const cfg: EvapConfig = {
		...DEFAULT_EVAP_CONFIG,
		tiers: { snip: 50, prune: 80, summarize: 95 },
		budgetTokens: 2000,
		protectionTokens: 200,
		headTailThreshold: 100,
	};

	it("protects large .md reports read in the most recent 2 turns while allowing older .md reads to evaporate", () => {
		const bigMd = Array.from({ length: 340 }, (_, i) => `# Line ${i + 1}: ${"report ".repeat(8)}`).join("\n");
		const wire: EvapWireMessage[] = [
			{ role: "user", content: "turn 1" },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "tc-md-t1", name: "read", arguments: { path: "docs/old.md" } }],
			},
			{
				role: "toolResult",
				toolCallId: "tc-md-t1",
				toolName: "read",
				content: [{ type: "text", text: bigMd }],
			},
			{ role: "user", content: "turn 2" },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "tc-md-t2", name: "read", arguments: { path: "reports/recent.md" } },
				],
			},
			{
				role: "toolResult",
				toolCallId: "tc-md-t2",
				toolName: "read",
				content: [{ type: "text", text: bigMd }],
			},
			{ role: "user", content: `turn 3 ${"tail ".repeat(100)}` },
		];
		const state = createEvapState();
		const res = evaporateWire(wire, state, cfg, { windowTokens: 2000, usageTokens: 1850 });
		const parts = inspectParts(wire, state, cfg);
		expect(parts.find((p) => p.toolCallId === "tc-md-t1")?.level).not.toBe("full");
		expect(parts.find((p) => p.toolCallId === "tc-md-t2")?.level).toBe("full");
		expect(((res.messages[5]?.content as Array<{ text: string }> | undefined) ?? [])[0]?.text).toBe(bigMd);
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

		const bigRead = Array.from({ length: 350 }, (_, i) => `row-${i}: ${"z".repeat(45)}`).join("\n");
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
