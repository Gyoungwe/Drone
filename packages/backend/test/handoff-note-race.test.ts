import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

// T678 review: the research-notes folder swapped for a link to somewhere else between the host's link
// check and its open. `open` is wrapped so the swap lands exactly there; the write must not end up
// outside the project as an adopted note, whether the link is left in place or swapped back right after.

const hook: { beforeOpen?: () => Promise<void>; afterOpen?: () => Promise<void> } = {};
vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...real,
		open: async (path: string, flags: number, mode: number) => {
			await hook.beforeOpen?.();
			const handle = await real.open(path, flags, mode);
			await hook.afterOpen?.();
			return handle;
		},
	};
});

const { writeResearchNote } = await import("../src/handoffs/note-writer");

const roots: string[] = [];
afterEach(async () => {
	hook.beforeOpen = undefined;
	hook.afterOpen = undefined;
	await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function project() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-note-race-")));
	roots.push(root);
	const cwd = join(root, "project");
	const outside = join(root, "outside");
	const notes = join(cwd, "research-notes");
	await mkdir(notes, { recursive: true });
	await mkdir(outside);
	const swapIn = async () => {
		hook.beforeOpen = undefined;
		await rename(notes, `${notes}.real`);
		await symlink(outside, notes);
	};
	const swapBack = async () => {
		hook.afterOpen = undefined;
		await rm(notes);
		await rename(`${notes}.real`, notes);
	};
	return { cwd, outside, notes, swapIn, swapBack };
}

it("a link swapped in just before the open: refused and nothing is left outside", async () => {
	const p = await project();
	hook.beforeOpen = p.swapIn;
	await expect(writeResearchNote(p.cwd, "x", "note body")).rejects.toThrow(/^research-notes-unsafe: /u);
	expect(await readdir(p.outside)).toEqual([]);
});

it("a link swapped in before the open and back right after: refused, and the stray file is emptied", async () => {
	const p = await project();
	hook.beforeOpen = p.swapIn;
	hook.afterOpen = p.swapBack;
	await expect(writeResearchNote(p.cwd, "x", "note body")).rejects.toThrow(/^research-notes-unsafe: /u);
	expect(await readdir(p.notes)).toEqual([]);
	expect(await readFile(join(p.outside, "x.md"), "utf8")).toBe("");
});
