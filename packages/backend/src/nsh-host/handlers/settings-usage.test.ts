import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { createNshRouter } from "../router";
import type { NshHostContext, SkillCatalogEntry, UsageStatsReport } from "../types";
import * as usage from "./settings-usage";
import { shiftUtcDateKey, toUtcDateKey } from "./settings-usage-heatmap";

const { buildUsageReport, DAILY_RETENTION_DAYS, HEATMAP_DAYS, readUsageStats } = usage;
const { recordUsageStat, sanitizeUsageKey, usageStatsPath } = usage;

type Backend = NshHostContext["backend"];

const z = { skills: 0, mcp: 0, connectors: 0, plugins: 0, tools: 0, ui: 0 };
const totalsOf = (o: Partial<typeof z & { all: number }> = {}) => ({ all: 0, ...z, ...o });
const dayOf = (o: Partial<typeof z & { total: number }> = {}) => ({ total: 0, ...z, ...o });
const pointOf = (date: string, o: Partial<typeof z & { total: number }> = {}) => ({
	date,
	...dayOf(o),
	tokens: 0,
	requests: 0,
	costUsd: 0,
	sessions: 0,
	toolCalls: 0,
});
const emptySnap = {
	version: 1,
	skills: {},
	mcp: {},
	connectors: {},
	plugins: {},
	tools: {},
	ui: {},
	daily: {},
};

async function makeCtx(
	onTestFinished: (fn: () => Promise<void> | void) => void,
	opts: { skillNames?: string[]; pluginNames?: string[]; mcpNames?: string[] } = {},
) {
	const root = await mkdtemp(join(tmpdir(), "nsh-usage-"));
	const [agentDir, cwd] = [join(root, "agent"), join(root, "work")];
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	if (opts.mcpNames?.length) {
		const mcpServers = Object.fromEntries(opts.mcpNames.map((n) => [n, { url: `https://example.com/${n}` }]));
		await writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers }));
	}
	const rows = (opts.skillNames ?? []).map((name) => ({
		name,
		description: name,
		source: "skill" as const,
		supported: true,
		skill: {
			name,
			description: name,
			scope: "user" as const,
			source: "builtin",
			path: "",
			disableModelInvocation: false,
		},
	}));
	const plugins = (opts.pluginNames ?? []).map((packageName) => ({
		kind: "local" as const,
		source: `/tmp/${packageName}`,
		installPath: `/tmp/install/${packageName}`,
		packageName,
		installedAt: "2026-12-01T00:00:00.000Z",
	}));
	const ctx: NshHostContext = {
		backend: {
			sessions: { listSlashCommandsForCwd: vi.fn(async () => rows) } as unknown as NonNullable<
				Backend["sessions"]
			>,
			packages: { listPluginSources: vi.fn(async () => plugins) } as unknown as NonNullable<
				Backend["packages"]
			>,
		},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		emitEvent: () => undefined,
	};
	return { root, agentDir, cwd, ctx, router: createNshRouter(ctx) };
}

async function seedLegacyWaveE2(agentDir: string, now: Date): Promise<string> {
	const statsFile = usageStatsPath(agentDir);
	const [d2, d1] = [shiftUtcDateKey(now, -2), shiftUtcDateKey(now, -1)];
	await mkdir(join(agentDir, "drone"), { recursive: true });
	const skills = {
		"alpha-skill": { count: 2, lastUsedAt: `${d2}T10:00:00.000Z` },
		"beta-skill": { count: 2, lastUsedAt: `${d1}T10:00:00.000Z` },
	};
	const tools = { read: { count: 9, lastUsedAt: `${d1}T09:00:00.000Z` } };
	const ui = { "tab:knowledge": { count: 4, lastUsedAt: `${d2}T08:00:00.000Z` } };
	await writeFile(statsFile, `${JSON.stringify({ version: 1, skills, tools, ui }, null, 2)}\n`);
	return statsFile;
}

it("stays compatible with Wave E2 usage-stats.json and backfills missing daily heatmap dates", async ({
	onTestFinished,
}) => {
	const { agentDir, router } = await makeCtx(onTestFinished);
	const now = new Date();
	const [d2, d1] = [shiftUtcDateKey(now, -2), shiftUtcDateKey(now, -1)];
	await seedLegacyWaveE2(agentDir, now);

	const report = (await router.invoke("settings.getUsageStats", [])) as UsageStatsReport;
	expect(report.heatmap).toHaveLength(HEATMAP_DAYS);
	expect(report.heatmap[HEATMAP_DAYS - 1]?.date).toBe(toUtcDateKey(now));
	expect(report.heatmap.find((d) => d.date === d2)).toEqual(pointOf(d2, { total: 6, skills: 2, ui: 4 }));
	expect(report.heatmap.find((d) => d.date === d1)).toEqual(pointOf(d1, { total: 11, skills: 2, tools: 9 }));
});

it("sorts reports, enforces 0o600 permissions, and resets single or all categories", async ({
	onTestFinished,
}) => {
	const { agentDir, router } = await makeCtx(onTestFinished);
	const now = new Date();
	const today = toUtcDateKey(now);
	const statsFile = await seedLegacyWaveE2(agentDir, now);

	const rec = await router.invoke("settings.recordUsageEvent", [{ category: "ui", key: "tab:knowledge" }]);
	expect(rec).toMatchObject({ ok: true, category: "ui", key: "tab:knowledge", count: 5 });

	const report = (await router.invoke("settings.getUsageStats", [])) as UsageStatsReport;
	expect(report.version).toBe(1);
	expect(report.totals).toEqual(totalsOf({ all: 18, skills: 4, tools: 9, ui: 5 }));
	expect(report.skills.map((s) => s.key)).toEqual(["beta-skill", "alpha-skill"]);
	expect(report.heatmap[HEATMAP_DAYS - 1]).toEqual(pointOf(today, { total: 1, ui: 1 }));
	if (process.platform !== "win32") expect((await stat(statsFile)).mode & 0o777).toBe(0o600);

	const afterUi = (await router.invoke("settings.resetUsageStats", [{ category: "ui" }])) as UsageStatsReport;
	expect(afterUi.totals).toEqual(totalsOf({ all: 13, skills: 4, tools: 9 }));
	expect(afterUi.ui).toEqual([]);
	expect(afterUi.heatmap[HEATMAP_DAYS - 1]?.total).toBe(0);

	const afterAll = (await router.invoke("settings.resetUsageStats", [])) as UsageStatsReport;
	expect(afterAll.totals).toEqual(totalsOf());
	expect(afterAll.updatedAt).toBeNull();
	expect(JSON.parse(await readFile(statsFile, "utf8"))).toEqual(emptySnap);
});

it("records all 6 categories, prunes >375 days, and recomputes daily totals on single-category reset", async ({
	onTestFinished,
}) => {
	const { agentDir, router } = await makeCtx(onTestFinished);
	const statsFile = usageStatsPath(agentDir);
	const now = new Date();
	const today = toUtcDateKey(now);
	const yesterday = shiftUtcDateKey(now, -1);
	const pruneDay = shiftUtcDateKey(now, -DAILY_RETENTION_DAYS);

	await mkdir(join(agentDir, "drone"), { recursive: true });
	await writeFile(
		statsFile,
		JSON.stringify({ ...emptySnap, daily: { [pruneDay]: dayOf({ total: 4, skills: 4 }) } }),
	);
	recordUsageStat("mcp", "biomcp", { filePath: statsFile, now: new Date(`${yesterday}T10:00:00.000Z`) });
	for (const [cat, key] of [
		["skills", "nature-figure"],
		["mcp", "biomcp"],
		["connectors", "zotero"],
		["plugins", "@gyoungwe/pi-research"],
		["tools", "literature_search"],
		["ui", "screen:literature"],
	] as const) {
		recordUsageStat(cat, key, { filePath: statsFile, now });
	}
	const snap = readUsageStats(statsFile, 500, now);
	expect(Object.hasOwn(snap.daily, pruneDay)).toBe(false);
	const full = buildUsageReport(snap, {}, now);
	expect(full.heatmap).toHaveLength(371);
	expect(full.totals).toEqual(
		totalsOf({ all: 7, skills: 1, mcp: 2, connectors: 1, plugins: 1, tools: 1, ui: 1 }),
	);

	const afterMcp = (await router.invoke("settings.resetUsageStats", [
		{ category: "mcp" },
	])) as UsageStatsReport;
	expect(afterMcp.totals.mcp).toBe(0);
	expect(afterMcp.totals.all).toBe(5);
	const afterSnap = readUsageStats(statsFile, 500, now);
	expect(Object.hasOwn(afterSnap.daily, yesterday)).toBe(false);
	expect(afterSnap.daily[today]?.total).toBe(5);
});

it("blocks prototype pollution, invalid categories/keys/daily dates, and recovers from corrupt JSON", async ({
	onTestFinished,
}) => {
	const { agentDir, router } = await makeCtx(onTestFinished);
	const statsFile = usageStatsPath(agentDir);
	expect(sanitizeUsageKey("@gyoungwe/pi-research")).toBe("@gyoungwe/pi-research");

	const badKeys = [
		..."__proto__,constructor,prototype,.,..,a..b,../x,a/b,@a/../b,@a/b/c,has space".split(","),
		"",
		"x".repeat(81),
	];
	const inv = (m: string, a: unknown[]) => router.invoke(m, a);
	for (const k of badKeys) {
		expect(sanitizeUsageKey(k)).toBeUndefined();
		await expect(inv("settings.recordUsageEvent", [{ category: "ui", key: k }])).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}
	for (const c of ["admin", "__proto__", "all", 123, null, undefined]) {
		await expect(inv("settings.recordUsageEvent", [{ category: c, key: "ok" }])).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}
	for (const r of [{ category: "invalid" }, "all", ["all"]]) {
		await expect(inv("settings.resetUsageStats", [r])).rejects.toMatchObject({ code: "INVALID_ARGS" });
	}

	await mkdir(join(agentDir, "drone"), { recursive: true });
	await writeFile(
		statsFile,
		'{"version":1,"skills":{"__proto__":{"count":99,"lastUsedAt":"2026-12-13T00:00:00.000Z"},"toString":{"count":3,"lastUsedAt":"2026-12-13T00:00:00.000Z"}},"tools":{},"ui":{},"daily":{"__proto__":{"total":9,"skills":9},"2026-02-30":{"total":5,"skills":5},"not-a-date":{"total":2,"ui":2}}}',
	);
	const snap = readUsageStats(statsFile, 500, new Date("2026-12-13T12:00:00.000Z"));
	expect(Object.hasOwn(snap.skills, "__proto__")).toBe(false);
	expect(snap.skills.toString).toEqual({ count: 3, lastUsedAt: "2026-12-13T00:00:00.000Z" });
	expect(snap.daily).toEqual({});

	await writeFile(statsFile, "{corrupt json");
	expect(readUsageStats(statsFile)).toEqual(emptySnap);
});

async function tryFileLink(target: string, linkPath: string): Promise<boolean> {
	try {
		await symlink(target, linkPath);
		return true;
	} catch (e) {
		if (process.platform === "win32" && (e as NodeJS.ErrnoException).code === "EPERM") return false;
		throw e;
	}
}

it("blocks direct, parent, deep ancestor, and lockfile symlinks", async ({ onTestFinished }) => {
	const { root, agentDir, router } = await makeCtx(onTestFinished);
	const outside = join(root, "outside.json");
	await writeFile(outside, "{}");
	await mkdir(join(agentDir, "drone"), { recursive: true });
	const statsFile = usageStatsPath(agentDir);
	if (await tryFileLink(outside, statsFile)) {
		await expect(router.invoke("settings.getUsageStats", [])).rejects.toThrow(/symlink/i);
		await expect(
			router.invoke("settings.recordUsageEvent", [{ category: "ui", key: "nav" }]),
		).rejects.toThrow(/symlink/i);
		await rm(statsFile);
	}
	const lockFile = `${statsFile}.lock`;
	if (await tryFileLink(outside, lockFile)) {
		await expect(
			router.invoke("settings.recordUsageEvent", [{ category: "ui", key: "nav" }]),
		).rejects.toThrow(/symlink/i);
		await rm(lockFile);
	}

	const realParent = join(root, "real-parent");
	await mkdir(join(realParent, "nested", "drone"), { recursive: true });
	const linkAncestor = join(root, "link-ancestor");
	await symlink(realParent, linkAncestor, process.platform === "win32" ? "junction" : undefined);
	const deepPath = join(linkAncestor, "nested", "drone", "usage-stats.json");
	expect(() => readUsageStats(deepPath)).toThrow(/symlink/i);
	expect(() => recordUsageStat("ui", "nav", { filePath: deepPath })).toThrow(/symlink/i);
});

it("prevents lost updates under concurrent file-lock writers, recovers stale locks, and evicts over maxEntries", async ({
	onTestFinished,
}) => {
	const { agentDir } = await makeCtx(onTestFinished);
	const statsFile = usageStatsPath(agentDir);
	await mkdir(join(agentDir, "drone"), { recursive: true });

	const lockFile = `${statsFile}.lock`;
	await writeFile(lockFile, "");
	const past = new Date(Date.now() - 10_000);
	await utimes(lockFile, past, past);
	recordUsageStat("tools", "bash", { filePath: statsFile });
	expect(readUsageStats(statsFile).tools.bash?.count).toBe(1);

	const workerScript = `
		const { workerData } = require("node:worker_threads"); const fs = require("node:fs");
		const { filePath, iterations } = workerData; const lockPath = filePath + ".lock";
		for (let i = 0; i < iterations; i++) {
			for (;;) { try { fs.closeSync(fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600)); break; } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3); } }
			try { const d = JSON.parse(fs.readFileSync(filePath, "utf8")); d.tools.bash.count += 1; fs.writeFileSync(filePath, JSON.stringify(d)); } finally { fs.unlinkSync(lockPath); }
		}
	`;
	await Promise.all(
		Array.from(
			{ length: 4 },
			() =>
				new Promise<void>((res, rej) => {
					const w = new Worker(workerScript, {
						eval: true,
						workerData: { filePath: statsFile, iterations: 5 },
					});
					w.on("error", rej);
					w.on("exit", (code) => (code === 0 ? res() : rej(new Error(`Worker exited ${code}`))));
				}),
		),
	);
	recordUsageStat("tools", "bash", { filePath: statsFile });
	expect(readUsageStats(statsFile).tools.bash?.count).toBe(22);

	for (let i = 1; i <= 5; i += 1) {
		recordUsageStat("ui", `feat-${i}`, {
			filePath: statsFile,
			now: new Date(Date.UTC(2026, 11, 13, 10, i, 0)),
			maxEntries: 3,
		});
	}
	expect(Object.keys(readUsageStats(statsFile, 3).ui).sort()).toEqual(["feat-3", "feat-4", "feat-5"]);
});

it("hydrates settings.listSkills with usageCount/lastUsedAt and degrades gracefully on unreadable stats", async ({
	onTestFinished,
}) => {
	const { root, agentDir, router } = await makeCtx(onTestFinished, {
		skillNames: ["used-skill", "unused-skill"],
	});
	const statsFile = usageStatsPath(agentDir);
	recordUsageStat("skills", "used-skill", { filePath: statsFile, now: new Date("2026-12-13T12:00:00.000Z") });
	recordUsageStat("skills", "used-skill", { filePath: statsFile, now: new Date("2026-12-13T12:05:00.000Z") });

	const skills = (await router.invoke("settings.listSkills", [])) as SkillCatalogEntry[];
	expect(skills.find((s) => s.id === "used-skill")).toMatchObject({
		usageCount: 2,
		lastUsedAt: "2026-12-13T12:05:00.000Z",
	});
	expect(skills.find((s) => s.id === "unused-skill")).toMatchObject({ usageCount: 0, lastUsedAt: null });

	const outside = join(root, "escape.json");
	await writeFile(outside, "{}");
	await rm(statsFile);
	if (!(await tryFileLink(outside, statsFile))) await mkdir(statsFile);
	const degraded = (await router.invoke("settings.listSkills", [])) as SkillCatalogEntry[];
	expect(degraded.find((s) => s.id === "used-skill")).toMatchObject({ usageCount: 0, lastUsedAt: null });
	if (process.platform !== "win32") await chmod(outside, 0o600);
});

it("generates promote across all 6 categories and retire_candidate for unused skills, MCP, and plugins", async ({
	onTestFinished,
}) => {
	const { agentDir, router } = await makeCtx(onTestFinished, {
		skillNames: [...[1, 2, 3, 4].map((i) => `hot-${i}`), ...[1, 2, 3, 4, 5, 6].map((i) => `idle-${i}`)],
		mcpNames: ["biomcp", "unused-mcp"],
		pluginNames: ["@gyoungwe/pi-research", "@gyoungwe/pi-unused"],
	});
	const statsFile = usageStatsPath(agentDir);
	const rep = (cat: Parameters<typeof recordUsageStat>[0], key: string, n: number) => {
		for (let i = 0; i < n; i += 1) recordUsageStat(cat, key, { filePath: statsFile });
	};
	const seeds = [
		["skills", "hot-1", 8],
		["skills", "hot-2", 7],
		["skills", "hot-3", 6],
		["skills", "hot-4", 5],
		["mcp", "biomcp", 6],
		["connectors", "zotero", 5],
		["plugins", "@gyoungwe/pi-research", 6],
		["tools", "literature_search", 5],
		["ui", "ui-1", 9],
		["ui", "ui-2", 7],
		["ui", "ui-3", 6],
		["ui", "ui-4", 5],
	] as const;
	for (const [cat, key, n] of seeds) rep(cat, key, n);

	const report = (await router.invoke("settings.getUsageStats", [])) as UsageStatsReport;
	const keys = (kind: string, cat: string) =>
		report.recommendations.filter((r) => r.kind === kind && r.category === cat).map((r) => r.key);
	expect([keys("promote", "skills"), keys("promote", "mcp"), keys("promote", "connectors")]).toEqual([
		["hot-1", "hot-2", "hot-3"],
		["biomcp"],
		["zotero"],
	]);
	expect([keys("promote", "plugins"), keys("promote", "tools"), keys("promote", "ui")]).toEqual([
		["@gyoungwe/pi-research"],
		["literature_search"],
		["ui-1", "ui-2", "ui-3"],
	]);
	expect([
		keys("retire_candidate", "skills"),
		keys("retire_candidate", "mcp"),
		keys("retire_candidate", "plugins"),
	]).toEqual([["idle-1", "idle-2", "idle-3", "idle-4", "idle-5"], ["unused-mcp"], ["@gyoungwe/pi-unused"]]);

	await router.invoke("settings.resetUsageStats", []);
	recordUsageStat("tools", "read", { filePath: statsFile });
	const low = (await router.invoke("settings.getUsageStats", [])) as UsageStatsReport;
	expect(low.recommendations.filter((r) => r.kind === "retire_candidate")).toEqual([]);
});
