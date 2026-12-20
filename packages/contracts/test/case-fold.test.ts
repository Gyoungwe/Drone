import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	type CaseProbeStat,
	caseFolder,
	createCaseFoldProbe,
	pathFoldsCase,
} from "../src/permissions/case-fold.ts";

const createdDirs: string[] = [];
afterEach(() => {
	for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** In-memory tree: entry name -> inode; `fold` lists directories whose lookups ignore case. */
function fakeStat(entries: Record<string, number>, fold: string[] = []): CaseProbeStat {
	return (raw) => {
		const path = raw.replaceAll("\\", "/");
		const parent = path.slice(0, path.lastIndexOf("/")) || "/";
		const hit = fold.includes(parent)
			? Object.keys(entries).find((key) => key.toLowerCase() === path.toLowerCase())
			: path in entries
				? path
				: undefined;
		return hit === undefined ? undefined : { dev: 1n, ino: BigInt(entries[hit] ?? 0) };
	};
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
	const folds = createCaseFoldProbe(fakeStat(linuxTree));
	expect(folds("/home/alice")).toBe(false);
	expect(folds("/var/lib/Drone/memory/report.md")).toBe(false);
});

it("folds when any directory on the way ignores case, e.g. a CIFS share mounted on Linux", () => {
	const folds = createCaseFoldProbe(fakeStat(linuxTree, ["/mnt/share"]));
	expect(folds("/mnt/share/DRONE/memory/x.md")).toBe(true);
	expect(createCaseFoldProbe(fakeStat(linuxTree, ["/"]))("/home/alice")).toBe(true);
});

it("treats a name that exists in both cases as distinct entries", () => {
	const folds = createCaseFoldProbe(fakeStat({ ...linuxTree, "/HOME": 9 }));
	expect(folds("/home/alice")).toBe(false);
});

it("errs strict when nothing can be probed or a probe fails", () => {
	expect(createCaseFoldProbe(fakeStat(linuxTree))("/")).toBe(true);
	expect(createCaseFoldProbe(fakeStat(linuxTree))("/nowhere/at/all")).toBe(true);
	expect(createCaseFoldProbe(fakeStat({ "/2024": 1, "/2024/07": 2 }))("/2024/07")).toBe(true);
	const denied: CaseProbeStat = () => {
		throw Object.assign(new Error("denied"), { code: "EACCES" });
	};
	expect(createCaseFoldProbe(denied)("/home/alice")).toBe(true);
});

it("probes each directory once and then answers from cache", () => {
	const stat = vi.fn(fakeStat(linuxTree));
	const folds = createCaseFoldProbe(stat);
	folds("/var/lib/drone");
	const calls = stat.mock.calls.length;
	expect(folds("/var/lib/drone")).toBe(false);
	expect(stat.mock.calls.length).toBe(calls);
});

it("caseFolder applies NFC always and lower-cases only on folding filesystems", () => {
	const nfd = "/Café/X".normalize("NFD");
	expect(caseFolder("/p", () => false)(nfd)).toBe("/Café/X".normalize("NFC"));
	expect(caseFolder("/p", () => true)(nfd)).toBe("/café/x".normalize("NFC"));
});

it("agrees with the real filesystem about a freshly made directory", () => {
	const root = mkdtempSync(join(tmpdir(), "case-fold-"));
	createdDirs.push(root);
	mkdirSync(join(root, "Probe"));
	expect(pathFoldsCase(join(root, "Probe", "inner"))).toBe(existsSync(join(root, "PROBE")));
});
