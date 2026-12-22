import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { listProjectsNonBlocking } from "../nsh-host/handlers/projects-io";
import {
	areSameProjectPaths,
	areSameProjectPathsSync,
	filterByProjectDir,
	foldProjectPath,
	normalizeLocalProjectDir,
} from "./project-path";

it("normalizes macOS APFS case, Unicode NFC/NFD, trailing slashes, and symlinks", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-path-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const nfcName = "课题-café".normalize("NFC");
	const nfdName = nfcName.normalize("NFD");
	const realDir = join(root, nfcName);
	const linkDir = join(root, "alias-link");
	await mkdir(realDir, { recursive: true });
	await symlink(realDir, linkDir);

	expect(await areSameProjectPaths(realDir, `${realDir}/`)).toBe(true);
	expect(await areSameProjectPaths(realDir, linkDir)).toBe(true);
	expect(await areSameProjectPaths(`/work/${nfcName}`, `/work/${nfdName}`, "darwin")).toBe(true);
	expect(
		await areSameProjectPaths(`/work/${nfcName}`.toUpperCase(), `/work/${nfcName}`.toLowerCase(), "darwin"),
	).toBe(true);
	if (process.platform === "darwin" || process.platform === "win32") {
		expect(await areSameProjectPaths(join(root, nfcName), join(root, nfdName))).toBe(true);
		expect(
			await areSameProjectPaths(join(root, nfcName).toUpperCase(), join(root, nfcName).toLowerCase()),
		).toBe(true);
	}
	expect(areSameProjectPathsSync(realDir, linkDir)).toBe(true);
	expect(normalizeLocalProjectDir(linkDir)).toBe(realDir);
});

it("normalizes Windows slashes, drive case, trailing slashes, and UNC paths while preserving root", () => {
	expect(foldProjectPath("C:\\Users\\Alice\\Proj\\", "win32")).toBe(
		foldProjectPath("c:/users/alice/proj", "win32"),
	);
	expect(foldProjectPath("C:\\\\", "win32")).toBe("c:\\");
	expect(foldProjectPath("C:\\", "win32")).toBe("c:\\");
	expect(foldProjectPath("\\\\Server\\Share\\Lab\\", "win32")).toBe("\\\\server\\share\\lab");
	expect(foldProjectPath("C:\\Users\\Alice\\\\Proj/", "win32")).toBe("c:\\users\\alice\\proj");
	expect(foldProjectPath("C:\\Users\\Alice\\a\\..\\Proj\\", "win32")).toBe("c:\\users\\alice\\proj");
	expect(foldProjectPath("/", "linux")).toBe("/");
	expect(foldProjectPath("///", "linux")).toBe("/");
});

it("respects Linux case sensitivity and supports injected casefold probe", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-linux-case-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const upperDir = join(root, "ProjA");
	const lowerDir = join(root, "proja");
	await mkdir(upperDir, { recursive: true });
	expect(foldProjectPath("/work/ProjA", { platform: "linux", foldsCase: () => false })).not.toBe(
		foldProjectPath("/work/proja", { platform: "linux", foldsCase: () => false }),
	);
	expect(foldProjectPath("/work/ProjA", { platform: "linux", foldsCase: () => true })).toBe(
		foldProjectPath("/work/proja", { platform: "linux", foldsCase: () => true }),
	);
	expect(
		await areSameProjectPaths("/work/ProjA", "/work/proja", { platform: "linux", foldsCase: () => false }),
	).toBe(false);
	expect(
		await areSameProjectPaths("/work/ProjA", "/work/proja", { platform: "linux", foldsCase: () => true }),
	).toBe(true);
	if (process.platform !== "win32") {
		expect(await areSameProjectPaths(upperDir, lowerDir, { platform: "linux", foldsCase: () => false })).toBe(
			false,
		);
		expect(await areSameProjectPaths(upperDir, lowerDir, { platform: "linux", foldsCase: () => true })).toBe(
			true,
		);
	}
});

it("fails closed on empty, whitespace, relative, prefix-colliding, or NUL paths", async () => {
	expect(await areSameProjectPaths("", "")).toBe(false);
	expect(await areSameProjectPaths("/work/a", "")).toBe(false);
	expect(await areSameProjectPaths("/work/a", "/work/a\0")).toBe(false);
	expect(await areSameProjectPaths(process.cwd(), ".")).toBe(false);
	expect(await areSameProjectPaths(process.cwd(), "./")).toBe(false);
	expect(areSameProjectPathsSync(process.cwd(), ".")).toBe(false);
	expect(await areSameProjectPaths("/work/proj", "/work/proj-2", "darwin")).toBe(false);
	expect(foldProjectPath("C:relative", "win32")).toBe("");
	expect(foldProjectPath("\\drive-relative", "win32")).toBe("");
	expect(foldProjectPath("\\\\only-host", "win32")).toBe("");
	expect(normalizeLocalProjectDir("")).toBeUndefined();
	expect(normalizeLocalProjectDir("relative/path")).toBeUndefined();
	expect(normalizeLocalProjectDir("/work/a\0b")).toBeUndefined();

	const items = [
		{ id: "1", dir: "/work/a" },
		{ id: "2", dir: undefined },
		{ id: "3", dir: "/work/ab" },
		{ id: "4", dir: process.cwd() },
	];
	expect(await filterByProjectDir(items, "/work/a/", (x) => x.dir, { platform: "darwin" })).toEqual([
		{ id: "1", dir: "/work/a" },
	]);
	expect(await filterByProjectDir(items, "", (x) => x.dir)).toEqual([]);
	expect(await filterByProjectDir(items, ".", (x) => x.dir)).toEqual([]);
});

it("matches saved project metadata lexically and session counts canonically in listProjectsNonBlocking", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-proj-io-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const [projA, linkA] = [join(root, "Atlas"), join(root, "atlas-link")];
	await mkdir(projA, { recursive: true });
	await symlink(projA, linkA);
	const saved = [
		{ id: "saved-atlas", cwd: `${projA}/`, name: "Atlas Study", trusted: true, goals: [], sessionCount: 0 },
	];
	const metas = [
		{ sessionId: "s-1", cwd: `${linkA}/`, createdAt: 1, modifiedAt: 2, messageCount: 1, active: false },
		{ sessionId: "s-2", cwd: projA, createdAt: 1, modifiedAt: 2, messageCount: 1, active: false },
	];
	const rows = await listProjectsNonBlocking({
		projects: [projA],
		saved,
		metas,
		archivedIds: [],
		isTrusted: () => true,
		readMeta: async () => ({}),
		spaceItemsToGoals: () => [],
		probeDir: async () => true,
	});
	expect(rows).toMatchObject([{ id: "saved-atlas", name: "Atlas Study", sessionCount: 2 }]);
});
