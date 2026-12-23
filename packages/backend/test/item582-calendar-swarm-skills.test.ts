import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CALENDAR_FILE, CalendarStore } from "../src/dispatch/calendar-store";
import { DRONE_SOURCE_LOCK_FILENAME } from "../src/nsh-host/handlers/skills-security";
import { createNshRouter } from "../src/nsh-host/router";
import type {
	CalendarEventItem,
	DroneEvent,
	NshHostContext,
	ReminderItem,
	ResearchPlansListGroupedResult,
} from "../src/nsh-host/types";
import { droneDir } from "../src/storage/drone-dir";
import { CALENDAR_TOOL_NAME, createCalendarTool } from "../src/tools/calendar-tool";

const tempDirs: string[] = [];
const makeTemp = async (prefix = "i582-") => {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};
afterEach(async () => {
	while (tempDirs.length > 0) await rm(tempDirs.pop() as string, { recursive: true, force: true });
});
function makeCtx(root: string, agentDir: string, extra: Partial<NshHostContext> = {}) {
	const events: DroneEvent[] = [];
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: (ev) => events.push(ev),
		...extra,
	};
	return { ctx, events, router: createNshRouter(ctx) };
}
async function seedSkill(rootDir: string, slug: string, repo?: string) {
	const dir = join(rootDir, slug);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "SKILL.md"), `---\nname: ${slug}\n---\n# ${slug}\n`);
	if (!repo) return dir;
	const now = "2026-12-23T00:00:00.000Z";
	const lock = {
		version: 1,
		schemaVersion: 1,
		sourceRepo: repo,
		sourceUrl: `https://github.com/${repo}/tree/main/skills/${slug}`,
		slug,
		installedAt: now,
		importedAt: now,
		scannedAt: now,
		hasScripts: false,
		requiresScriptApproval: true,
		files: [],
	};
	await writeFile(join(dir, DRONE_SOURCE_LOCK_FILENAME), JSON.stringify(lock));
	return dir;
}
async function seedSqlitePlans(agentDir: string, projA: string, projB: string) {
	const dir = join(agentDir, "pi-bots");
	await mkdir(dir, { recursive: true });
	const db = new DatabaseSync(join(dir, "plans.sqlite"));
	db.exec(
		"CREATE TABLE plans (plan_id TEXT PRIMARY KEY, title TEXT, project_dir TEXT, project_name TEXT, root_session_id TEXT, status TEXT, root_budget_used REAL, root_budget_limit REAL, created_at TEXT, updated_at TEXT);" +
			"CREATE TABLE tickets (ticket_id TEXT PRIMARY KEY, plan_id TEXT, title TEXT, kind TEXT, status TEXT, blind_visibility TEXT, tainted INTEGER, rework_round INTEGER, max_rework_rounds INTEGER, updated_at TEXT, created_at TEXT, payload_json TEXT);" +
			"CREATE TABLE swarm_members (member_id TEXT PRIMARY KEY, plan_id TEXT, display_name TEXT, status TEXT, spawned_at TEXT, updated_at TEXT, payload_json TEXT);" +
			"CREATE TABLE swarm_board_posts (seq INTEGER PRIMARY KEY, plan_id TEXT, author_id TEXT, kind TEXT, text TEXT, created_at TEXT, target_ids_json TEXT, artifacts_json TEXT, payload_json TEXT);",
	);
	const p = db.prepare("INSERT INTO plans VALUES (?, ?, ?, ?, ?, ?, 0, 10, ?, ?)");
	const t = db.prepare(
		"INSERT INTO tickets VALUES (?, ?, ?, 'task', 'done', 'revealed', 0, 0, 2, ?, ?, '{}')",
	);
	const m = db.prepare("INSERT INTO swarm_members VALUES (?, ?, ?, 'done', ?, ?, '{}')");
	const b = db.prepare(
		"INSERT INTO swarm_board_posts VALUES (?, ?, 'root', 'progress', 'msg', ?, '[]', '[]', '{}')",
	);
	p.run("p-a-old", "Old A", projA, "Alpha", "s1", "active", "2026-01-01T00:00:00Z", "2026-01-02T00:00:00Z");
	p.run(
		"p-a-new",
		"New A",
		projA,
		"Alpha",
		"s2",
		"completed",
		"2026-01-03T00:00:00Z",
		"2026-01-05T00:00:00Z",
	);
	p.run("p-b-mid", "Mid B", projB, null, "s3", "active", "2026-01-04T00:00:00Z", "2026-01-04T00:00:00Z");
	for (let i = 0; i < 3; i += 1)
		t.run(`t-${i}`, "p-a-new", `T${i}`, "2026-01-05T00:00:00Z", "2026-01-03T00:00:00Z");
	for (let i = 0; i < 2; i += 1)
		m.run(`m-${i}`, "p-a-new", `M${i}`, "2026-01-03T00:00:00Z", "2026-01-05T00:00:00Z");
	for (let i = 0; i < 10; i += 1) b.run(i + 1, "p-a-new", "2026-01-05T00:00:00Z");
	db.close();
}

describe("I582-B2 calendar store, RPC & schedule_updated push", () => {
	it("persists events/reminders at 0o600, filters, updates, deletes, and emits live events", async () => {
		const root = await makeTemp();
		const agentDir = join(root, "agent");
		const [projA, projB] = [join(root, "proj-a"), join(root, "proj-b")];
		await mkdir(agentDir, { recursive: true });
		const { events, router } = makeCtx(root, agentDir);
		const ev = (await router.invoke("ops.createCalendarItem", [
			{ kind: "event", title: "Lab", startAt: 1000, endAt: 2000, color: "#2563eb", projectDir: projA },
		])) as CalendarEventItem;
		const rem = (await router.invoke("ops.createCalendarItem", [
			{ kind: "reminder", title: "Draft", dueAt: 1500, priority: "high", projectDir: projB },
		])) as ReminderItem;
		const file = join(droneDir(agentDir), CALENDAR_FILE);
		expect(existsSync(file)).toBe(true);
		if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);
		expect(events.filter((e) => e.type === "schedule_updated")).toHaveLength(2);
		expect(
			((await router.invoke("ops.listCalendarItems", [{ projectDir: projA }])) as CalendarEventItem[]).map(
				(x) => x.id,
			),
		).toEqual([ev.id]);
		expect(
			((await router.invoke("ops.listCalendarItems", [{ from: 1200, to: 1600 }])) as { id: string }[]).map(
				(x) => x.id,
			),
		).toEqual([ev.id, rem.id]);
		await router.invoke("ops.updateCalendarItem", [rem.id, { completed: true, notes: "ok\nline2" }]);
		expect(await router.invoke("ops.listCalendarItems", [{ includeCompleted: false }])).toHaveLength(1);
		expect(await router.invoke("ops.deleteCalendarItem", [ev.id])).toEqual({ deleted: true, id: ev.id });
		expect(await router.invoke("ops.deleteCalendarItem", [ev.id])).toEqual({ deleted: false, id: ev.id });
		expect(events.filter((e) => e.type === "schedule_updated")).toHaveLength(4);
	});

	it("rejects invalid payloads, symlinked store files, and corrupted JSON overwrite", async () => {
		const root = await makeTemp();
		const agentDir = join(root, "agent");
		await mkdir(droneDir(agentDir), { recursive: true });
		const store = new CalendarStore(agentDir);
		await expect(
			store.create({ kind: "event", title: "Bad", startAt: 200, endAt: 100 }),
		).rejects.toMatchObject({ code: "INVALID_ARGS" });
		await expect(store.create({ kind: "reminder", title: "Bad\0", dueAt: 100 })).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
		await expect(
			store.create({ kind: "reminder", title: "Rel", dueAt: 100, projectDir: "../x" }),
		).rejects.toMatchObject({ code: "INVALID_ARGS" });
		const secret = join(root, "secret.json");
		const storeFile = join(droneDir(agentDir), CALENDAR_FILE);
		await writeFile(secret, '{"v":1,"items":[]}');
		await symlink(secret, storeFile);
		await expect(store.create({ kind: "reminder", title: "Sym", dueAt: 100 })).rejects.toMatchObject({
			code: "INVALID_PATH",
		});
		await rm(storeFile);
		await writeFile(storeFile, "{corrupt json");
		await expect(store.create({ kind: "reminder", title: "Ow", dueAt: 100 })).rejects.toMatchObject({
			code: "ESTATECORRUPTED",
		});
		expect(await readFile(storeFile, "utf8")).toBe("{corrupt json");
	});
});

describe("I582-B2 routine schedule_updated push", () => {
	it("emits schedule_updated for routine mutations and background dispatch events", async () => {
		const root = await makeTemp();
		const agentDir = join(root, "agent");
		await mkdir(agentDir, { recursive: true });
		const bot = {
			id: "bee",
			name: "Bee",
			description: "",
			approval: "approved",
			schedule: [] as unknown[],
			prompt: "",
			tools: [],
			skills: [],
		};
		let listener: ((ev: { taskId: string }) => void) | undefined;
		const bots = {
			list: async () => [bot],
			get: async () => bot,
			save: async (next: typeof bot) => Object.assign(bot, next),
			dispatch: {
				listEvents: async () => ({ events: [] }),
				runRoutineNow: vi.fn(async () => undefined),
				onEvent: (fn: (ev: { taskId: string }) => void) => {
					listener = fn;
					return () => undefined;
				},
			},
		} as unknown as NonNullable<NshHostContext["backend"]["bots"]>;
		const { events, router } = makeCtx(root, agentDir, { backend: { bots } });
		const created = (await router.invoke("ops.createSchedule", [
			{ botId: "bee", title: "Check", rhythm: "每天 09:00" },
		])) as { id: string };
		await router.invoke("ops.updateSchedule", [created.id, { enabled: false }]);
		await router.invoke("ops.triggerScheduleNow", [created.id]);
		await router.invoke("ops.deleteSchedule", [created.id]);
		listener?.({ taskId: "bg-1" });
		expect(events.filter((e) => e.type === "schedule_updated" && e.reason === "routine").length).toBe(5);
	});
});

describe("I582-B2 drone_calendar tool & taint isolation", () => {
	it("supports full CRUD for writable sessions and blocks tainted/read-only mutations", async () => {
		const root = await makeTemp();
		const agentDir = join(root, "agent");
		await mkdir(agentDir, { recursive: true });
		const events: DroneEvent[] = [];
		const tool = createCalendarTool({
			agentDir,
			emitEvent: (ev) => events.push(ev),
			isTainted: (s) => s === "tainted",
			isReadOnly: (s) => s === "ro",
		});
		expect(tool.name).toBe(CALENDAR_TOOL_NAME);
		const ctxOf = (sid: string) => ({ cwd: root, sessionManager: { getSessionId: () => sid } }) as never;
		const res = await tool.execute(
			"1",
			{ action: "create", kind: "reminder", title: "Plot", dueAt: 5000 },
			undefined,
			undefined,
			ctxOf("main"),
		);
		const id = (res.details as { item: ReminderItem }).item.id;
		await tool.execute("2", { action: "complete", id, completed: true }, undefined, undefined, ctxOf("main"));
		await expect(
			tool.execute(
				"3",
				{ action: "create", kind: "reminder", title: "No", dueAt: 1 },
				undefined,
				undefined,
				ctxOf("tainted"),
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			tool.execute("4", { action: "delete", id }, undefined, undefined, ctxOf("tainted")),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			tool.execute("5", { action: "update", id, title: "X" }, undefined, undefined, ctxOf("ro")),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const list = await tool.execute("6", { action: "list" }, undefined, undefined, ctxOf("tainted"));
		expect((list.details as { count: number }).count).toBe(1);
		await tool.execute("7", { action: "delete", id }, undefined, undefined, ctxOf("main"));
		expect(events.filter((e) => e.type === "schedule_updated")).toHaveLength(3);
	});
});

describe("I582-B2 researchPlans grouped directory & cross-project isolation", () => {
	it("groups plans newest-first without boardPosts and blocks cross-project get", async () => {
		const root = await makeTemp();
		const [agentDir, projA, projB] = [join(root, "agent"), join(root, "alpha"), join(root, "beta")];
		await Promise.all([mkdir(projA, { recursive: true }), mkdir(projB, { recursive: true })]);
		await seedSqlitePlans(agentDir, projA, projB);
		const { router } = makeCtx(root, agentDir);
		const grouped = (await router.invoke("researchPlans.listGrouped", [])) as ResearchPlansListGroupedResult;
		expect(grouped.groups.map((g) => g.projectName)).toEqual(["Alpha", "beta"]);
		expect(grouped.groups[0]?.plans.map((p) => p.planId)).toEqual(["p-a-new", "p-a-old"]);
		expect(grouped.groups[0]?.plans[0]).toMatchObject({ ticketCount: 3, memberCount: 2, sessionId: "s2" });
		expect("boardPosts" in (grouped.groups[0]?.plans[0] ?? {})).toBe(false);
		const scoped = (await router.invoke("researchPlans.listGrouped", [
			{ projectDir: projB },
		])) as ResearchPlansListGroupedResult;
		expect(scoped.groups[0]?.plans.map((p) => p.planId)).toEqual(["p-b-mid"]);
		expect(
			((await router.invoke("researchPlans.get", ["p-a-new", projA])) as { plan: unknown }).plan,
		).toMatchObject({ projectName: "Alpha", sessionId: "s2" });
		await expect(router.invoke("researchPlans.get", ["p-a-new", projB])).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(
			router.invoke("researchPlans.get", [{ planId: "p-a-new", expectedProjectDir: "rel" }]),
		).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
		expect(await router.invoke("researchPlans.get", ["missing", projA])).toEqual({ plan: null });
	});
});

async function setupSkillsFixture() {
	const root = await makeTemp();
	const [agentDir, projA, outside] = [join(root, "agent"), join(root, "proj-a"), join(root, "outside")];
	const [gSkills, pSkills] = [join(agentDir, "skills"), join(projA, ".pi", "skills")];
	await Promise.all([
		mkdir(gSkills, { recursive: true }),
		mkdir(pSkills, { recursive: true }),
		mkdir(outside, { recursive: true }),
	]);
	await Promise.all([
		seedSkill(gSkills, "shared", "acme/bio"),
		seedSkill(pSkills, "shared", "acme/bio"),
		seedSkill(gSkills, "second", "acme/bio"),
		seedSkill(gSkills, "other", "other/tools"),
		seedSkill(gSkills, "unmanaged"),
		seedSkill(gSkills, "pi-core", "acme/bio"),
		writeFile(join(outside, "keep.txt"), "safe"),
	]);
	await symlink(outside, join(gSkills, "sym"), process.platform === "win32" ? "junction" : undefined);
	const reloadSpy = vi.fn(async () => undefined);
	const { router } = makeCtx(root, agentDir, {
		workspaceRoots: new Set([root, projA]),
		backend: {
			projectTrust: { read: () => ({ trusted: true, fingerprint: "fp" }) } as never,
			sessions: { reloadMcpSessions: reloadSpy, listSlashCommandsForCwd: async () => [] } as never,
		},
	});
	return { router, projA, gSkills, pSkills, outside, reloadSpy };
}

describe("I582-B2 scoped removeSkill & safe removeSkillRepo", () => {
	it("removes only the targeted scope and safely uninstalls an entire skill repo", async () => {
		const { router, projA, gSkills, pSkills, outside, reloadSpy } = await setupSkillsFixture();
		expect(
			await router.invoke("settings.removeSkill", [{ id: "shared", scope: "project", projectCwd: projA }]),
		).toEqual({ ok: true, removedId: "shared" });
		expect(existsSync(join(pSkills, "shared"))).toBe(false);
		expect(existsSync(join(gSkills, "shared"))).toBe(true);
		expect(reloadSpy).toHaveBeenCalledWith(expect.stringContaining("proj-a"));
		const dry = await router.invoke("settings.removeSkillRepo", [{ repoId: "acme/bio", dryRun: true }]);
		expect(dry).toMatchObject({ ok: true, removedCount: 0, skipped: ["pi-core"] });
		expect(existsSync(join(gSkills, "shared"))).toBe(true);
		const removed = await router.invoke("settings.removeSkillRepo", [
			{ repoId: "acme/bio", scope: "global" },
		]);
		expect(removed).toMatchObject({
			ok: true,
			removedCount: 2,
			removedSkillIds: expect.arrayContaining(["shared", "second"]),
			skipped: ["pi-core"],
		});
		expect(existsSync(join(gSkills, "shared"))).toBe(false);
		expect(existsSync(join(gSkills, "other"))).toBe(true);
		expect(existsSync(join(gSkills, "unmanaged"))).toBe(true);
		expect(existsSync(join(gSkills, "pi-core"))).toBe(true);
		expect(existsSync(join(outside, "keep.txt"))).toBe(true);
		await expect(router.invoke("settings.removeSkillRepo", [{ repoId: "../evil" }])).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
		await expect(router.invoke("settings.removeSkillRepo", [{ repoId: "no/such" }])).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});
});
