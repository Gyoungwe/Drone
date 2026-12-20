import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	type CaseProbeList,
	type CaseProbeStat,
	caseFolder,
	createCaseFoldProbe,
	pathFoldsCase,
} from "../src/permissions/case-fold.ts";

const createdDirs: string[] = [];
afterEach(() => {
	for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

/** In-memory tree: entry path -> inode; `fold` lists directories whose lookups ignore case. */
function fakeFs(entries: Record<string, number>, fold: string[] = []): [CaseProbeStat, CaseProbeList] {
	const stat: CaseProbeStat = (raw) => {
		const path = raw.replaceAll("\\", "/");
		const hit = fold.includes(parentOf(path))
			? Object.keys(entries).find((key) => key.toLowerCase() === path.toLowerCase())
			: path in entries
				? path
				: undefined;
		return hit === undefined ? undefined : { dev: 1n, ino: BigInt(entries[hit] ?? 0) };
	};
	const list: CaseProbeList = (raw) => {
		const dir = raw.replaceAll("\\", "/");
		if (dir !== "/" && !(dir in entries)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
		return Object.keys(entries)
			.filter((key) => parentOf(key) === dir)
			.map((key) => key.slice(key.lastIndexOf("/") + 1));
	};
	return [stat, list];
}

const linuxTree = {
	"/home": 1,
	"/home/alice": 2,
	"/var": 3,
	"/var/lib": 4,
	"/var/lib/drone": 5,
	"/mnt": 6,
	"/mnt/share": 7,
	"/mnt/share/drone": 8,
};

it("keeps case on case-sensitive directories (the #548 Linux examples)", () => {
	const folds = createCaseFoldProbe(...fakeFs(linuxTree));
	expect(folds("/home/alice")).toBe(false);
	expect(folds("/var/lib/Drone/memory/report.md")).toBe(false);
});

it("folds when any directory on the way ignores case, e.g. a CIFS share mounted on Linux", () => {
	const folds = createCaseFoldProbe(...fakeFs(linuxTree, ["/mnt/share"]));
	expect(folds("/mnt/share/DRONE/memory/x.md")).toBe(true);
	expect(createCaseFoldProbe(...fakeFs(linuxTree, ["/"]))("/home/alice")).toBe(true);
});

it("judges the deepest existing directory even when the next component does not exist yet", () => {
	// /var/lib/drone is a case-insensitive mount on a case-sensitive host; its memory folder is not created yet.
	const tree = { ...linuxTree, "/var/lib/drone/notes": 9 };
	expect(createCaseFoldProbe(...fakeFs(tree, ["/var/lib/drone"]))("/var/lib/drone/MEMORY/x.md")).toBe(true);
	expect(createCaseFoldProbe(...fakeFs(tree))("/var/lib/drone/MEMORY/x.md")).toBe(false);
	// Warm cache must not skip the existence check and walk into a directory that is not there.
	const warm = createCaseFoldProbe(...fakeFs(linuxTree));
	warm("/var/lib/drone");
	expect(warm("/var/lib/Drone/memory/report.md")).toBe(false);
	expect(warm("/HOME/alice")).toBe(false);
});

it("errs strict when the deepest existing directory is empty or cannot be listed", () => {
	expect(createCaseFoldProbe(...fakeFs(linuxTree))("/var/lib/drone/MEMORY/x.md")).toBe(true);
	const unreadable: CaseProbeList = () => {
		throw Object.assign(new Error("denied"), { code: "EACCES" });
	};
	expect(createCaseFoldProbe(fakeFs(linuxTree)[0], unreadable)("/var/lib/drone/MEMORY/x.md")).toBe(true);
	const digitsOnly = { ...linuxTree, "/var/lib/drone/2024": 9 };
	expect(createCaseFoldProbe(...fakeFs(digitsOnly))("/var/lib/drone/MEMORY/x.md")).toBe(true);
});

it("treats a name that exists in both cases as distinct entries", () => {
	const folds = createCaseFoldProbe(...fakeFs({ ...linuxTree, "/HOME": 9 }));
	expect(folds("/home/alice")).toBe(false);
});

it("errs strict when nothing can be probed or a probe fails", () => {
	expect(createCaseFoldProbe(...fakeFs(linuxTree))("/")).toBe(true);
	expect(createCaseFoldProbe(...fakeFs({}))("/nowhere/at/all")).toBe(true);
	expect(createCaseFoldProbe(...fakeFs({ "/2024": 1, "/2024/07": 2 }))("/2024/07")).toBe(true);
	const denied: CaseProbeStat = () => {
		throw Object.assign(new Error("denied"), { code: "EACCES" });
	};
	expect(createCaseFoldProbe(denied, () => [])("/home/alice")).toBe(true);
});

it("probes each directory once and then answers from cache", () => {
	const [real, list] = fakeFs(linuxTree);
	const stat = vi.fn(real);
	const folds = createCaseFoldProbe(stat, list);
	folds("/var/lib/drone");
	stat.mockClear();
	expect(folds("/var/lib/drone")).toBe(false);
	// Only the existence check per component remains; no case-flipped lookups are repeated.
	expect(stat.mock.calls.map(([p]) => p.replaceAll("\\", "/"))).toEqual([
		"/var",
		"/var/lib",
		"/var/lib/drone",
	]);
});

it("caseFolder applies NFC always and lower-cases only on folding filesystems", () => {
	const nfd = "/Café/X".normalize("NFD");
	expect(caseFolder("/p", () => false)(nfd)).toBe("/Café/X".normalize("NFC"));
	expect(caseFolder("/p", () => true)(nfd)).toBe("/café/x".normalize("NFC"));
});

it("agrees with the real filesystem about freshly made directories", () => {
	const root = mkdtempSync(join(tmpdir(), "case-fold-"));
	createdDirs.push(root);
	const probe = join(root, "Probe");
	mkdirSync(join(probe, "Seed"), { recursive: true });
	// Existing path: judged through its own components; the last lookup happens in `root`.
	expect(pathFoldsCase(probe)).toBe(existsSync(join(root, "PROBE")));
	// Missing tail: `Probe` is judged through its entry `Seed` (an empty directory would be strict).
	expect(createCaseFoldProbe()(join(probe, "inner"))).toBe(existsSync(join(probe, "SEED")));
});
