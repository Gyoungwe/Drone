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

async function createFixture(options?: {
	withMove?: boolean;
	initialSessions?: FixtureSession[];
	archivedIds?: string[];
}) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-projects-test-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const workDir = join(root, "workspace");
	await mkdir(agentDir, { recursive: true });
	await mkdir(workDir, { recursive: true });

	const projectTrust = new ProjectTrustService({
		agentDir,
		onRequest: () => undefined,
	});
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

async function markProjectWithProtectedResource(dir: string) {
	await mkdir(join(dir, ".pi"), { recursive: true });
	await writeFile(join(dir, ".pi", "settings.json"), "{}", "utf8");
}

it("persists trusted toggle and allows creating/saving background when trusted (P0-1)", async () => {
	const { workDir, projectTrust, call } = await createFixture();
	const projDir = join(workDir, "atlas");
	await mkdir(projDir, { recursive: true });
	await markProjectWithProtectedResource(projDir);
	expect(projectTrust.read(projDir).trusted).toBe(false);

	// Untrusted + background must fail with UNTRUSTED and not write dirty trust
	await expect(
		call("ops.createProject", { name: "Atlas", cwd: projDir, trusted: false, background: "Blocked" }),
	).rejects.toMatchObject({ code: "UNTRUSTED" });
	expect(projectTrust.store.get(projDir)).toBeNull();

	// Create with trusted: true + background succeeds in one call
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
	const diskSpace = JSON.parse(await readFile(join(projDir, ".pi", "project-space.json"), "utf8"));
	expect(diskSpace.description).toBe("Single-cell atlas study");

	// Toggling trusted off and back on persists to ProjectTrustStore
	const untrusted = await call<ProjectSpace>("ops.updateProject", created.id, { trusted: false });
	expect(untrusted.trusted).toBe(false);
	expect(projectTrust.read(projDir).trusted).toBe(false);
	await expect(call("ops.updateProject", created.id, { background: "Should fail" })).rejects.toMatchObject({
		code: "UNTRUSTED",
	});

	const reTrusted = await call<ProjectSpace>("ops.updateProject", created.id, {
		trusted: true,
		background: "Updated atlas study",
	});
	expect(reTrusted).toMatchObject({ trusted: true, background: "Updated atlas study" });
});

it("expands ~/ paths within workspaceRoots while keeping tmpdir, protected roots, and PRIVATE_PATH blocked (P0-2a)", async () => {
	const { root, ctx, workDir, projectTrust, call } = await createFixture();
	const homeSandbox = await realpath(await mkdtemp(join(homedir(), ".drone-s3-24a-test-")));
	onTestFinished(() => rm(homeSandbox, { recursive: true, force: true }));
	const projA = join(homeSandbox, "study-a");
	const projB = join(homeSandbox, "study-b");
	await mkdir(projA, { recursive: true });
	await mkdir(projB, { recursive: true });
	ctx.workspaceRoots.add(homeSandbox);

	const homeReal = await realpath(homedir());
	const tildeA = `~/${relative(homeReal, projA)}`;
	const tildeB = `~/${relative(homeReal, projB)}`;

	const created = await call<ProjectSpace>("ops.createProject", { name: "Home Study", cwd: tildeA });
	expect(created.cwd).toBe(projA);

	const migrated = await call<ProjectSpace>("ops.updateProject", created.id, { cwd: tildeB });
	expect(migrated.cwd).toBe(projB);

	// Security red lines: ~ (home root), unauthorized tmpdir(), and agentDir / symlink must be rejected
	await expect(call("ops.createProject", { name: "HomeRoot", cwd: "~" })).rejects.toThrow();
	await expect(
		call("ops.createProject", { name: "OutsideTmp", cwd: tmpdir(), trusted: true }),
	).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
	expect(projectTrust.store.get(tmpdir())).toBeNull();

	const agentLink = join(workDir, "agent-link");
	await symlink(ctx.agentDir, agentLink);
	await expect(call("ops.createProject", { name: "AgentLinkOutside", cwd: agentLink })).rejects.toMatchObject(
		{
			code: "PATH_OUTSIDE_WORKSPACE",
		},
	);
	ctx.workspaceRoots.add(root);
	await expect(call("ops.createProject", { name: "AgentLink", cwd: agentLink })).rejects.toMatchObject({
		code: "PRIVATE_PATH",
	});
	await expect(call("ops.createProject", { name: "AgentDir", cwd: ctx.agentDir })).rejects.toMatchObject({
		code: "PRIVATE_PATH",
	});
});

it("migrates trust, project-space metadata, and session history on directory move (P0-2b)", async () => {
	const { ctx, workDir, sessionList, moveSessionToProject, call } = await createFixture();
	const oldDir = join(workDir, "proj-old");
	const newDir = join(workDir, "proj-new");
	await mkdir(oldDir, { recursive: true });
	await mkdir(newDir, { recursive: true });
	await markProjectWithProtectedResource(oldDir);
	await markProjectWithProtectedResource(newDir);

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
		{
			sessionId: "s1",
			cwd: oldDir,
			sessionFile: join(workDir, "s1.jsonl"),
			name: "Run 1",
			createdAt: 1,
			modifiedAt: 2,
			messageCount: 3,
			active: false,
		},
		{
			sessionId: "s2",
			cwd: oldDir,
			sessionFile: join(workDir, "s2.jsonl"),
			name: "Run 2",
			createdAt: 3,
			modifiedAt: 4,
			messageCount: 5,
			active: false,
		},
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
	expect(moveSessionToProject).toHaveBeenCalledWith("s1", join(workDir, "s1.jsonl"), newDir);
	expect(moveSessionToProject).toHaveBeenCalledWith("s2", join(workDir, "s2.jsonl"), newDir);
	expect(ctx.workspaceRoots.has(newDir)).toBe(true);

	const listed = await call<ProjectSpace[]>("ops.listProjects");
	expect(listed.map((p) => p.cwd)).toEqual([newDir]);

	const newDiskSpace = JSON.parse(await readFile(join(newDir, ".pi", "project-space.json"), "utf8"));
	expect(newDiskSpace.description).toBe("Virome assembly pipeline");
	expect(newDiskSpace.items).toHaveLength(2);
});

it("gracefully degrades directory migration when sessions mock has no moveSessionToProject", async () => {
	const { workDir, call } = await createFixture({ withMove: false });
	const oldDir = join(workDir, "minimal-old");
	const newDir = join(workDir, "minimal-new");
	await mkdir(oldDir, { recursive: true });
	await mkdir(newDir, { recursive: true });

	const created = await call<ProjectSpace>("ops.createProject", { name: "Minimal", cwd: oldDir });
	const migrated = await call<ProjectSpace>("ops.updateProject", created.id, { cwd: newDir });
	expect(migrated.cwd).toBe(newDir);
});

it("syncs project goals bidirectionally with project-space.json and keeps untrusted goals private (P0-3)", async () => {
	const { workDir, call } = await createFixture();
	const projDir = join(workDir, "goals-sync");
	await mkdir(projDir, { recursive: true });
	await markProjectWithProtectedResource(projDir);

	// Untrusted project saves goals privately without failing or writing project-space.json
	const created = await call<ProjectSpace>("ops.createProject", {
		name: "Goals",
		cwd: projDir,
		trusted: false,
		goals: [{ id: "g1", title: "Draft outline", done: false }],
	});
	expect(created.goals).toEqual([{ id: "g1", title: "Draft outline", done: false }]);

	// Turning on trust syncs existing private goals into project-space.json
	await call("ops.updateProject", created.id, { trusted: true });
	const spacePath = join(projDir, ".pi", "project-space.json");
	const afterTrust = JSON.parse(await readFile(spacePath, "utf8"));
	expect(afterTrust.items).toMatchObject([{ id: "g1", title: "Draft outline", status: "todo" }]);

	// Simulate Agent updating project-space.json directly (marking g1 done, adding in_progress g2)
	afterTrust.items = [
		{ id: "g1", title: "Draft outline", status: "done", updatedAt: 100 },
		{ id: "g2", title: "Verify stats", status: "in_progress", notes: "p < 0.01", updatedAt: 200 },
	];
	await writeFile(spacePath, JSON.stringify(afterTrust, null, 2), "utf8");

	const listed = await call<ProjectSpace[]>("ops.listProjects");
	expect(listed[0]?.goals).toEqual([
		{ id: "g1", title: "Draft outline", done: true },
		{ id: "g2", title: "Verify stats", done: false },
	]);

	// Updating goals from UI preserves untouched in_progress status and notes on g2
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
	const projDir = join(workDir, "counts");
	await mkdir(projDir, { recursive: true });
	await call("ops.createProject", { name: "Counts", cwd: projDir });

	sessionList.push(
		{
			sessionId: "a1",
			cwd: projDir,
			name: "Active 1",
			createdAt: 1,
			modifiedAt: 1,
			messageCount: 1,
			active: false,
		},
		{
			sessionId: "a2",
			cwd: projDir,
			name: "Active 2",
			createdAt: 2,
			modifiedAt: 2,
			messageCount: 1,
			active: false,
		},
		{
			sessionId: "arc-flag",
			cwd: projDir,
			name: "Archived Flag",
			createdAt: 3,
			modifiedAt: 3,
			messageCount: 1,
			active: false,
			archived: true,
		},
		{
			sessionId: "arc-list",
			cwd: projDir,
			name: "Archived List",
			createdAt: 4,
			modifiedAt: 4,
			messageCount: 1,
			active: false,
		},
	);
	archivedIds.push("arc-list");

	const listed = await call<ProjectSpace[]>("ops.listProjects");
	expect(listed[0]?.sessionCount).toBe(2);
});

it("supports rename, archive, explicit archived conflict message, and restore (P2-1)", async () => {
	const { ctx, workDir, call } = await createFixture();
	const projDir = join(workDir, "lifecycle");
	await mkdir(projDir, { recursive: true });

	const created = await call<ProjectSpace>("ops.createProject", { name: "Original", cwd: projDir });

	// Duplicate while active
	await expect(call("ops.createProject", { name: "Dup", cwd: projDir })).rejects.toMatchObject({
		code: "CONFLICT",
		message: "Project already registered",
	});

	// Rename
	const renamed = await call<ProjectSpace>("ops.updateProject", created.id, { name: "Renamed" });
	expect(renamed.name).toBe("Renamed");

	// Archive
	await call("ops.archiveProject", created.id);
	const afterArchive = await call<ProjectSpace[]>("ops.listProjects");
	expect(afterArchive[0]).toMatchObject({ id: created.id, name: "Renamed", archived: true });

	// Duplicate while archived gives explicit restore guidance
	await expect(call("ops.createProject", { name: "Recreate", cwd: projDir })).rejects.toMatchObject({
		code: "CONFLICT",
		message: "Project is archived; restore it from archived projects",
	});

	// Restore even if workspaceRoots no longer holds cwd
	ctx.workspaceRoots.delete(projDir);
	ctx.workspaceRoots.delete(workDir);
	const restored = await call<ProjectSpace>("ops.updateProject", created.id, { archived: false });
	expect(restored).toMatchObject({ id: created.id, name: "Renamed", archived: false });
	expect(ctx.workspaceRoots.has(projDir)).toBe(true);
});
