import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { SessionMeta } from "@drone/shared";
import { expect, it, onTestFinished, vi } from "vitest";
import { ProjectTrustService } from "../../services/project-trust";
import type { NshHostContext, ProjectSpace } from "../types";
import { createProjectOps } from "./projects";

interface FixtureSession extends SessionMeta {
	archived?: boolean;
}

async function makeProjectDir(base: string, name: string, protectedRes = false): Promise<string> {
	const dir = join(base, name);
	await mkdir(protectedRes ? join(dir, ".pi") : dir, { recursive: true });
	if (protectedRes) await writeFile(join(dir, ".pi", "settings.json"), "{}", "utf8");
	return dir;
}

const makeSession = (sessionId: string, cwd: string, extra?: Partial<FixtureSession>): FixtureSession => ({
	sessionId,
	cwd,
	name: sessionId,
	createdAt: 1,
	modifiedAt: 2,
	messageCount: 1,
	active: false,
	...extra,
});

async function createFixture(options?: {
	withMove?: boolean;
	initialSessions?: FixtureSession[];
	archivedIds?: string[];
	activeRuntime?: Array<{ sessionId: string; streaming: boolean; compacting: boolean }>;
}) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-projects-test-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const workDir = join(root, "workspace");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(workDir, { recursive: true })]);
	const projectTrust = new ProjectTrustService({ agentDir, onRequest: () => undefined });
	onTestFinished(() => projectTrust.dispose());
	const sessionList: FixtureSession[] = [...(options?.initialSessions ?? [])];
	const archivedIds: string[] = [...(options?.archivedIds ?? [])];
	const moveSessionToProject = vi.fn(async (sessionId: string, sessionFile: string, targetCwd: string) => {
		const target = sessionList.find((s) => s.sessionId === sessionId);
		if (target) target.cwd = targetCwd;
		return { sessionFile };
	});
	const sessionsBase = {
		listAllSessions: async () => sessionList.map((s) => ({ ...s })),
		listArchivedSessionIds: async () => [...archivedIds],
		listActiveSessionRuntime: () => [...(options?.activeRuntime ?? [])],
	};
	const sessions = (options?.withMove === false
		? sessionsBase
		: { ...sessionsBase, moveSessionToProject }) as unknown as NonNullable<
		NshHostContext["backend"]["sessions"]
	>;

	const ctx: NshHostContext = {
		backend: { projectTrust, sessions },
		agentDir,
		defaultCwd: workDir,
		workspaceRoots: new Set([workDir]),
		emitEvent: () => undefined,
	};
	const ops = createProjectOps(ctx);
	const call = async <T = unknown>(method: string, ...args: unknown[]): Promise<T> => {
		const handler = ops[method];
		if (!handler) throw new Error(`Missing handler: ${method}`);
		return (await handler(...args)) as T;
	};
	return { root, agentDir, workDir, ctx, projectTrust, sessionList, archivedIds, moveSessionToProject, call };
}

it("persists trusted toggle and allows creating/saving background when trusted (P0-1)", async () => {
	const { workDir, projectTrust, call } = await createFixture();
	const projDir = await makeProjectDir(workDir, "atlas", true);
	expect(projectTrust.read(projDir).trusted).toBe(false);

	await expect(
		call("ops.createProject", { name: "Atlas", cwd: projDir, trusted: false, background: "Blocked" }),
	).rejects.toMatchObject({ code: "UNTRUSTED" });
	expect(projectTrust.store.get(projDir)).toBeNull();

	const created = await call<ProjectSpace>("ops.createProject", {
		name: "Atlas",
		cwd: projDir,
		trusted: true,
		background: "Single-cell atlas study",
	});
	expect(created).toMatchObject({
		name: "Atlas",
		cwd: projDir,
		trusted: true,
		background: "Single-cell atlas study",
	});
	expect(projectTrust.read(projDir).trusted).toBe(true);
	expect(JSON.parse(await readFile(join(projDir, ".pi", "project-space.json"), "utf8")).description).toBe(
		"Single-cell atlas study",
	);
	const untrusted = await call<ProjectSpace>("ops.updateProject", created.id, { trusted: false });
	expect(untrusted.trusted).toBe(false);
	expect(projectTrust.read(projDir).trusted).toBe(false);
	await expect(call("ops.updateProject", created.id, { background: "Should fail" })).rejects.toMatchObject({
		code: "UNTRUSTED",
	});
	expect(
		await call<ProjectSpace>("ops.updateProject", created.id, {
			trusted: true,
			background: "Updated atlas study",
		}),
	).toMatchObject({ trusted: true, background: "Updated atlas study" });
});

it("expands ~/ paths within workspaceRoots while keeping tmpdir, protected roots, and PRIVATE_PATH blocked (P0-2a)", async () => {
	const { root, ctx, workDir, projectTrust, call } = await createFixture();
	const homeSandbox = await realpath(await mkdtemp(join(homedir(), ".drone-s3-24a-test-")));
	onTestFinished(() => rm(homeSandbox, { recursive: true, force: true }));
	const projA = await makeProjectDir(homeSandbox, "study-a");
	const projB = await makeProjectDir(homeSandbox, "study-b");
	ctx.workspaceRoots.add(homeSandbox);

	const homeReal = await realpath(homedir());
	const created = await call<ProjectSpace>("ops.createProject", {
		name: "Home Study",
		cwd: `~/${relative(homeReal, projA)}`,
	});
	expect(created.cwd).toBe(projA);
	const migrated = await call<ProjectSpace>("ops.updateProject", created.id, {
		cwd: `~/${relative(homeReal, projB)}`,
	});
	expect(migrated.cwd).toBe(projB);

	await expect(call("ops.createProject", { name: "HomeRoot", cwd: "~" })).rejects.toThrow();
	await expect(
		call("ops.createProject", { name: "OutsideTmp", cwd: tmpdir(), trusted: true }),
	).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
	expect(projectTrust.store.get(tmpdir())).toBeNull();

	const agentLink = join(workDir, "agent-link");
	await symlink(ctx.agentDir, agentLink);
	await expect(call("ops.createProject", { name: "LinkOut", cwd: agentLink })).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	ctx.workspaceRoots.add(root);
	for (const p of [agentLink, ctx.agentDir])
		await expect(call("ops.createProject", { name: "Priv", cwd: p })).rejects.toMatchObject({
			code: "PRIVATE_PATH",
		});
});

it("migrates trust, project-space metadata, and session history on directory move (P0-2b)", async () => {
	const { ctx, workDir, sessionList, moveSessionToProject, call } = await createFixture();
	const oldDir = await makeProjectDir(workDir, "proj-old", true);
	const newDir = await makeProjectDir(workDir, "proj-new", true);
	const created = await call<ProjectSpace>("ops.createProject", {
		name: "Virome",
		cwd: oldDir,
		trusted: true,
		background: "Virome assembly pipeline",
		goals: [
			{ id: "g-qc", title: "Run QC", done: true },
			{ id: "g-asm", title: "Assemble contigs", done: false },
		],
	});
	sessionList.push(
		makeSession("s1", oldDir, { sessionFile: join(workDir, "s1.jsonl") }),
		makeSession("s2", oldDir, { sessionFile: join(workDir, "s2.jsonl") }),
	);

	const migrated = await call<ProjectSpace>("ops.updateProject", created.id, { cwd: newDir });
	expect(migrated).toMatchObject({
		id: created.id,
		cwd: newDir,
		trusted: true,
		background: "Virome assembly pipeline",
		sessionCount: 2,
		goals: [
			{ id: "g-qc", title: "Run QC", done: true },
			{ id: "g-asm", title: "Assemble contigs", done: false },
		],
	});
	expect(moveSessionToProject).toHaveBeenCalledTimes(2);
	expect(ctx.workspaceRoots.has(newDir)).toBe(true);
	expect((await call<ProjectSpace[]>("ops.listProjects")).map((p) => p.cwd)).toEqual([newDir]);
	const newDiskSpace = JSON.parse(await readFile(join(newDir, ".pi", "project-space.json"), "utf8"));
	expect(newDiskSpace).toMatchObject({ description: "Virome assembly pipeline" });
	expect(newDiskSpace.items).toHaveLength(2);
});

it("gracefully degrades directory migration when sessions mock has no moveSessionToProject", async () => {
	const { workDir, call } = await createFixture({ withMove: false });
	const oldDir = await makeProjectDir(workDir, "minimal-old");
	const newDir = await makeProjectDir(workDir, "minimal-new");
	const created = await call<ProjectSpace>("ops.createProject", { name: "Minimal", cwd: oldDir });
	const migrated = await call<ProjectSpace>("ops.updateProject", created.id, { cwd: newDir });
	expect(migrated.cwd).toBe(newDir);
});

it("syncs project goals bidirectionally with project-space.json and keeps untrusted goals private (P0-3)", async () => {
	const { workDir, call } = await createFixture();
	const projDir = await makeProjectDir(workDir, "goals-sync", true);
	const created = await call<ProjectSpace>("ops.createProject", {
		name: "Goals",
		cwd: projDir,
		trusted: false,
		goals: [{ id: "g1", title: "Draft outline", done: false }],
	});
	expect(created.goals).toEqual([{ id: "g1", title: "Draft outline", done: false }]);

	await call("ops.updateProject", created.id, { trusted: true });
	const spacePath = join(projDir, ".pi", "project-space.json");
	const afterTrust = JSON.parse(await readFile(spacePath, "utf8"));
	expect(afterTrust.items).toMatchObject([{ id: "g1", title: "Draft outline", status: "todo" }]);

	afterTrust.items = [
		{ id: "g1", title: "Draft outline", status: "done", updatedAt: 100 },
		{ id: "g2", title: "Verify stats", status: "in_progress", notes: "p < 0.01", updatedAt: 200 },
	];
	await writeFile(spacePath, JSON.stringify(afterTrust, null, 2), "utf8");
	expect((await call<ProjectSpace[]>("ops.listProjects"))[0]?.goals).toEqual([
		{ id: "g1", title: "Draft outline", done: true },
		{ id: "g2", title: "Verify stats", done: false },
	]);

	await call("ops.updateProject", created.id, {
		goals: [
			{ id: "g1", title: "Draft outline", done: true },
			{ id: "g2", title: "Verify stats", done: false },
			{ id: "g3", title: "Submit manuscript", done: false },
		],
	});
	const updatedDisk = JSON.parse(await readFile(spacePath, "utf8"));
	expect(updatedDisk.items).toMatchObject([
		{ id: "g1", status: "done" },
		{ id: "g2", status: "in_progress", notes: "p < 0.01" },
		{ id: "g3", title: "Submit manuscript", status: "todo" },
	]);
});

it("excludes archived sessions from sessionCount (P1-3)", async () => {
	const { workDir, sessionList, archivedIds, call } = await createFixture();
	const projDir = await makeProjectDir(workDir, "counts");
	await call("ops.createProject", { name: "Counts", cwd: projDir });
	sessionList.push(
		makeSession("a1", projDir),
		makeSession("a2", projDir),
		makeSession("arc-flag", projDir, { archived: true }),
		makeSession("arc-list", projDir),
	);
	archivedIds.push("arc-list");
	expect((await call<ProjectSpace[]>("ops.listProjects"))[0]?.sessionCount).toBe(2);
});

it("supports rename, archive, explicit archived conflict message, and restore (P2-1)", async () => {
	const { ctx, workDir, call } = await createFixture();
	const projDir = await makeProjectDir(workDir, "lifecycle");
	const created = await call<ProjectSpace>("ops.createProject", { name: "Original", cwd: projDir });

	await expect(call("ops.createProject", { name: "Dup", cwd: projDir })).rejects.toMatchObject({
		code: "CONFLICT",
		message: "Project already registered",
	});
	expect((await call<ProjectSpace>("ops.updateProject", created.id, { name: "Renamed" })).name).toBe(
		"Renamed",
	);

	await call("ops.archiveProject", created.id);
	expect((await call<ProjectSpace[]>("ops.listProjects"))[0]).toMatchObject({
		id: created.id,
		archived: true,
	});
	await expect(call("ops.createProject", { name: "Recreate", cwd: projDir })).rejects.toMatchObject({
		code: "CONFLICT",
		message: "Project is archived; restore it from archived projects",
	});
	ctx.workspaceRoots.delete(projDir);
	ctx.workspaceRoots.delete(workDir);
	const restored = await call<ProjectSpace>("ops.updateProject", created.id, { archived: false });
	expect(restored).toMatchObject({ id: created.id, name: "Renamed", archived: false });
	expect(ctx.workspaceRoots.has(projDir)).toBe(true);
});

it("blocks keepingExisting symlink swap escape and refuses dirty trust writes on missing or file paths (S3-24a security)", async () => {
	const { ctx, workDir, projectTrust, call } = await createFixture();
	const projDir = await makeProjectDir(workDir, "swap-proj");
	const outsideDir = await realpath(await mkdtemp(join(tmpdir(), "drone-outside-swap-")));
	onTestFinished(() => rm(outsideDir, { recursive: true, force: true }));

	const created = await call<ProjectSpace>("ops.createProject", { name: "Swap", cwd: projDir });
	await call("ops.archiveProject", created.id);
	await rm(projDir, { recursive: true, force: true });
	await symlink(outsideDir, projDir);
	await expect(call("ops.updateProject", created.id, { archived: false })).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	await expect(call("ops.updateProject", outsideDir, { archived: false })).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	expect(ctx.workspaceRoots.has(outsideDir)).toBe(false);

	const missingDir = join(workDir, "does-not-exist");
	const regularFile = join(workDir, "notes.txt");
	await writeFile(regularFile, "hello", "utf8");
	for (const badPath of [missingDir, regularFile]) {
		await expect(
			call("ops.createProject", { name: "Bad", cwd: badPath, trusted: true }),
		).rejects.toMatchObject({
			code: "WORKSPACE_UNAVAILABLE",
		});
		expect(projectTrust.store.get(badPath)).toBeNull();
	}
});

it("prevents silent trust escalation and explicit-deny override during migration (S3-24a security)", async () => {
	const { workDir, projectTrust, call } = await createFixture();
	const cleanSrc = await makeProjectDir(workDir, "clean-src");
	const protectedDst = await makeProjectDir(workDir, "protected-dst", true);
	const p1 = await call<ProjectSpace>("ops.createProject", { name: "ImplicitSrc", cwd: cleanSrc });
	expect(p1.trusted).toBe(true);
	expect(projectTrust.store.get(cleanSrc)).toBeNull();

	const moved1 = await call<ProjectSpace>("ops.updateProject", p1.id, { cwd: protectedDst });
	expect(moved1.trusted).toBe(false);
	expect(projectTrust.store.get(protectedDst)).toBeNull();
	await expect(readFile(join(protectedDst, ".pi", "project-space.json"), "utf8")).rejects.toThrow();

	const trustedSrc = await makeProjectDir(workDir, "trusted-src", true);
	const deniedDst = await makeProjectDir(workDir, "denied-dst", true);
	projectTrust.store.set(deniedDst, false);
	const p2 = await call<ProjectSpace>("ops.createProject", {
		name: "TrustedSrc",
		cwd: trustedSrc,
		trusted: true,
		background: "Sensitive context",
	});
	const moved2 = await call<ProjectSpace>("ops.updateProject", p2.id, { cwd: deniedDst });
	expect(moved2.trusted).toBe(false);
	expect(projectTrust.store.get(deniedDst)).toBe(false);
	await expect(readFile(join(deniedDst, ".pi", "project-space.json"), "utf8")).rejects.toThrow();
});

it("serializes concurrent creates, blocks busy/archived migration, rolls back failed moves, and clears zombie goals", async () => {
	const busyRuntime = [{ sessionId: "busy-1", streaming: true, compacting: false }];
	const { workDir, sessionList, moveSessionToProject, call } = await createFixture({
		activeRuntime: busyRuntime,
	});
	const dupDir = await makeProjectDir(workDir, "race-dir");
	const results = await Promise.allSettled([
		call<ProjectSpace>("ops.createProject", { name: "Race A", cwd: dupDir }),
		call<ProjectSpace>("ops.createProject", { name: "Race B", cwd: dupDir }),
	]);
	expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
	expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);

	const busyDst = await makeProjectDir(workDir, "busy-dst");
	const created = (results.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<ProjectSpace>)
		.value;
	sessionList.push(
		makeSession("busy-1", dupDir, { sessionFile: join(workDir, "busy-1.jsonl"), active: true }),
	);
	await expect(call("ops.updateProject", created.id, { cwd: busyDst })).rejects.toMatchObject({
		code: "SESSION_BUSY",
	});
	expect((await call<ProjectSpace[]>("ops.listProjects")).map((p) => p.cwd)).toEqual([dupDir]);

	busyRuntime.length = 0;
	moveSessionToProject.mockRejectedValueOnce(new Error("move boom"));
	await expect(call("ops.updateProject", created.id, { cwd: busyDst })).rejects.toThrow("move boom");
	expect((await call<ProjectSpace[]>("ops.listProjects")).map((p) => p.cwd)).toEqual([dupDir]);

	await call("ops.archiveProject", created.id);
	await expect(call("ops.updateProject", created.id, { cwd: busyDst })).rejects.toMatchObject({
		code: "INVALID_STATE",
	});
	await call("ops.updateProject", created.id, { archived: false });

	const goalDir = await makeProjectDir(workDir, "goal-edge", true);
	const gp = await call<ProjectSpace>("ops.createProject", {
		name: "GoalEdge",
		cwd: goalDir,
		trusted: true,
		goals: [
			{ id: "id with spaces!", title: '中文 "quoted" & <special> 🎯', done: true },
			{ id: "empty-title", title: "   ", done: false },
		],
	});
	expect(gp.goals).toEqual([{ id: "id-with-spaces", title: '中文 "quoted" & <special> 🎯', done: true }]);

	const spacePath = join(goalDir, ".pi", "project-space.json");
	const onDisk = JSON.parse(await readFile(spacePath, "utf8"));
	delete onDisk.items;
	await writeFile(spacePath, JSON.stringify(onDisk, null, 2), "utf8");
	expect((await call<ProjectSpace[]>("ops.listProjects")).find((p) => p.id === gp.id)?.goals).toEqual([]);
});
