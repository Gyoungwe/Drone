import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { createNshRouter } from "../router";
import type { NshHostContext, SkillCatalogEntry, UsageStatsReport } from "../types";
import { HEATMAP_DAYS, readUsageStats, recordUsageStat, usageStatsPath } from "./settings-usage";
import { shiftUtcDateKey, toUtcDateKey } from "./settings-usage-heatmap";
import { clearSessionTokenCache, readSessionTokenUsage } from "./settings-usage-tokens";

type Backend = NshHostContext["backend"];

async function makeCtx(
	onTestFinished: (fn: () => Promise<void> | void) => void,
	opts: { updatableSkill?: string } = {},
) {
	const root = await mkdtemp(join(tmpdir(), "nsh-usage-tok-"));
	const [agentDir, cwd] = [join(root, "agent"), join(root, "work")];
	await Promise.all([
		mkdir(join(agentDir, "sessions"), { recursive: true }),
		mkdir(cwd, { recursive: true }),
	]);
	onTestFinished(() => {
		clearSessionTokenCache();
		return rm(root, { recursive: true, force: true });
	});
	const rows = opts.updatableSkill
		? [
				{
					name: opts.updatableSkill,
					description: "Updatable skill",
					source: "skill" as const,
					supported: true,
					skill: {
						name: opts.updatableSkill,
						description: "Updatable skill",
						scope: "user" as const,
						source: "npm:@gyoungwe/pi-research",
						path: "",
						disableModelInvocation: false,
					},
				},
			]
		: [];
	const ctx: NshHostContext = {
		backend: {
			sessions: {
				listSlashCommandsForCwd: vi.fn(async () => rows),
				reloadMcpSessions: vi.fn(async () => undefined),
			} as unknown as NonNullable<Backend["sessions"]>,
			packages: {
				updatePackage: vi.fn(async () => ({ status: "succeeded" as const })),
				listPluginSources: vi.fn(async () => []),
			} as unknown as NonNullable<Backend["packages"]>,
		},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		emitEvent: () => undefined,
	};
	return { root, agentDir, router: createNshRouter(ctx) };
}

async function seedSampleSession(agentDir: string, now: Date) {
	const [today, d1, oldDay] = [toUtcDateKey(now), shiftUtcDateKey(now, -1), shiftUtcDateKey(now, -400)];
	const sessionFile = join(agentDir, "sessions", "proj-a", "s1.jsonl");
	await mkdir(join(agentDir, "sessions", "proj-a"), { recursive: true });
	const lines = [
		JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: `${d1}T09:00:00.000Z` }),
		JSON.stringify({
			id: "m1",
			type: "message",
			timestamp: `${d1}T10:00:00.000Z`,
			message: {
				role: "assistant",
				provider: "anthropic",
				model: "claude-sonnet-4-5",
				usage: {
					input: 1000,
					output: 500,
					cacheRead: 2000,
					cacheWrite: 0,
					totalTokens: 3500,
					cost: { total: 0.1 },
				},
				timestamp: Date.parse(`${d1}T10:00:00.000Z`),
			},
		}),
		JSON.stringify({
			id: "m2",
			type: "message",
			message: {
				role: "assistant",
				provider: "openai",
				model: "openai/gpt-5.4",
				usage: { input: 400, output: 200, cacheRead: 100, cacheWrite: 50, cost: 0.2 },
				timestamp: Date.parse(`${today}T11:00:00.000Z`),
			},
		}),
		JSON.stringify({
			id: "m3",
			type: "message",
			timestamp: `${oldDay}T08:00:00.000Z`,
			message: {
				role: "assistant",
				model: "legacy-model",
				usage: {
					input: 50,
					output: 50,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 100,
					cost: { total: 0.01 },
				},
			},
		}),
		"{corrupt json line",
		JSON.stringify({ id: "u1", type: "message", message: { role: "user", content: "hi" } }),
	];
	await writeFile(sessionFile, `${lines.join("\n")}\n`);
	return { sessionFile, d1 };
}

it("parses Pi 1.9 session JSONL usage, merges into 371-day heatmap, ranks models, and preserves sessions on reset", async ({
	onTestFinished,
}) => {
	const { agentDir, router } = await makeCtx(onTestFinished);
	const { sessionFile, d1 } = await seedSampleSession(agentDir, new Date());

	const report = (await router.invoke("settings.getUsageStats", [])) as UsageStatsReport;
	expect(report.heatmap).toHaveLength(HEATMAP_DAYS);
	expect(report.heatmap.find((p) => p.date === d1)).toMatchObject({
		tokens: 3500,
		requests: 1,
		costUsd: 0.1,
	});
	expect(report.heatmap[HEATMAP_DAYS - 1]).toMatchObject({ tokens: 750, requests: 1, costUsd: 0.2 });
	expect(report.tokenTotals).toEqual({
		totalTokens: 4350,
		inputTokens: 1450,
		outputTokens: 750,
		cacheReadTokens: 2100,
		requests: 3,
		costUsd: 0.31,
	});
	expect(report.models.map((m) => m.key)).toEqual([
		"anthropic/claude-sonnet-4-5",
		"openai/gpt-5.4",
		"legacy-model",
	]);

	// Resetting usage stats must NEVER delete session JSONL files and must keep token metrics intact
	await router.invoke("settings.recordUsageEvent", [{ category: "ui", key: "nav" }]);
	const afterReset = (await router.invoke("settings.resetUsageStats", [])) as UsageStatsReport;
	expect(existsSync(sessionFile)).toBe(true);
	expect(afterReset.totals.all).toBe(0);
	expect(afterReset.tokenTotals.totalTokens).toBe(4350);
	expect(afterReset.models).toHaveLength(3);
});

it("uses mtime+size cache for fast repeat reads, skips symlinks safely, and caps models at 30", async ({
	onTestFinished,
}) => {
	const { root, agentDir } = await makeCtx(onTestFinished);
	const sessionsDir = join(agentDir, "sessions");
	const outside = join(root, "secret.jsonl");
	const now = new Date("2026-12-13T12:00:00.000Z");
	const lineFor = (model: string, tokens: number) =>
		JSON.stringify({
			type: "message",
			timestamp: now.toISOString(),
			message: {
				role: "assistant",
				model,
				usage: { input: tokens, output: 0, totalTokens: tokens, cost: 0.01 },
			},
		});

	await writeFile(outside, `${lineFor("leaked-model", 999999)}\n`);
	try {
		await symlink(outside, join(sessionsDir, "escape.jsonl"));
	} catch (error) {
		if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
	}
	const manyLines = Array.from({ length: 35 }, (_, i) => lineFor(`model-${i + 1}`, (i + 1) * 10)).join("\n");
	const mainFile = join(sessionsDir, "many.jsonl");
	await writeFile(mainFile, `${manyLines}\n`);

	const first = readSessionTokenUsage(agentDir, now);
	expect(first.models).toHaveLength(30);
	expect(first.models[0]?.key).toBe("model-35");
	expect(first.models.some((m) => m.key === "leaked-model")).toBe(false);

	const t0 = performance.now();
	const second = readSessionTokenUsage(agentDir, now);
	expect(performance.now() - t0).toBeLessThan(100);
	expect(second.totals.totalTokens).toBe(first.totals.totalTokens);

	// Updating file size invalidates cache
	await writeFile(mainFile, `${manyLines}\n${lineFor("model-35", 500)}\n`);
	const third = readSessionTokenUsage(agentDir, now);
	expect(third.totals.totalTokens).toBe(first.totals.totalTokens + 500);
});

it("hydrates settings.updateSkill with usageCount/lastUsedAt and preserves counts under concurrent writers", async ({
	onTestFinished,
}) => {
	const { agentDir, router } = await makeCtx(onTestFinished, { updatableSkill: "nature-figure" });
	const statsFile = usageStatsPath(agentDir);
	const ts = "2026-12-13T10:15:00.000Z";
	recordUsageStat("skills", "nature-figure", { filePath: statsFile, now: new Date(ts) });
	recordUsageStat("skills", "nature-figure", { filePath: statsFile, now: new Date(ts) });

	const updated = (await router.invoke("settings.updateSkill", ["nature-figure"])) as SkillCatalogEntry;
	expect(updated).toMatchObject({ id: "nature-figure", usageCount: 2, lastUsedAt: ts });

	// Concurrent lock contention across 4 worker threads incrementing mcp + daily
	recordUsageStat("mcp", "biomcp", { filePath: statsFile, now: new Date(ts) });
	const workerScript = `
		const { workerData } = require("node:worker_threads"); const fs = require("node:fs");
		const { filePath, day, n } = workerData; const lockPath = filePath + ".lock";
		for (let i = 0; i < n; i++) {
			for (;;) { try { fs.closeSync(fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)); break; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2); } }
			try {
				const d = JSON.parse(fs.readFileSync(filePath, "utf8"));
				d.mcp.biomcp.count += 1; d.daily[day].mcp += 1; d.daily[day].total += 1;
				fs.writeFileSync(filePath, JSON.stringify(d));
			} finally { fs.unlinkSync(lockPath); }
		}
	`;
	await Promise.all(
		Array.from(
			{ length: 4 },
			() =>
				new Promise<void>((res, rej) => {
					const w = new Worker(workerScript, {
						eval: true,
						workerData: { filePath: statsFile, day: "2026-12-13", n: 5 },
					});
					w.on("error", rej);
					w.on("exit", (code) => (code === 0 ? res() : rej(new Error(`Worker exited ${code}`))));
				}),
		),
	);
	recordUsageStat("mcp", "biomcp", { filePath: statsFile, now: new Date(ts) });
	const snap = readUsageStats(statsFile, 500, new Date(ts));
	expect(snap.mcp.biomcp?.count).toBe(22);
	expect(snap.daily["2026-12-13"]?.mcp).toBe(22);
});

it("handles __proto__ model keys, extreme timestamps, depth>4, symlinked dirs/ancestors, and FIFOs without hanging", async ({
	onTestFinished,
}) => {
	const { root, agentDir } = await makeCtx(onTestFinished);
	const now = new Date("2026-12-13T12:00:00.000Z");
	const today = toUtcDateKey(now);
	const sessionsDir = join(agentDir, "sessions");

	// Depth 4 is scanned; depth 5 is ignored
	const d4 = join(sessionsDir, "a", "b", "c", "d");
	const d5 = join(d4, "e");
	await mkdir(d5, { recursive: true });
	const mkLine = (model: string, tokens: number, ts: unknown = now.toISOString()) =>
		JSON.stringify({
			type: "message",
			timestamp: ts,
			message: {
				role: "assistant",
				model,
				usage: { input: tokens, output: 0, totalTokens: tokens, cost: { total: 0.05 } },
			},
		});
	const okPath = join(d4, "ok.jsonl");
	await writeFile(
		okPath,
		[
			mkLine("__proto__", 100),
			mkLine("__proto__", 50),
			mkLine("constructor", 200, "+010000-01-01T00:00:00.000Z"),
			JSON.stringify({
				type: "message",
				timestamp: now.toISOString(),
				message: { role: "assistant", model: "neg-model", usage: { input: -5, output: 0, cost: -1 } },
			}),
		].join("\n"),
	);
	await utimes(okPath, now, now);
	await writeFile(join(d5, "too-deep.jsonl"), `${mkLine("deep-model", 9999)}\n`);

	// Symlinked subdir inside sessions/ must be skipped
	const extDir = join(root, "ext-sessions");
	await mkdir(extDir, { recursive: true });
	await writeFile(join(extDir, "secret.jsonl"), `${mkLine("escaped-dir-model", 8888)}\n`);
	await symlink(
		extDir,
		join(sessionsDir, "linked-dir"),
		process.platform === "win32" ? "junction" : undefined,
	);

	// FIFO inside sessions/ must never block
	if (process.platform !== "win32") {
		const { execFileSync } = await import("node:child_process");
		execFileSync("mkfifo", [join(sessionsDir, "pipe.jsonl")]);
	}

	const res = readSessionTokenUsage(agentDir, now);
	expect(res.models.find((m) => m.key === "__proto__")).toMatchObject({ totalTokens: 150, requests: 2 });
	expect(res.models.find((m) => m.key === "constructor")).toMatchObject({ totalTokens: 200, requests: 1 });
	expect(res.models.some((m) => m.key === "deep-model" || m.key === "escaped-dir-model")).toBe(false);
	expect(res.models.some((m) => m.key === "neg-model")).toBe(false);
	expect(res.daily[today]?.tokens).toBe(350);

	// Symlinked ancestor above agentDir must be skipped
	const linkedAgent = join(root, "linked-agent");
	await symlink(agentDir, linkedAgent, process.platform === "win32" ? "junction" : undefined);
	expect(readSessionTokenUsage(linkedAgent, now).totals.totalTokens).toBe(0);
});

it("streams past a >8 MiB poison toolResult line and still aggregates trailing assistant token usage", async ({
	onTestFinished,
}) => {
	const { agentDir } = await makeCtx(onTestFinished);
	const now = new Date("2026-12-26T12:00:00.000Z");
	const sessionFile = join(agentDir, "sessions", "poison-usage.jsonl");
	const poison = `{"type":"message","timestamp":"${now.toISOString()}","message":{"role":"toolResult","content":[{"type":"text","text":"${"B".repeat(10 * 1024 * 1024)}"}]}}`;
	const assistantLine = JSON.stringify({
		type: "message",
		timestamp: now.toISOString(),
		message: {
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 600,
				output: 400,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 1000,
				cost: { total: 0.05 },
			},
		},
	});
	await writeFile(
		sessionFile,
		`${JSON.stringify({ type: "session", id: "s-poison-usage" })}\n${poison}\n${assistantLine}\n`,
		"utf8",
	);

	const res = readSessionTokenUsage(agentDir, now);
	expect(res.totals.totalTokens).toBe(1000);
	expect(res.totals.requests).toBe(1);
	expect(res.models[0]?.key).toBe("anthropic/claude-sonnet-4-5");
});
