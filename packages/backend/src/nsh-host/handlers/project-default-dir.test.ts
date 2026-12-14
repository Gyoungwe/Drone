import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { ProjectTrustService } from "../../services/project-trust";
import type { NshHostContext, ProjectSpace } from "../types";
import {
	defaultProjectsRoot,
	ensureManagedProjectDir,
	isDirectManagedSubdir,
	sanitizeProjectSubdirName,
} from "./project-default-dir";
import { createProjectOps } from "./projects";

async function createIsolatedFixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-default-dir-test-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const [agentDir, workDir, tmpHome] = [join(root, "agent"), join(root, "workspace"), join(root, "home")];
	await Promise.all([
		mkdir(agentDir, { recursive: true }),
		mkdir(workDir, { recursive: true }),
		mkdir(tmpHome, { recursive: true }),
	]);
	const projectsRoot = defaultProjectsRoot(tmpHome);
	const prevEnv = process.env.DRONE_PROJECTS_ROOT;
	process.env.DRONE_PROJECTS_ROOT = projectsRoot;
	onTestFinished(() => {
		if (prevEnv === undefined) delete process.env.DRONE_PROJECTS_ROOT;
		else process.env.DRONE_PROJECTS_ROOT = prevEnv;
	});
	const projectTrust = new ProjectTrustService({ agentDir, onRequest: () => undefined });
	onTestFinished(() => projectTrust.dispose());
	const sessions = {
		listAllSessions: async () => [],
		listArchivedSessionIds: async () => [],
		listActiveSessionRuntime: () => [],
	} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>;
	const ctx: NshHostContext = {
		backend: { projectTrust, sessions },
		agentDir,
		defaultCwd: workDir,
		workspaceRoots: new Set([workDir]),
		emitEvent: () => undefined,
	};
	const ops = createProjectOps(ctx);
	const create = async (raw: unknown): Promise<ProjectSpace> => {
		const h = ops["ops.createProject"];
		if (!h) throw new Error("Missing ops.createProject");
		return (await h(raw)) as ProjectSpace;
	};
	return { root, tmpHome, projectsRoot, ctx, projectTrust, create };
}

it("sanitizes project names while preserving CJK readability and rejecting reserved names", () => {
	expect(sanitizeProjectSubdirName("空间转录组肝肺轴队列")).toBe("空间转录组肝肺轴队列");
	expect(sanitizeProjectSubdirName('  ...RNA-seq   Study///v2: *?"<>|...  ')).toBe("RNA-seq Study-v2");
	expect(sanitizeProjectSubdirName("a\u0000b\u001fc---d")).toBe("a-b-c-d");
	expect(sanitizeProjectSubdirName("x".repeat(120))).toHaveLength(80);
	expect(sanitizeProjectSubdirName(`${"a".repeat(79)}.`)).toBe("a".repeat(79));
	for (const bad of ["", "   ", ".", "..", "...", "CON", "prn", "Aux", "NUL", "com1", "LPT9", "con.txt"]) {
		expect(sanitizeProjectSubdirName(bad)).toBe("project");
	}
});

it("validates direct managed subdirs and rejects traversal, nesting, or invalid leaves", () => {
	const fakeHome = resolve(tmpdir(), "fake-home");
	const root = join(fakeHome, "Documents", "Drone", "Projects");
	expect(isDirectManagedSubdir(join(root, "my-study"), root)).toBe(join(root, "my-study"));
	expect(isDirectManagedSubdir("~/Documents/Drone/Projects/study-1", root, fakeHome)).toBe(
		join(root, "study-1"),
	);
	for (const rejected of [
		"",
		root,
		`${root}/`,
		join(root, "nested", "deep"),
		`${root}/../escape`,
		`${root}/a/../b`,
		"~/Documents/Drone/Projects/../escape",
		"~otheruser/Documents/Drone/Projects/foo",
		"relative-study",
		join(root, "bad\0name"),
		join(root, "CON"),
	]) {
		expect(isDirectManagedSubdir(rejected, root, fakeHome)).toBeNull();
	}
});

it("auto-creates managed project directory for CJK names and avoids duplicate collisions with -2/-3", async () => {
	const { projectsRoot, ctx, create } = await createIsolatedFixture();
	const first = await create({ name: "空间转录组肝肺轴队列" });
	const expectedFirst = join(projectsRoot, "空间转录组肝肺轴队列");
	expect(first.cwd).toBe(expectedFirst);
	expect((await lstat(expectedFirst)).isDirectory()).toBe(true);
	expect(ctx.workspaceRoots.has(expectedFirst)).toBe(true);

	const second = await create({ name: "空间转录组肝肺轴队列" });
	const expectedSecond = join(projectsRoot, "空间转录组肝肺轴队列-2");
	expect(second.cwd).toBe(expectedSecond);
	expect((await lstat(expectedSecond)).isDirectory()).toBe(true);
	expect(ctx.workspaceRoots.has(expectedSecond)).toBe(true);

	// Pre-existing directory on disk should also be skipped.
	await mkdir(join(projectsRoot, "空间转录组肝肺轴队列-3"), { recursive: true });
	const third = await create({ name: "空间转录组肝肺轴队列" });
	expect(third.cwd).toBe(join(projectsRoot, "空间转录组肝肺轴队列-4"));
});

it("auto-creates explicit direct managed subdir when not yet on disk and preserves trust semantics", async () => {
	const { projectsRoot, ctx, projectTrust, create } = await createIsolatedFixture();
	const target = join(projectsRoot, "my-study");
	const created = await create({ name: "测试", cwd: target });
	expect(created.cwd).toBe(target);
	expect((await lstat(target)).isDirectory()).toBe(true);
	expect(ctx.workspaceRoots.has(target)).toBe(true);
	expect(projectTrust.store.get(target)).toBeNull();

	const trustedTarget = join(projectsRoot, "trusted-study");
	const trustedCreated = await create({ name: "受信任项目", cwd: trustedTarget, trusted: true });
	expect(trustedCreated.cwd).toBe(trustedTarget);
	expect(trustedCreated.trusted).toBe(true);
	expect(projectTrust.store.get(trustedTarget)).toBe(true);
});

it("rejects path traversal, multi-level unauthorized paths, non-dir target, and symlink hijacking", async () => {
	const { root, tmpHome, projectsRoot, ctx, create } = await createIsolatedFixture();
	// Path traversal and multi-level unauthorized paths must be rejected.
	await expect(create({ name: "Escape1", cwd: "~/Documents/Drone/Projects/../escape" })).rejects.toThrow();
	await expect(create({ name: "Escape2", cwd: join(projectsRoot, "..", "escape") })).rejects.toThrow();
	await expect(create({ name: "Nested", cwd: join(projectsRoot, "level1", "level2") })).rejects.toThrow();

	// Existing regular file at target path must be rejected.
	await mkdir(projectsRoot, { recursive: true });
	const blockingFile = join(projectsRoot, "not-a-dir");
	await writeFile(blockingFile, "hello", "utf8");
	await expect(create({ name: "FileTarget", cwd: blockingFile })).rejects.toMatchObject({
		code: "WORKSPACE_UNAVAILABLE",
	});

	// Leaf symlink escaping outside must be rejected.
	const outsideDir = await realpath(await mkdtemp(join(tmpdir(), "drone-outside-hijack-")));
	onTestFinished(() => rm(outsideDir, { recursive: true, force: true }));
	const leafLink = join(projectsRoot, "leaf-link");
	await symlink(outsideDir, leafLink);
	await expect(create({ name: "LeafLink", cwd: leafLink })).rejects.toMatchObject({
		code: "INVALID_PATH",
	});

	// Parent Projects directory replaced by a symlink -> outsideDir must be rejected for both explicit & omitted cwd.
	await rm(projectsRoot, { recursive: true, force: true });
	await symlink(outsideDir, projectsRoot);
	await expect(create({ name: "HijackAuto" })).rejects.toMatchObject({ code: "INVALID_PATH" });
	await expect(create({ name: "HijackExplicit", cwd: join(projectsRoot, "evil") })).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	await expect(ensureManagedProjectDir(ctx, undefined, "DirectCall", [], tmpHome)).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	expect(await lstat(join(outsideDir, "evil")).catch(() => null)).toBeNull();
	expect(ctx.workspaceRoots.has(outsideDir)).toBe(false);
	expect(root).toBeTruthy();
});
