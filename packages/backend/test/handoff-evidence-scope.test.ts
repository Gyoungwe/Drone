import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { normalizeEvidence } from "../src/handoffs/evidence";

// T660 round 2, item 1: file evidence only inside the run's working directory or an authorized root
// (after resolving symlinks). Outside, an existing and a missing file get the same refusal, so the
// tool cannot probe whether arbitrary paths exist. Stored paths are relative to the working directory.

const dirs = { root: "", cwd: "", outside: "" };
const refused = (raw: string) => ({
	error: `file not available inside this run's working directory or authorized roots: ${raw}`,
});

beforeEach(async () => {
	dirs.root = await realpath(await mkdtemp(join(tmpdir(), "drone-handoff-scope-")));
	dirs.cwd = join(dirs.root, "project");
	dirs.outside = join(dirs.root, "outside");
	await mkdir(join(dirs.cwd, "data"), { recursive: true });
	await mkdir(dirs.outside);
	await mkdir(join(dirs.root, "home"));
	await writeFile(join(dirs.cwd, "data", "samples.tsv"), "id\n");
	await writeFile(join(dirs.outside, "secret.txt"), "x\n");
	await writeFile(join(dirs.root, "home", "notes.txt"), "x\n");
	vi.stubEnv("HOME", join(dirs.root, "home"));
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(dirs.root, { recursive: true, force: true });
});

const check = (path: string, roots: string[] = [], label?: string) =>
	normalizeEvidence({ kind: "file", path, ...(label ? { label } : {}) }, { cwd: dirs.cwd, roots });

it("refuses an existing and a missing file outside the project with the same message", async () => {
	expect(await check(join(dirs.outside, "secret.txt"))).toEqual(refused(join(dirs.outside, "secret.txt")));
	expect(await check(join(dirs.outside, "missing.txt"))).toEqual(refused(join(dirs.outside, "missing.txt")));
	const exists = await check(join(dirs.outside, "secret.txt"));
	const missing = await check(join(dirs.outside, "missing.txt"));
	expect("error" in exists && exists.error.replace("secret", "X")).toBe(
		"error" in missing && missing.error.replace("missing", "X"),
	);
});

it("refuses .. traversal out of the project", async () => {
	expect(await check("../outside/secret.txt")).toEqual(refused("../outside/secret.txt"));
	expect(await check("data/../../outside/secret.txt")).toEqual(refused("data/../../outside/secret.txt"));
});

it("refuses a symlink inside the project that points outside it", async () => {
	await symlink(join(dirs.outside, "secret.txt"), join(dirs.cwd, "link.txt"));
	expect(await check("link.txt")).toEqual(refused("link.txt"));
});

it("refuses ~ paths outside the project", async () => {
	expect(await check("~/notes.txt")).toEqual(refused("~/notes.txt"));
	expect(await check("~/nothing.txt")).toEqual(refused("~/nothing.txt"));
});

it("accepts project files, stores them relative to the working directory and keeps labels path-free", async () => {
	const inside = await check(
		join(dirs.cwd, "data", "samples.tsv"),
		[],
		`${dirs.cwd}/data/samples.tsv line 3`,
	);
	expect(inside).toEqual({ ok: { kind: "file", label: "samples.tsv", path: join("data", "samples.tsv") } });
	await symlink(join(dirs.cwd, "data", "samples.tsv"), join(dirs.cwd, "alias.tsv"));
	expect(await check("alias.tsv")).toMatchObject({ ok: { path: join("data", "samples.tsv") } });
	expect(await check("data/samples.tsv", [], "样本信息表 第 7 行")).toMatchObject({
		ok: { label: "样本信息表 第 7 行" },
	});
});

it("accepts files under an authorized root", async () => {
	expect(await check("../outside/secret.txt", [dirs.outside])).toEqual({
		ok: { kind: "file", label: "secret.txt", path: join("..", "outside", "secret.txt") },
	});
});
