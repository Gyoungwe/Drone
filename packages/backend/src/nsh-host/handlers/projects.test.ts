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
const readSpace = async (dir: string) =>
	JSON.parse(await readFile(join(dir, ".pi", "project-space.json"), "utf8"));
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
	activeRuntime?: Array<{ sessionId: string; streaming: boolean; compacting: boolean }>;
}) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-projects-test-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const [agentDir, workDir] = [join(root, "agent"), join(root, "workspace")];
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(workDir, { recursive: true })]);
	const projectTrust = new ProjectTrustService({ agentDir, onRequest: () => undefined });
	onTestFinished(() => projectTrust.dispose());
	const sessionList: FixtureSession[] = [];
	const archivedIds: string[] = [];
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
		const h = ops[method];
		if (!h) throw new Error(`Missing handler: ${method}`);
		return (await h(...args)) as T;
	};
	return {
		root,
		workDir,
		ctx,
		projectTrust,
		sessionList,
		archivedIds,
		moveSessionToProject,
		call,
		create: (raw: unknown) => call<ProjectSpace>("ops.createProject", raw),
		update: (id: string, patch: unknown) => call<ProjectSpace>("ops.updateProject", id, patch),
		list: () => call<ProjectSpace[]>("ops.listProjects"),
	};
}

it("persists trusted toggle and allows creating/saving background when trusted (P0-1)", async () => {
	const { workDir, projectTrust, create, update } = await createFixture();
	const projDir = await makeProjectDir(workDir, "atlas", true);
	expect(projectTrust.read(projDir).trusted).toBe(false);
	await expect(
		create({ name: "Atlas", cwd: projDir, trusted: false, background: "Blocked" }),
	).rejects.toMatchObject({
		code: "UNTRUSTED",
	});
	expect(projectTrust.store.get(projDir)).toBeNull();

	const created = await create({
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
	expect((await readSpace(projDir)).description).toBe("Single-cell atlas study");
	expect((await update(created.id, { trusted: false })).trusted).toBe(false);
	expect(projectTrust.read(projDir).trusted).toBe(false);
	await expect(update(created.id, { background: "Should fail" })).rejects.toMatchObject({
		code: "UNTRUSTED",
	});
	expect(await update(created.id, { trusted: true, background: "Updated atlas study" })).toMatchObject({
		trusted: true,
		background: "Updated atlas study",
	});
});

it("expands ~/ paths within workspaceRoots while keeping tmpdir, protected roots, and PRIVATE_PATH blocked (P0-2a)", async () => {
	const { root, ctx, workDir, projectTrust, create, update } = await createFixture();
	const homeSandbox = await realpath(await mkdtemp(join(homedir(), ".drone-s3-24a-test-")));
	onTestFinished(() => rm(homeSandbox, { recursive: true, force: true }));
	const [projA, projB] = [
		await makeProjectDir(homeSandbox, "study-a"),
		await makeProjectDir(homeSandbox, "study-b"),
	];
	ctx.workspaceRoots.add(homeSandbox);
	const homeReal = await realpath(homedir());
	const created = await create({ name: "Home Study", cwd: `~/${relative(homeReal, projA)}` });
	expect(created.cwd).toBe(projA);
	expect((await update(created.id, { cwd: `~/${relative(homeReal, projB)}` })).cwd).toBe(projB);
	await expect(create({ name: "HomeRoot", cwd: "~" })).rejects.toThrow();
	await expect(create({ name: "OutsideTmp", cwd: tmpdir(), trusted: true })).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	expect(projectTrust.store.get(tmpdir())).toBeNull();
	const agentLink = join(workDir, "agent-link");
	await symlink(ctx.agentDir, agentLink);
	await expect(create({ name: "LinkOut", cwd: agentLink })).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	ctx.workspaceRoots.add(root);
	for (const p of [agentLink, ctx.agentDir])
		await expect(create({ name: "Priv", cwd: p })).rejects.toMatchObject({ code: "PRIVATE_PATH" });
});

it("migrates trust, project-space metadata, and session history on directory move (P0-2b)", async () => {
	const { ctx, workDir, sessionList, moveSessionToProject, create, update, list } = await createFixture();
	const [oldDir, newDir] = await Promise.all([
		makeProjectDir(workDir, "proj-old", true),
		makeProjectDir(workDir, "proj-new", true),
	]);
	const goals = [
		{ id: "g-qc", title: "Run QC", done: true },
		{ id: "g-asm", title: "Assemble contigs", done: false },
	];
	const created = await create({
		name: "Virome",
		cwd: oldDir,
		trusted: true,
		background: "Virome assembly pipeline",
		goals,
	});
	sessionList.push(
		makeSession("s1", oldDir, { sessionFile: join(workDir, "s1.jsonl") }),
		makeSession("s2", oldDir, { sessionFile: join(workDir, "s2.jsonl") }),
	);
	expect(await update(created.id, { cwd: newDir })).toMatchObject({
		id: created.id,
		cwd: newDir,
		trusted: true,
		background: "Virome assembly pipeline",
		sessionCount: 2,
		goals,
	});
	expect(moveSessionToProject).toHaveBeenCalledTimes(2);
	expect(ctx.workspaceRoots.has(newDir)).toBe(true);
	expect((await list()).map((p) => p.cwd)).toEqual([newDir]);
	const newDiskSpace = await readSpace(newDir);
	expect(newDiskSpace).toMatchObject({ description: "Virome assembly pipeline" });
	expect(newDiskSpace.items).toHaveLength(2);
});

it("gracefully degrades migration without moveSessionToProject and excludes archived sessions (P1-3)", async () => {
	const { workDir, sessionList, archivedIds, create, update, list } = await createFixture({
		withMove: false,
	});
	const [oldDir, newDir] = await Promise.all([
		makeProjectDir(workDir, "min-old"),
		makeProjectDir(workDir, "min-new"),
	]);
	const created = await create({ name: "Minimal", cwd: oldDir });
	expect((await update(created.id, { cwd: newDir })).cwd).toBe(newDir);
	sessionList.push(
		makeSession("a1", newDir),
		makeSession("a2", newDir),
		makeSession("arc-flag", newDir, { archived: true }),
		makeSession("arc-list", newDir),
	);
	archivedIds.push("arc-list");
	expect((await list())[0]?.sessionCount).toBe(2);
});

it("syncs project goals bidirectionally with project-space.json and keeps untrusted goals private (P0-3)", async () => {
	const { workDir, create, update, list } = await createFixture();
	const projDir = await makeProjectDir(workDir, "goals-sync", true);
	const created = await create({
		name: "Goals",
		cwd: projDir,
		trusted: false,
		goals: [{ id: "g1", title: "Draft outline", done: false }],
	});
	expect(created.goals).toEqual([{ id: "g1", title: "Draft outline", done: false }]);
	await expect(readSpace(projDir)).rejects.toThrow();

	await update(created.id, { trusted: true });
	const spacePath = join(projDir, ".pi", "project-space.json");
	const afterTrust = await readSpace(projDir);
	expect(afterTrust.items).toMatchObject([{ id: "g1", title: "Draft outline", status: "todo" }]);
	afterTrust.items = [
		{ id: "g1", title: "Draft outline", status: "done", updatedAt: 100 },
		{ id: "g2", title: "Verify stats", status: "in_progress", notes: "p < 0.01", updatedAt: 200 },
	];
	await writeFile(spacePath, JSON.stringify(afterTrust, null, 2), "utf8");
	expect((await list())[0]?.goals).toEqual([
		{ id: "g1", title: "Draft outline", done: true },
		{ id: "g2", title: "Verify stats", done: false },
	]);
	await update(created.id, {
		goals: [
			{ id: "g1", title: "Draft outline", done: true },
			{ id: "g2", title: "Verify stats", done: false },
			{ id: "g3", title: "Submit manuscript", done: false },
		],
	});
	expect((await readSpace(projDir)).items).toMatchObject([
		{ id: "g1", status: "done" },
		{ id: "g2", status: "in_progress", notes: "p < 0.01" },
		{ id: "g3", title: "Submit manuscript", status: "todo" },
	]);
});

it("supports rename, archive, explicit archived conflict message, and restore (P2-1)", async () => {
	const { ctx, workDir, call, create, update, list } = await createFixture();
	const projDir = await makeProjectDir(workDir, "lifecycle");
	const created = await create({ name: "Original", cwd: projDir });
	await expect(create({ name: "Dup", cwd: projDir })).rejects.toMatchObject({
		code: "CONFLICT",
		message: "Project already registered",
	});
	expect((await update(created.id, { name: "Renamed" })).name).toBe("Renamed");
	await call("ops.archiveProject", created.id);
	expect((await list())[0]).toMatchObject({ id: created.id, archived: true });
	await expect(create({ name: "Recreate", cwd: projDir })).rejects.toMatchObject({
		code: "CONFLICT",
		message: "Project is archived; restore it from archived projects",
	});
	ctx.workspaceRoots.delete(projDir);
	ctx.workspaceRoots.delete(workDir);
	expect(await update(created.id, { archived: false })).toMatchObject({
		id: created.id,
		name: "Renamed",
		archived: false,
	});
	expect(ctx.workspaceRoots.has(projDir)).toBe(true);
});

it("blocks keepingExisting symlink swap escape and refuses dirty trust writes on invalid/broken paths (S3-24a security)", async () => {
	const { ctx, workDir, projectTrust, call, create, update, list } = await createFixture();
	const projDir = await makeProjectDir(workDir, "swap-proj");
	const outsideDir = await realpath(await mkdtemp(join(tmpdir(), "drone-outside-swap-")));
	onTestFinished(() => rm(outsideDir, { recursive: true, force: true }));
	const created = await create({ name: "Swap", cwd: projDir });
	await call("ops.archiveProject", created.id);
	await rm(projDir, { recursive: true, force: true });
	await symlink(outsideDir, projDir);
	await expect(update(created.id, { archived: false })).rejects.toMatchObject({ code: "INVALID_PATH" });
	await expect(update(outsideDir, { archived: false })).rejects.toMatchObject({
		code: "PATH_OUTSIDE_WORKSPACE",
	});
	expect(ctx.workspaceRoots.has(outsideDir)).toBe(false);

	const [missingDir, regularFile, danglingLink] = [
		join(workDir, "does-not-exist"),
		join(workDir, "notes.txt"),
		join(workDir, "dangling-link"),
	];
	await writeFile(regularFile, "hello", "utf8");
	await symlink(join(workDir, "never-existed"), danglingLink);
	for (const bad of [missingDir, regularFile]) {
		await expect(create({ name: "Bad", cwd: bad, trusted: true })).rejects.toMatchObject({
			code: "WORKSPACE_UNAVAILABLE",
		});
		expect(projectTrust.store.get(bad)).toBeNull();
	}
	for (const bad of [danglingLink, "~otheruser", "~/../etc", `${workDir}\0bad`]) {
		await expect(create({ name: "Bad", cwd: bad, trusted: true })).rejects.toThrow();
		expect(projectTrust.store.get(bad)).toBeNull();
	}
	const brokenDir = await makeProjectDir(workDir, "broken-space", true);
	await writeFile(join(brokenDir, ".pi", "project-space.json"), "{corrupt", "utf8");
	await expect(create({ name: "Broken", cwd: brokenDir, trusted: true, background: "x" })).rejects.toThrow();
	expect(projectTrust.store.get(brokenDir)).toBeNull();
	expect((await list()).some((p) => p.cwd === brokenDir)).toBe(false);
	const brokenU = await create({ name: "BrokenU", cwd: brokenDir, trusted: false });
	await expect(update(brokenU.id, { trusted: true, background: "x" })).rejects.toThrow();
	expect(projectTrust.store.get(brokenDir)).toBe(false);
});

it("prevents silent trust escalation and explicit-deny override during migration (S3-24a security)", async () => {
	const { workDir, projectTrust, create, update } = await createFixture();
	const [cleanSrc, protectedDst, trustedSrc, deniedDst] = await Promise.all([
		makeProjectDir(workDir, "clean-src"),
		makeProjectDir(workDir, "protected-dst", true),
		makeProjectDir(workDir, "trusted-src", true),
		makeProjectDir(workDir, "denied-dst", true),
	]);
	const p1 = await create({ name: "ImplicitSrc", cwd: cleanSrc });
	expect([p1.trusted, projectTrust.store.get(cleanSrc)]).toEqual([true, null]);
	expect((await update(p1.id, { cwd: protectedDst })).trusted).toBe(false);
	expect(projectTrust.store.get(protectedDst)).toBeNull();
	await expect(readSpace(protectedDst)).rejects.toThrow();

	projectTrust.store.set(deniedDst, false);
	const p2 = await create({ name: "TrustedSrc", cwd: trustedSrc, trusted: true, background: "Sensitive" });
	expect((await update(p2.id, { cwd: deniedDst })).trusted).toBe(false);
	expect(projectTrust.store.get(deniedDst)).toBe(false);
	await expect(readSpace(deniedDst)).rejects.toThrow();
});

it("serializes concurrent creates, blocks busy/archived migration, rolls back failed moves, and clears zombie goals", async () => {
	const busyRuntime = [{ sessionId: "busy-1", streaming: true, compacting: false }];
	const { workDir, projectTrust, sessionList, moveSessionToProject, call, create, update, list } =
		await createFixture({ activeRuntime: busyRuntime });
	const dupDir = await makeProjectDir(workDir, "race-dir", true);
	const results = await Promise.allSettled([
		create({ name: "Race A", cwd: dupDir, trusted: true, background: "bg" }),
		create({ name: "Race B", cwd: dupDir, trusted: true, background: "bg" }),
	]);
	expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
	expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
	const [busyDst, subDir, siblingDir] = await Promise.all([
		makeProjectDir(workDir, "busy-dst", true),
		makeProjectDir(dupDir, "nested"),
		makeProjectDir(workDir, "race-dir-sibling"),
	]);
	const created = (results.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<ProjectSpace>)
		.value;
	sessionList.push(
		makeSession("busy-1", dupDir, { sessionFile: join(workDir, "busy-1.jsonl"), active: true }),
		makeSession("s-ok", dupDir, { sessionFile: join(workDir, "s-ok.jsonl") }),
		makeSession("s-sub", subDir, { sessionFile: join(workDir, "s-sub.jsonl") }),
		makeSession("s-sib", siblingDir, { sessionFile: join(workDir, "s-sib.jsonl") }),
	);
	await expect(update(created.id, { cwd: busyDst })).rejects.toMatchObject({ code: "SESSION_BUSY" });
	expect((await list()).map((p) => p.cwd)).toEqual([dupDir]);
	expect(projectTrust.store.get(busyDst)).toBeNull();

	busyRuntime.length = 0;
	const origMove = moveSessionToProject.getMockImplementation();
	moveSessionToProject.mockReset();
	if (origMove) moveSessionToProject.mockImplementationOnce(origMove);
	moveSessionToProject.mockRejectedValueOnce(new Error("move boom"));
	if (origMove) moveSessionToProject.mockImplementation(origMove);
	await expect(update(created.id, { cwd: busyDst })).rejects.toThrow("move boom");
	expect((await list()).map((p) => p.cwd)).toEqual([dupDir]);
	expect(projectTrust.store.get(busyDst)).toBeNull();
	expect(sessionList.map((s) => [s.sessionId, s.cwd])).toEqual([
		["busy-1", dupDir],
		["s-ok", dupDir],
		["s-sub", subDir],
		["s-sib", siblingDir],
	]);
	await expect(readSpace(busyDst)).rejects.toThrow();

	await call("ops.archiveProject", created.id);
	await expect(update(created.id, { cwd: busyDst })).rejects.toMatchObject({ code: "INVALID_STATE" });
	await update(created.id, { archived: false });

	const goalDir = await makeProjectDir(workDir, "goal-edge", true);
	const gp = await create({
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
	const onDisk = await readSpace(goalDir);
	delete onDisk.items;
	await writeFile(spacePath, JSON.stringify(onDisk, null, 2), "utf8");
	expect((await list()).find((p) => p.id === gp.id)?.goals).toEqual([]);
});
