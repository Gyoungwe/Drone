import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMeta } from "@drone/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { memoryDir, writeMemory } from "../memory/project-memory";
import { MemoryStore } from "../memory/store";
import { canonicalProjectId } from "../project-id";
import { StorageRegistry } from "../storage/registry";
import { createProjectAgentsService, PROJECT_AGENTS_FILE } from "./project-agents";
import { createProjectMigrationService } from "./project-migrate";
import { createProjectRoster } from "./project-roster";
import { createProjectSpaceService, PROJECT_SPACE_FILE } from "./project-space";
import { addAllowedPattern, addWorkspaceRoot, loadWorkspaces } from "./workspace-store";

interface TestEnv {
	base: string;
	source: string;
	target: string;
	daily: string;
	home: string;
	agentDir: string;
	memory: MemoryStore;
	trusted: Set<string>;
	sessions: SessionMeta[];
	activeRuntime: Array<{ sessionId: string; streaming: boolean; compacting: boolean }>;
	movedCalls: Array<{ sessionId: string; sessionFile: string; targetCwd: string }>;
}

const env: TestEnv = {
	base: "",
	source: "",
	target: "",
	daily: "",
	home: "",
	agentDir: "",
	memory: new MemoryStore(":memory:"),
	trusted: new Set<string>(),
	sessions: [],
	activeRuntime: [],
	movedCalls: [],
};

function setupServices() {
	const storage = new StorageRegistry();
	const roster = createProjectRoster({
		listSessionCwds: async () => env.sessions.map((s) => s.cwd),
		agentDir: env.agentDir,
		dailyDir: env.daily,
	});
	const space = createProjectSpaceService({
		isTrusted: (root) => env.trusted.has(root),
		isRegistered: (root) => roster.isRegistered(root),
		listHostIds: async () => ["local"],
		storage,
		home: env.home,
		dailyDir: env.daily,
	});
	const agents = createProjectAgentsService({
		isTrusted: (root) => env.trusted.has(root),
		isRegistered: (root) => roster.isRegistered(root),
		storage,
		home: env.home,
		dailyDir: env.daily,
	});
	const migration = createProjectMigrationService({
		roster,
		agents,
		isTrusted: (root) => env.trusted.has(root),
		listAllSessions: async () => env.sessions,
		listActiveSessionRuntime: () => env.activeRuntime,
		moveSessionToProject: async (sessionId, sessionFile, targetCwd) => {
			env.movedCalls.push({ sessionId, sessionFile, targetCwd });
			env.sessions = env.sessions.map((s) =>
				s.sessionId === sessionId
					? { ...s, cwd: targetCwd, sessionFile: `${targetCwd}/${sessionId}.jsonl` }
					: s,
			);
			return { sessionFile: `${targetCwd}/${sessionId}.jsonl` };
		},
		getObservationCount: (cwd) => env.memory.status(canonicalProjectId(cwd)).count,
		migrateObservations: (from, to) =>
			env.memory.migrateProjectId(canonicalProjectId(from), canonicalProjectId(to)),
		agentDir: env.agentDir,
		home: env.home,
		dailyDir: env.daily,
	});
	return { roster, space, agents, migration };
}

beforeEach(async () => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "drone-proj-migrate-")));
	const home = join(base, "home");
	const daily = join(base, "daily");
	const agentDir = join(base, "agent");
	const source = join(base, "study-old");
	const target = join(base, "study-new");
	for (const dir of [home, daily, agentDir, source, target]) mkdirSync(dir, { recursive: true });
	const memory = new MemoryStore(join(agentDir, "drone", "memory", "memory.db"));
	env.memory.close();
	Object.assign(env, {
		base,
		source,
		target,
		daily,
		home,
		agentDir,
		memory,
		trusted: new Set([source, target]),
		sessions: [],
		activeRuntime: [],
		movedCalls: [],
	});
});

afterEach(() => {
	env.memory.close();
	rmSync(env.base, { recursive: true, force: true });
});

async function seedFullProject(services: ReturnType<typeof setupServices>) {
	await services.roster.add(env.source);
	await services.space.set(env.source, {
		description: "纤维化课题",
		stage: "分析",
		goal: "完成单细胞图谱初稿",
		items: [
			{
				id: "item-1",
				title: "跑通 Harmony 去批次",
				status: "in_progress",
				doneMeans: "批次混合均匀",
				updatedAt: 1_700_000_000_000,
			},
		],
	});
	await services.agents.write(env.source, "# 课题研究口径\n统一使用 GRCh38");
	writeMemory(env.source, {
		name: "参考基因组",
		description: "使用 GRCh38",
		type: "project",
		body: "所有样本统一比对至 GRCh38。",
	});
	env.memory.add({
		projectId: canonicalProjectId(env.source),
		sessionId: "s-1",
		sourceKey: "k-1",
		kind: "note",
		title: "批次结论",
		body: "Harmony theta=2 效果最佳",
	});
	addWorkspaceRoot(env.agentDir, env.source, join(env.base, "shared-data"));
	addAllowedPattern(env.agentDir, env.source, "bash: git status*");
	env.sessions = [
		{
			sessionId: "s-1",
			sessionFile: join(env.agentDir, "sessions", "s-1.jsonl"),
			cwd: env.source,
			name: "聚类分析",
			active: false,
			messageCount: 4,
			createdAt: 1000,
		},
	];
}

it("migrates sessions, metadata (goal & items), AGENTS.md, file & SQLite memory, workspace prefs, and roster", async () => {
	const services = setupServices();
	await seedFullProject(services);

	const preview = await services.migration.preview(env.source, env.target);
	expect(preview).toMatchObject({
		sourceRoot: env.source,
		targetRoot: env.target,
		canMigrate: true,
		targetTrusted: true,
		sessionCount: 1,
		hasProjectMeta: true,
		hasAgentsFile: true,
		memoryFileCount: 1,
		observationCount: 1,
		hasWorkspacePrefs: true,
	});

	const result = await services.migration.migrate({ sourceCwd: env.source, targetCwd: env.target });
	expect(result).toEqual({
		sourceRoot: env.source,
		targetRoot: env.target,
		migratedSessions: 1,
		failedSessions: [],
		migratedMeta: true,
		skippedMetaConflict: false,
		migratedAgents: true,
		skippedAgentsConflict: false,
		migratedMemoryFiles: 1,
		migratedObservations: 1,
		migratedWorkspacePrefs: true,
		movedEntries: 0,
		removedSourceFromRoster: true,
	});

	const metaJson = JSON.parse(readFileSync(join(env.target, ".pi", PROJECT_SPACE_FILE), "utf8"));
	expect(metaJson.goal).toBe("完成单细胞图谱初稿");
	expect(metaJson.items[0].title).toBe("跑通 Harmony 去批次");
	expect(readFileSync(join(env.target, PROJECT_AGENTS_FILE), "utf8")).toBe(
		"# 课题研究口径\n统一使用 GRCh38\n",
	);
	expect(readFileSync(join(memoryDir(env.target), "MEMORY.md"), "utf8")).toContain("参考基因组");
	expect(env.memory.status(canonicalProjectId(env.source)).count).toBe(0);
	expect(env.memory.status(canonicalProjectId(env.target)).count).toBe(1);
	const ws = loadWorkspaces(env.agentDir);
	expect(ws.projects[env.source]).toBeUndefined();
	expect(ws.projects[env.target]).toEqual({
		roots: [join(env.base, "shared-data")],
		allowed: ["bash: git status*"],
	});
	const list = await services.roster.list();
	expect(list.projects).toContain(env.target);
	expect(list.projects).not.toContain(env.source);
	expect(existsSync(env.source)).toBe(true);
});

it("rejects daily space, same dir, nested dirs, untrusted target, busy sessions, and symlinked .pi", async () => {
	const { roster, migration } = setupServices();
	await roster.add(env.source);

	expect((await migration.preview(env.daily, env.target)).blockingReasons.join()).toContain("日常空间");
	expect((await migration.preview(env.source, env.source)).canMigrate).toBe(false);

	const nestedChild = join(env.source, "sub-dir");
	mkdirSync(nestedChild);
	expect((await migration.preview(env.source, nestedChild)).blockingReasons.join()).toContain("父子嵌套");

	env.trusted.delete(env.target);
	expect((await migration.preview(env.source, env.target)).targetTrusted).toBe(false);
	await expect(migration.migrate({ sourceCwd: env.source, targetCwd: env.target })).rejects.toThrow(/未信任/);
	env.trusted.add(env.target);

	env.sessions = [
		{
			sessionId: "s-busy",
			sessionFile: join(env.agentDir, "sessions", "s-busy.jsonl"),
			cwd: env.source,
			active: true,
			messageCount: 1,
			createdAt: 1000,
		},
	];
	env.activeRuntime = [{ sessionId: "s-busy", streaming: true, compacting: false }];
	expect((await migration.preview(env.source, env.target)).busySessionCount).toBe(1);
	env.sessions = [];
	env.activeRuntime = [];

	const outside = join(env.base, "outside-pi");
	mkdirSync(outside);
	symlinkSync(outside, join(env.source, ".pi"));
	expect((await migration.preview(env.source, env.target)).blockingReasons.join()).toContain("符号链接");
	rmSync(join(env.source, ".pi"));

	// 目标已被其他已登记项目占用时双侧强拦截
	await roster.add(env.target);
	const dupPreview = await migration.preview(env.source, env.target);
	expect(dupPreview.canMigrate).toBe(false);
	expect(dupPreview.blockingReasons.join()).toContain("已登记为其他 Drone 项目");
	await expect(migration.migrate({ sourceCwd: env.source, targetCwd: env.target })).rejects.toThrow(
		/已登记为其他 Drone 项目/,
	);
	await roster.remove(env.target);

	// 目标 .pi/memory/MEMORY.md 为符号链接时拦截
	mkdirSync(memoryDir(env.target), { recursive: true });
	const outsideIndex = join(env.base, "outside-index.md");
	writeFileSync(outsideIndex, "# evil\n");
	symlinkSync(outsideIndex, join(memoryDir(env.target), "MEMORY.md"));
	expect((await migration.preview(env.source, env.target)).blockingReasons.join()).toContain("符号链接");
});

it("blocks nested escaping symlinks in moveFiles and skips moving files when a session fails", async () => {
	const { roster } = setupServices();
	await roster.add(env.source);

	const nestedDir = join(env.source, "analysis");
	mkdirSync(nestedDir, { recursive: true });
	const secret = join(env.base, "outside-secret.txt");
	writeFileSync(secret, "top-secret");
	symlinkSync(secret, join(nestedDir, "leak.txt"));

	const services = setupServices();
	await expect(
		services.migration.migrate({ sourceCwd: env.source, targetCwd: env.target, moveFiles: true }),
	).rejects.toThrow(/项目目录外的符号链接/);
	expect(existsSync(join(nestedDir, "leak.txt"))).toBe(true);
	rmSync(join(nestedDir, "leak.txt"));
	writeFileSync(join(nestedDir, "ok.txt"), "keep");

	// 会话迁移部分失败时保留源名册且不把普通文件迁走
	env.sessions = [
		{
			sessionId: "s-bad",
			sessionFile: "",
			cwd: env.source,
			active: false,
			messageCount: 1,
			createdAt: 1000,
		},
	];
	const partial = await services.migration.migrate({
		sourceCwd: env.source,
		targetCwd: env.target,
		moveFiles: true,
	});
	expect(partial.failedSessions).toHaveLength(1);
	expect(partial.removedSourceFromRoster).toBe(false);
	expect(partial.movedEntries).toBe(0);
	expect(existsSync(join(nestedDir, "ok.txt"))).toBe(true);
	expect(existsSync(join(env.target, "analysis"))).toBe(false);
});

it("preserves conflicting target meta/AGENTS/memory and enforces zero-collision moveFiles", async () => {
	const { roster, space, agents, migration } = setupServices();
	await roster.add(env.source);

	// 源项目已登记；目标目录尚未登记进名册，但磁盘已有用户手动拷贝的元数据/AGENTS/记忆文件
	await space.set(env.source, { goal: "源目标" });
	mkdirSync(join(env.target, ".pi"), { recursive: true });
	writeFileSync(
		join(env.target, ".pi", PROJECT_SPACE_FILE),
		`${JSON.stringify({ v: 1, goal: "目标原有目标" }, null, 2)}\n`,
	);
	await agents.write(env.source, "# 源口径");
	writeFileSync(join(env.target, PROJECT_AGENTS_FILE), "# 目标原有口径\n");
	writeMemory(env.source, { name: "共享记忆", description: "源版本", type: "project", body: "源正文" });
	writeMemory(env.target, { name: "共享记忆", description: "目标版本", type: "project", body: "目标正文" });

	// 准备顶层普通文件与冲突文件
	writeFileSync(join(env.source, "README.md"), "source readme");
	writeFileSync(join(env.source, "data.csv"), "a,b\n1,2\n");
	writeFileSync(join(env.target, "README.md"), "target readme");

	const preview = await migration.preview(env.source, env.target);
	expect(preview.targetHasProjectMeta).toBe(true);
	expect(preview.targetHasAgentsFile).toBe(true);
	expect(preview.movableEntryCount).toBe(2);
	expect(preview.fileCollisionCount).toBe(1);
	expect(preview.fileCollisionNames).toEqual(["README.md"]);

	// moveFiles: true 遇同名文件直接拒绝且零文件被移动
	await expect(
		migration.migrate({ sourceCwd: env.source, targetCwd: env.target, moveFiles: true }),
	).rejects.toThrow(/同名文件/);
	expect(existsSync(join(env.source, "data.csv"))).toBe(true);
	expect(existsSync(join(env.target, "data.csv"))).toBe(false);

	// 移除冲突文件后再执行 moveFiles: true
	rmSync(join(env.target, "README.md"));
	const result = await migration.migrate({ sourceCwd: env.source, targetCwd: env.target, moveFiles: true });
	expect(result.migratedMeta).toBe(false);
	expect(result.skippedMetaConflict).toBe(true);
	expect(result.migratedAgents).toBe(false);
	expect(result.skippedAgentsConflict).toBe(true);
	expect(result.migratedMemoryFiles).toBe(1);
	expect(result.movedEntries).toBe(2);

	// 目标原有元数据和 AGENTS.md 没被覆盖
	expect(JSON.parse(readFileSync(join(env.target, ".pi", PROJECT_SPACE_FILE), "utf8")).goal).toBe(
		"目标原有目标",
	);
	expect(readFileSync(join(env.target, PROJECT_AGENTS_FILE), "utf8")).toBe("# 目标原有口径\n");

	// 重名记忆文件被自动重命名为 -migrated-2.md 保留，两份都在
	const targetMem = memoryDir(env.target);
	expect(existsSync(join(targetMem, "project_共享记忆.md"))).toBe(true);
	expect(existsSync(join(targetMem, "project_共享记忆-migrated-2.md"))).toBe(true);
	expect(readFileSync(join(targetMem, "project_共享记忆.md"), "utf8")).toContain("目标正文");
	expect(readFileSync(join(targetMem, "project_共享记忆-migrated-2.md"), "utf8")).toContain("源正文");

	// 普通文件已迁走，但源目录本身保留
	expect(existsSync(join(env.target, "README.md"))).toBe(true);
	expect(existsSync(join(env.target, "data.csv"))).toBe(true);
	expect(existsSync(join(env.source, "data.csv"))).toBe(false);
	expect(existsSync(env.source)).toBe(true);
});
