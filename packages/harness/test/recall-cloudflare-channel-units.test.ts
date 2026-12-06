import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createEventBus, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ChannelWatcher,
	clearChannelWatchEnabledCache,
	defaultChannelRoot,
	LoopGuard,
	MESSAGES_FILE,
	registerChannelExtension,
} from "../src/channel/index.ts";
import { cloudflareToolResult, registerCloudflareAsk } from "../src/cloudflare/index.ts";
import droneHarness, { resolvePackageHarnessUnits } from "../src/index.ts";
import { HARNESS_UNIT_ENTRY } from "../src/prompt/contract.ts";
import { makeHarnessRecallTool, redactRecall } from "../src/recall/index.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	clearChannelWatchEnabledCache();
	while (cleanups.length) await cleanups.pop()?.();
});

async function makeTempDir(prefix: string): Promise<string> {
	await mkdir("/tmp/T779a", { recursive: true });
	const dir = await mkdtemp(join("/tmp/T779a", prefix));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

describe("recall tool", () => {
	it("redacts secrets and recalls matching entries via ctx.sessionManager", async () => {
		expect(redactRecall("token: sk-1234567890abcdef and https://user:pw@example.com/a?k=1")).toBe(
			"token: [redacted token] and https://example.com/a",
		);
		const pemWithToken =
			"-----BEGIN PRIVATE KEY-----\nsk-1234567890abcdef\nMIIEvgIBADANBg==\n-----END PRIVATE KEY-----";
		expect(redactRecall(pemWithToken)).toBe("[redacted key]");
		expect(redactRecall("cli -token secret123 -password mypass api-key-v2=val999")).not.toMatch(
			/secret123|mypass|val999/,
		);
		expect(redactRecall("bypass: true commit 74b7fba330c7900ede3c19ff8d555b050ebae94b")).toBe(
			"bypass: true commit 74b7fba330c7900ede3c19ff8d555b050ebae94b",
		);
		const appended: Array<{ type: string; data: unknown }> = [];
		const tool = makeHarnessRecallTool({
			appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
		} as unknown as ExtensionAPI);
		expect(tool.exposure).toBe("deferred");
		const res = await tool.execute("1", { query: "alpha" }, undefined, undefined, {
			cwd: "/tmp/T779a",
			isProjectTrusted: () => false,
			sessionManager: {
				getSessionId: () => "s-rec",
				getBranch: () => [{ type: "message", id: "m1", message: { role: "user", content: "alpha beta" } }],
			},
		} as never);
		expect((res.details as { hits: Array<{ excerpt: string }> }).hits[0]?.excerpt).toBe("alpha beta");
		expect(appended).toContainEqual({
			type: HARNESS_UNIT_ENTRY,
			data: { unit: "recall", action: "recall" },
		});
	});
});

describe("cloudflare ask hook", () => {
	it("asks via ctx.ui.select and rewrites browser challenge results", async () => {
		const rewrite = await cloudflareToolResult(
			{ toolName: "playwright_get", content: [{ type: "text", text: "Just a moment... cf-chl" }] },
			async () => "continue",
		);
		expect(rewrite?.isError).toBeUndefined();
		expect(rewrite?.content[0]?.text).toBeTruthy();

		const handlers = new Map<string, (e: unknown, ctx: unknown) => Promise<unknown>>();
		registerCloudflareAsk({
			on: (name: string, fn: (e: unknown, ctx: unknown) => Promise<unknown>) => {
				handlers.set(name, fn);
				return () => undefined;
			},
		} as unknown as ExtensionAPI);
		const skipped = await handlers.get("tool_result")?.(
			{ toolName: "browser_open", content: [{ type: "text", text: "Checking your browser" }] },
			{ ui: { select: async () => "Skip this source" } },
		);
		expect((skipped as { isError?: boolean })?.isError).toBe(true);
	});
});

describe("channel extension & non-recursive polling watcher", () => {
	it("uses <agentDir>/drone/channel by default, polls without recursive fs.watch, and stops cleanly", async () => {
		const agentDir = await makeTempDir("channel-agent-");
		const expectedRoot = defaultChannelRoot(agentDir);
		expect(expectedRoot).toBe(join(agentDir, "drone", "channel"));

		const tools = new Map<string, ToolDefinition>();
		const handlers = new Map<string, (e: unknown, ctx: unknown) => Promise<unknown> | unknown>();
		const wakes: string[] = [];
		const pi = {
			on: (name: string, fn: (e: unknown, ctx: unknown) => unknown) => {
				handlers.set(name, fn);
				return () => undefined;
			},
			registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
			appendEntry: () => undefined,
			sendUserMessage: (text: string) => wakes.push(text),
		} as unknown as ExtensionAPI;

		registerChannelExtension(pi, { agentDir, debounceMs: 10, pollIntervalMs: 5000 });
		const ctx = {
			cwd: agentDir,
			sessionManager: { getSessionId: () => "s-chan", getEntries: () => [] },
			ui: { notify: vi.fn() },
		};
		await handlers.get("session_start")?.({}, ctx);
		expect(tools.has("channel_subscribe")).toBe(true);
		expect(tools.has("channel_post")).toBe(true);
		expect(tools.has("channel_list")).toBe(true);
		expect(tools.has("channel_unsubscribe")).toBe(true);
		for (const name of ["channel_subscribe", "channel_unsubscribe", "channel_post", "channel_list"]) {
			expect(tools.get(name)?.exposure).toBe("deferred");
		}

		const subRes = await tools
			.get("channel_subscribe")
			?.execute("1", { topic: "lab-sync" }, undefined, undefined, ctx as never);
		expect((subRes?.content[0] as { text: string })?.text).toContain(expectedRoot);

		await tools
			.get("channel_post")
			?.execute("2", { topic: "lab-sync", message: "hello" }, undefined, undefined, ctx as never);

		// Shutdown cleanly clears watcher timers
		handlers.get("session_shutdown")?.({}, ctx);

		// Direct watcher poll check
		const events: Array<{ topic: string; relPath: string }> = [];
		const watcher = new ChannelWatcher({
			channelRoot: expectedRoot,
			onEvent: (e) => events.push(e),
			debounceMs: 5,
			pollIntervalMs: 60_000,
		});
		const mode = await watcher.start();
		expect(mode).toBe("poll");
		await writeFile(join(expectedRoot, "lab-sync", MESSAGES_FILE), "updated\n");
		await watcher.reconcileNow();
		await new Promise((r) => setTimeout(r, 25));
		watcher.stop();
		expect(watcher.mode).toBe("idle");
		expect(events).toEqual([{ topic: "lab-sync", relPath: "lab-sync/MESSAGES.md" }]);

		// LoopGuard self-write suppression
		const guard = new LoopGuard({ now: () => 1000 });
		guard.markSelfWrite("/tmp/T779a/a.md");
		expect(guard.shouldDeliver("t", "t/a.md", "h1", "/tmp/T779a/a.md")).toEqual({
			deliver: false,
			reason: "self-write",
		});
	});
});

describe("DRONE_HARNESS_DISABLE switch control", () => {
	it("respects per-unit disables and 'all' in resolvePackageHarnessUnits and droneHarness()", () => {
		expect(resolvePackageHarnessUnits(undefined, "guard, evap, channel").units).toMatchObject({
			guard: false,
			evap: false,
			channel: false,
			recall: true,
			deliverFiles: true,
		});
		expect(resolvePackageHarnessUnits(undefined, "all").units).toMatchObject({
			router: false,
			context: false,
			guard: false,
			delivery: false,
			deliverFiles: false,
			recall: false,
			cloudflare: false,
			channel: false,
			evap: false,
		});

		const prev = process.env.DRONE_HARNESS_DISABLE;
		process.env.DRONE_HARNESS_DISABLE = "all";
		try {
			const registered: string[] = [];
			const pi = {
				events: createEventBus(),
				on: (event: string) => {
					registered.push(`on:${event}`);
					return () => undefined;
				},
				registerTool: (tool: { name: string }) => registered.push(`tool:${tool.name}`),
				registerCommand: (name: string) => registered.push(`cmd:${name}`),
			} as unknown as ExtensionAPI;
			droneHarness(pi);
			// Non-security harness units are disabled, while permissions guard stays active.
			expect(registered.filter((item) => item.startsWith("tool:"))).toEqual([]);
			expect(registered).not.toContain("on:before_agent_start");
			expect(registered).not.toContain("on:context");
			expect(registered).not.toContain("on:agent_before_settle");
			expect(registered).toContain("cmd:mode");
			expect(registered).toContain("on:tool_call");
		} finally {
			if (prev === undefined) delete process.env.DRONE_HARNESS_DISABLE;
			else process.env.DRONE_HARNESS_DISABLE = prev;
		}
	});
});
