import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	canonical,
	canonicalAsync,
	createProjectRoster,
	PROJECT_ROSTER_FILE,
	realpathAsync,
} from "./project-roster";

const dirs = { base: "", agent: "", daily: "", project: "" };
const sessionCwds: string[] = [];
const roster = () =>
	createProjectRoster({
		agentDir: dirs.agent,
		dailyDir: dirs.daily,
		listSessionCwds: async () => sessionCwds,
	});
const rosterFile = () => JSON.parse(readFileSync(join(dirs.agent, "drone", PROJECT_ROSTER_FILE), "utf8"));

beforeEach(() => {
	dirs.base = realpathSync(mkdtempSync(join(tmpdir(), "drone-project-roster-")));
	dirs.agent = join(dirs.base, "agent");
	dirs.daily = join(dirs.base, "daily");
	dirs.project = join(dirs.base, "project");
	for (const dir of [dirs.agent, dirs.daily, dirs.project]) mkdirSync(dir);
	sessionCwds.length = 0;
});
afterEach(() => rmSync(dirs.base, { recursive: true, force: true }));

describe("project roster", () => {
	it("registers the realpath once, whichever path the user picked", async () => {
		const link = join(dirs.base, "link");
		symlinkSync(dirs.project, link);
		expect(await roster().add(link)).toEqual({
			root: dirs.project,
			roster: { projects: [dirs.project], legacyImported: false },
		});
		await roster().add(dirs.project);
		expect(rosterFile().projects).toEqual([dirs.project]);
	});

	it("refuses the daily space, relative paths and files", async () => {
		await expect(roster().add(dirs.daily)).rejects.toThrow(/日常空间/);
		await expect(roster().add("project")).rejects.toThrow(/绝对路径/);
		writeFileSync(join(dirs.base, "file"), "");
		await expect(roster().add(join(dirs.base, "file"))).rejects.toThrow(/不是文件夹/);
		expect((await roster().list()).projects).toEqual([]);
	});

	it("removes only the roster entry, leaving the folder alone", async () => {
		writeFileSync(join(dirs.project, "data.txt"), "keep");
		await roster().add(dirs.project);
		expect(await roster().remove(dirs.project)).toEqual({ projects: [], legacyImported: false });
		expect(readdirSync(dirs.project)).toEqual(["data.txt"]);
	});

	it("counts session-history folders as registered, nothing else", async () => {
		const other = join(dirs.base, "other");
		mkdirSync(other);
		expect(await roster().isRegistered(other)).toBe(false);
		sessionCwds.push(other);
		expect(await roster().isRegistered(other)).toBe(true);
		await roster().add(dirs.project);
		expect(await roster().isRegistered(dirs.project)).toBe(true);
	});
});

describe("legacy localStorage import", () => {
	it("imports once with a completion marker, keeping folders that are not there right now", async () => {
		const gone = join(dirs.base, "unmounted");
		const state = await roster().importLegacy([dirs.project, gone, dirs.daily, "relative", dirs.project]);
		expect(state).toEqual({ projects: [dirs.project, gone], legacyImported: true });
		expect(rosterFile()).toEqual({ v: 1, projects: [dirs.project, gone], legacyImported: true });
		expect(await roster().importLegacy([join(dirs.base, "later")])).toEqual(state);
	});

	it("canonicalizes and deduplicates legacy symlink paths by realpath", async () => {
		const link = join(dirs.base, "link");
		symlinkSync(dirs.project, link);
		const state = await roster().importLegacy([link, dirs.project, join(link, "."), join(dirs.daily, ".")]);
		expect(state.projects).toEqual([dirs.project]);
		expect(await roster().add(dirs.project)).toEqual({ root: dirs.project, roster: state });
		expect(await roster().isRegistered(dirs.project)).toBe(true);
		expect((await roster().remove(dirs.project)).projects).toEqual([]);
	});

	it("canonicalizes non-existent child paths under a symlinked ancestor", () => {
		const link = join(dirs.base, "link-ancestor");
		symlinkSync(dirs.project, link);
		expect(canonical(join(link, "nested", "future-dir"))).toBe(join(dirs.project, "nested", "future-dir"));
	});

	it("handles empty strings, relative paths, dangling symlinks, and symlink loops without crashing or looping", () => {
		expect(canonical("")).toBe("");
		expect(canonical("   ")).toBe("");
		expect(canonical(".")).toBe(realpathSync(process.cwd()));
		const dangling = join(dirs.base, "dangling");
		symlinkSync(join(dirs.base, "no-such-target"), dangling);
		expect(canonical(dangling)).toBe(dangling);
		const loopA = join(dirs.base, "loop-a");
		const loopB = join(dirs.base, "loop-b");
		symlinkSync(loopB, loopA);
		symlinkSync(loopA, loopB);
		expect(canonical(loopA)).toBe(loopA);
		expect(canonical(join(loopA, "child"))).toBe(join(loopA, "child"));
	});

	it("keeps the marker unset when the import cannot be written, so the next start retries", async () => {
		mkdirSync(join(dirs.agent, "drone"), { recursive: true });
		writeFileSync(join(dirs.agent, "drone", PROJECT_ROSTER_FILE), "{broken");
		await expect(roster().importLegacy([dirs.project])).rejects.toThrow();
		rmSync(join(dirs.agent, "drone", PROJECT_ROSTER_FILE));
		expect((await roster().list()).legacyImported).toBe(false);
		expect(await roster().importLegacy([dirs.project])).toEqual({
			projects: [dirs.project],
			legacyImported: true,
		});
	});
});

it("keeps canonicalAsync and realpathAsync identical to sync canonical/realpathSync across symlinks, missing leaves, and tmpdir", async () => {
	const rawTmp = tmpdir();
	expect(await realpathAsync(rawTmp)).toBe(realpathSync(rawTmp));
	expect(await canonicalAsync(rawTmp)).toBe(canonical(rawTmp));
	expect(await canonicalAsync("")).toBe(canonical(""));
	expect(await canonicalAsync("   ")).toBe(canonical("   "));
	expect(await canonicalAsync(`${dirs.project}${sep}`)).toBe(canonical(`${dirs.project}${sep}`));

	const alias = join(dirs.base, "alias-project");
	symlinkSync(dirs.project, alias);
	const cases = [dirs.project, alias, join(alias, "future", "nested"), join(dirs.base, "not-yet-created")];
	for (const target of cases) {
		expect(await canonicalAsync(target)).toBe(canonical(target));
	}

	const dangling = join(dirs.base, "dangling-async");
	symlinkSync(join(dirs.base, "missing-async-target"), dangling);
	expect(await canonicalAsync(dangling)).toBe(canonical(dangling));
});
