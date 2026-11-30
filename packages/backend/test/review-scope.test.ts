import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { childToolAllowlist } from "../src/bots/dispatch";
import { reviewFilesFor, sha256File } from "../src/handoffs/review-scope";
import { subagentParams } from "../src/tools/subagent/tool";
import { gateHost } from "./fixtures/review-gate";

// T664 acceptance 6 (hashes come from the host) and 20 (the review bot reads memory but never writes it).

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup() {
	const host = await gateHost();
	cleanups.push(host.cleanup);
	const outside = await realpath(await mkdtemp(join(tmpdir(), "drone-review-outside-")));
	cleanups.push(() => rm(outside, { recursive: true, force: true }));
	await writeFile(join(host.cwd, "de.tsv"), "gene\tlfc\nG1\t2\n");
	await writeFile(join(outside, "secret.tsv"), "x\n");
	return { ...host, outside, review: host.find("review") };
}

it("lets the model give paths only; the host computes each file's hash from its content", async () => {
	const { cwd, review } = await setup();
	const param = subagentParams.properties.review_files;
	expect(param.items).toMatchObject({ type: "string" });
	const [file] = (await reviewFilesFor(review, ["de.tsv", "./de.tsv"], { cwd, roots: [] })) ?? [];
	const bytes = await readFile(join(cwd, "de.tsv"));
	expect(file).toEqual({
		path: join(cwd, "de.tsv"),
		sha256: createHash("sha256").update(bytes).digest("hex"),
		bytes: bytes.length,
	});
});

it("refuses paths outside the working directory and missing files with the same wording", async () => {
	const { cwd, outside, review } = await setup();
	await symlink(join(outside, "secret.tsv"), join(cwd, "link.tsv"));
	const message = (raw: string) =>
		reviewFilesFor(review, [raw], { cwd, roots: [] }).then(
			() => "",
			(error: Error) => error.message.replace(raw, "<path>"),
		);
	const missing = await message("nope.tsv");
	expect(missing).toBe(
		"handoff-review-files: file not available inside this work's working directory or authorized roots: <path>",
	);
	for (const raw of [join(outside, "secret.tsv"), "../secret.tsv", "link.tsv", join(outside, "nope.tsv")])
		expect(await message(raw)).toBe(missing);
	// An authorized root widens the scope the same way it does for handoff evidence.
	const [inRoot] =
		(await reviewFilesFor(review, [join(outside, "secret.tsv")], { cwd, roots: [outside] })) ?? [];
	expect(inRoot?.path).toBe(join(outside, "secret.tsv"));
});

it("accepts review_files only for the review bot", async () => {
	const { cwd, find } = await setup();
	for (const name of ["analysis", "scout"])
		await expect(reviewFilesFor(find(name), ["de.tsv"], { cwd, roots: [] })).rejects.toThrow(
			/review_files is only for the review bot/,
		);
	expect(await reviewFilesFor(find("scout"), undefined, { cwd, roots: [] })).toBeUndefined();
});

it("writes the host-computed files and hashes into the review's handoff record", async () => {
	const { cwd, review, work } = await setup();
	await mkdir(join(cwd, "sub"));
	const files = await reviewFilesFor(review, ["de.tsv"], { cwd, roots: [] });
	const run = await work(review, files ? { reviewFiles: files } : {});
	expect((await run.record())?.reviewFiles).toEqual(files);
});

it("gives the review bot the two memory read tools but not memory_save or memory_note", async () => {
	const { find } = await setup();
	const review = find("review");
	const reviewTools = childToolAllowlist(review.tools, review.bot);
	expect(reviewTools).toEqual(expect.arrayContaining(["memory_search", "memory_get"]));
	expect(reviewTools).not.toContain("memory_save");
	expect(reviewTools).not.toContain("memory_note");
	const analysis = find("analysis");
	expect(childToolAllowlist(analysis.tools, analysis.bot)).toEqual(
		expect.arrayContaining(["memory_save", "memory_note", "memory_search", "memory_get"]),
	);
	for (const tool of ["write", "edit", "bash", "compute_route", "ssh", "memory_note"])
		expect(reviewTools).not.toContain(tool);
	// Other numbered bots keep all four memory tools, including one the user named "review" (by id, not name).
	for (const bot of [analysis.bot, review.bot && { ...review.bot, id: "my-review" }])
		expect(childToolAllowlist(review.tools, bot)).toEqual(
			expect.arrayContaining(["memory_save", "memory_note"]),
		);
});

it("hashes files over 2 GiB by streaming and never blocks on a FIFO (review)", async () => {
	const { cwd } = await setup();
	const big = join(cwd, "big.bin");
	await writeFile(big, "");
	await truncate(big, 2 * 1024 ** 3 + 1);
	expect((await sha256File(big)).bytes).toBe(2 * 1024 ** 3 + 1);
	const fifo = join(cwd, "pipe");
	execFileSync("mkfifo", [fifo]);
	await expect(sha256File(fifo)).rejects.toThrow(/not a regular file/);
}, 60_000);
