import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { createNshRouter } from "../router";
import type { NshHostContext, SkillCatalogEntry, UsageStatsReport } from "../types";
import { readUsageStats, recordUsageStat, sanitizeUsageKey, usageStatsPath } from "./settings-usage";

type Backend = NshHostContext["backend"];

async function makeCtx(onTestFinished: (fn: () => Promise<void> | void) => void, skillNames: string[] = []) {
	const root = await mkdtemp(join(tmpdir(), "nsh-usage-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "work");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const rows = skillNames.map((name) => ({
		name,
		description: `${name} description`,
		source: "skill" as const,
		supported: true,
		skill: {
			name,
			description: `${name} desc`,
			scope: "user" as const,
			source: "builtin",
			path: "",
			disableModelInvocation: false,
		},
	}));
	const ctx: NshHostContext = {
		backend: {
			sessions: {
				listSlashCommandsForCwd: vi.fn(async () => rows),
			} as unknown as NonNullable<Backend["sessions"]>,
		},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		extensionRoots: [],
		emitEvent: () => undefined,
	};
	return { root, agentDir, cwd, ctx, router: createNshRouter(ctx) };
}

it("stays byte-compatible with Wave E2 usage-stats.json, sorts reports, and resets categories", async ({
	onTestFinished,
}) => {
	const { agentDir, router } = await makeCtx(onTestFinished);
	const statsFile = usageStatsPath(agentDir);
	await mkdir(join(agentDir, "drone"), { recursive: true });
	await writeFile(
		statsFile,
		`${JSON.stringify(
			{
				version: 1,
				skills: {
					"alpha-skill": { count: 2, lastUsedAt: "2026-12-10T10:00:00.000Z" },
					"beta-skill": { count: 2, lastUsedAt: "2026-12-12T10:00:00.000Z" },
				},
				tools: { read: { count: 9, lastUsedAt: "2026-12-11T10:00:00.000Z" } },
				ui: { "tab:knowledge": { count: 4, lastUsedAt: "2026-12-12T08:00:00.000Z" } },
			},
			null,
			2,
		)}\n`,
	);

	const rec = await router.invoke("settings.recordUsageEvent", [{ category: "ui", key: "tab:knowledge" }]);
	expect(rec).toMatchObject({ ok: true, category: "ui", key: "tab:knowledge", count: 5 });

	const report = (await router.invoke("settings.getUsageStats", [])) as UsageStatsReport;
	expect(report.version).toBe(1);
	expect(report.totals).toEqual({ skills: 4, tools: 9, ui: 5 });
	expect(report.skills.map((s) => s.key)).toEqual(["beta-skill", "alpha-skill"]);
	expect(report.updatedAt).toBeTruthy();

	if (process.platform !== "win32") {
		expect((await stat(statsFile)).mode & 0o777).toBe(0o600);
	}

	const afterUiReset = (await router.invoke("settings.resetUsageStats", [
		{ category: "ui" },
	])) as UsageStatsReport;
	expect(afterUiReset.totals).toEqual({ skills: 4, tools: 9, ui: 0 });
	expect(afterUiReset.ui).toEqual([]);

	const afterAllReset = (await router.invoke("settings.resetUsageStats", [])) as UsageStatsReport;
	expect(afterAllReset.totals).toEqual({ skills: 0, tools: 0, ui: 0 });
	expect(afterAllReset.updatedAt).toBeNull();
	expect(JSON.parse(await readFile(statsFile, "utf8"))).toEqual({
		version: 1,
		skills: {},
		tools: {},
		ui: {},
	});
});

it("blocks prototype pollution, invalid categories/keys, and recovers from corrupt JSON", async ({
	onTestFinished,
}) => {
	const { agentDir, router } = await makeCtx(onTestFinished);
	const statsFile = usageStatsPath(agentDir);

	for (const badKey of [
		"__proto__",
		"constructor",
		"prototype",
		".",
		"..",
		"a..b",
		"../x",
		"a/b",
		"has space",
		"",
		"x".repeat(81),
	]) {
		expect(sanitizeUsageKey(badKey)).toBeUndefined();
		await expect(
			router.invoke("settings.recordUsageEvent", [{ category: "ui", key: badKey }]),
		).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}
	for (const badCat of ["admin", "__proto__", "all", 123, null, undefined]) {
		await expect(
			router.invoke("settings.recordUsageEvent", [{ category: badCat, key: "ok" }]),
		).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}
	for (const badParams of [null, undefined, "ui", ["ui"]]) {
		await expect(router.invoke("settings.recordUsageEvent", [badParams])).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}
	for (const badReset of [{ category: "invalid" }, "all", ["all"]]) {
		await expect(router.invoke("settings.resetUsageStats", [badReset])).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	}

	await mkdir(join(agentDir, "drone"), { recursive: true });
	await writeFile(
		statsFile,
		'{"version":1,"skills":{"__proto__":{"count":99,"lastUsedAt":"2026-12-13T00:00:00.000Z"},"toString":{"count":3,"lastUsedAt":"2026-12-13T00:00:00.000Z"}},"tools":{},"ui":{}}',
	);
	const snap = readUsageStats(statsFile);
	expect(Object.hasOwn(snap.skills, "__proto__")).toBe(false);
	expect(snap.skills.toString).toEqual({ count: 3, lastUsedAt: "2026-12-13T00:00:00.000Z" });

	await writeFile(statsFile, "{corrupt json");
	expect(readUsageStats(statsFile)).toEqual({ version: 1, skills: {}, tools: {}, ui: {} });
});

it("blocks direct, parent, deep ancestor, and lockfile symlinks", async ({ onTestFinished }) => {
	const { root, agentDir, router } = await makeCtx(onTestFinished);
	const outside = join(root, "outside.json");
	await writeFile(outside, "{}");
	const droneDir = join(agentDir, "drone");
	await mkdir(droneDir, { recursive: true });

	// 1. Direct symlink target
	const statsFile = usageStatsPath(agentDir);
	await symlink(outside, statsFile);
	await expect(router.invoke("settings.getUsageStats", [])).rejects.toThrow(/symlink/i);
	await expect(router.invoke("settings.recordUsageEvent", [{ category: "ui", key: "nav" }])).rejects.toThrow(
		/symlink/i,
	);
	await rm(statsFile);

	// 2. Symlinked lockfile
	const lockFile = `${statsFile}.lock`;
	await symlink(outside, lockFile);
	await expect(router.invoke("settings.recordUsageEvent", [{ category: "ui", key: "nav" }])).rejects.toThrow(
		/symlink/i,
	);
	await rm(lockFile);

	// 3. Deep ancestor symlink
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

	// Stale lock recovery
	const lockFile = `${statsFile}.lock`;
	await writeFile(lockFile, "");
	const past = new Date(Date.now() - 10_000);
	await utimes(lockFile, past, past);
	recordUsageStat("tools", "bash", { filePath: statsFile });
	expect(readUsageStats(statsFile).tools.bash?.count).toBe(1);

	// Real multi-thread lock contention (4 workers x 5 increments = 20)
	const workerScript = `
		const { workerData } = require("node:worker_threads");
		const fs = require("node:fs");
		const { filePath, iterations } = workerData;
		const lockPath = filePath + ".lock";
		for (let i = 0; i < iterations; i++) {
			let acquired = false;
			while (!acquired) {
				try {
					const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
					fs.closeSync(fd);
					acquired = true;
				} catch {
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3);
				}
			}
			try {
				const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
				data.tools.bash.count += 1;
				fs.writeFileSync(filePath, JSON.stringify(data));
			} finally {
				fs.unlinkSync(lockPath);
			}
		}
	`;
	await Promise.all(
		Array.from(
			{ length: 4 },
			() =>
				new Promise<void>((resolve, reject) => {
					const w = new Worker(workerScript, {
						eval: true,
						workerData: { filePath: statsFile, iterations: 5 },
					});
					w.on("error", reject);
					w.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`Worker exited ${code}`))));
				}),
		),
	);
	recordUsageStat("tools", "bash", { filePath: statsFile });
	expect(readUsageStats(statsFile).tools.bash?.count).toBe(22);

	// Eviction over maxEntries
	for (let i = 1; i <= 5; i += 1) {
		recordUsageStat("ui", `feat-${i}`, {
			filePath: statsFile,
			now: new Date(Date.UTC(2026, 11, 13, 10, i, 0)),
			maxEntries: 3,
		});
	}
	const evicted = readUsageStats(statsFile, 3);
	expect(Object.keys(evicted.ui).sort()).toEqual(["feat-3", "feat-4", "feat-5"]);
});

it("hydrates settings.listSkills with usageCount/lastUsedAt and degrades gracefully on unreadable stats", async ({
	onTestFinished,
}) => {
	const { root, agentDir, router } = await makeCtx(onTestFinished, ["used-skill", "unused-skill"]);
	const statsFile = usageStatsPath(agentDir);
	recordUsageStat("skills", "used-skill", { filePath: statsFile, now: new Date("2026-12-13T12:00:00.000Z") });
	recordUsageStat("skills", "used-skill", { filePath: statsFile, now: new Date("2026-12-13T12:05:00.000Z") });

	const skills = (await router.invoke("settings.listSkills", [])) as SkillCatalogEntry[];
	expect(skills.find((s) => s.id === "used-skill")).toMatchObject({
		usageCount: 2,
		lastUsedAt: "2026-12-13T12:05:00.000Z",
	});
	expect(skills.find((s) => s.id === "unused-skill")).toMatchObject({
		usageCount: 0,
		lastUsedAt: null,
	});

	// Replace usage-stats.json with a symlink -> listSkills still succeeds with 0 / null
	const outside = join(root, "escape.json");
	await writeFile(outside, "{}");
	await rm(statsFile);
	await symlink(outside, statsFile);
	const degraded = (await router.invoke("settings.listSkills", [])) as SkillCatalogEntry[];
	expect(degraded.find((s) => s.id === "used-skill")).toMatchObject({ usageCount: 0, lastUsedAt: null });
	if (process.platform !== "win32") await chmod(outside, 0o600);
});

it("generates promote (top 3 >=5) and retire_candidate (up to 5 when samples >=10) recommendations", async ({
	onTestFinished,
}) => {
	const installed = [
		"hot-1",
		"hot-2",
		"hot-3",
		"hot-4",
		"idle-1",
		"idle-2",
		"idle-3",
		"idle-4",
		"idle-5",
		"idle-6",
	];
	const { agentDir, router } = await makeCtx(onTestFinished, installed);
	const statsFile = usageStatsPath(agentDir);

	// 4 skills >= 5 (only top 3 should be promoted), plus 4 ui >= 5 (only top 3 promoted)
	for (const [key, n] of [
		["hot-1", 8],
		["hot-2", 7],
		["hot-3", 6],
		["hot-4", 5],
	] as const) {
		for (let i = 0; i < n; i += 1) recordUsageStat("skills", key, { filePath: statsFile });
	}
	for (const [key, n] of [
		["ui-1", 9],
		["ui-2", 7],
		["ui-3", 6],
		["ui-4", 5],
	] as const) {
		for (let i = 0; i < n; i += 1) recordUsageStat("ui", key, { filePath: statsFile });
	}

	const report = (await router.invoke("settings.getUsageStats", [])) as UsageStatsReport;
	const skillPromotes = report.recommendations.filter((r) => r.kind === "promote" && r.category === "skills");
	const uiPromotes = report.recommendations.filter((r) => r.kind === "promote" && r.category === "ui");
	const retires = report.recommendations.filter((r) => r.kind === "retire_candidate");

	expect(skillPromotes.map((r) => r.key)).toEqual(["hot-1", "hot-2", "hot-3"]);
	expect(uiPromotes.map((r) => r.key)).toEqual(["ui-1", "ui-2", "ui-3"]);
	expect(retires.map((r) => r.key)).toEqual(["idle-1", "idle-2", "idle-3", "idle-4", "idle-5"]);
	expect(retires[0]?.reason).toContain("累计使用 0 次");

	// Below sample threshold (< 10 skills+tools): no retire_candidate
	await router.invoke("settings.resetUsageStats", [{ category: "skills" }]);
	recordUsageStat("tools", "read", { filePath: statsFile });
	const lowSample = (await router.invoke("settings.getUsageStats", [])) as UsageStatsReport;
	expect(lowSample.recommendations.filter((r) => r.kind === "retire_candidate")).toEqual([]);
});
