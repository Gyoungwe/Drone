import { existsSync, lstatSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import {
	assertOptimisticLock,
	assertUserEditGuards,
	commitWorkspaceRevision,
	createSlideCheckpoint,
	diffSlideRevisions,
	ensureHistoryInitialized,
	redoSlideRevision,
	rollbackSlideRevision,
	setSlideUserLock,
	undoSlideRevision,
} from "./slides-history";
import { assertHistorySubpath, readManifestFile } from "./slides-history-store";
import { diffSlideSvgElements } from "./slides-svg-patch";
import { classifyRootChange, shouldIgnoreSlideWatchFilename } from "./slides-watcher";

async function makeDeckDir(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await realpath(await mkdtemp(resolve(tmpdir(), "drone-slides-hist-")));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, "svg_output"), { recursive: true });
	await writeFile(
		join(root, "svg_output", "slide_01_intro.svg"),
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text id="el_t01" x="80" y="100">Intro v1</text></svg>',
	);
	await writeFile(
		join(root, "svg_output", "slide_02_data.svg"),
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text id="el_t01" x="80" y="100">Data v1</text></svg>',
	);
	return root;
}

async function countObjects(deckDir: string): Promise<number> {
	const objDir = join(deckDir, ".drone-history", "objects");
	if (!existsSync(objDir)) return 0;
	let count = 0;
	for (const bucket of await readdir(objDir)) {
		count += (await readdir(join(objDir, bucket))).length;
	}
	return count;
}

it("deduplicates content objects, enforces GC limits while preserving r0001 and checkpoints, and sweeps orphans", async ({
	onTestFinished,
}) => {
	const deckDir = await makeDeckDir(onTestFinished);
	let manifest = await ensureHistoryInitialized(deckDir);
	expect(manifest.headRevId).toBe("r0001");
	expect(await countObjects(deckDir)).toBe(2);
	if (process.platform !== "win32") {
		expect(lstatSync(join(deckDir, ".drone-history", "manifest.json")).mode & 0o777).toBe(0o600);
	}

	// Same content across slides deduplicates to existing object
	const sameSvg = await readFile(join(deckDir, "svg_output", "slide_01_intro.svg"), "utf8");
	await writeFile(join(deckDir, "svg_output", "slide_02_data.svg"), sameSvg);
	({ manifest } = await commitWorkspaceRevision(deckDir, manifest, {
		actor: "user",
		source: "canvas_edit",
		summary: "Duplicate content",
		touchedSlides: ["slide_02_data"],
	}));
	expect(await countObjects(deckDir)).toBe(2);

	// Create a named checkpoint (must survive GC)
	const cp = await createSlideCheckpoint(deckDir, { label: "Lab Meeting Freeze" });
	const cpRevId = cp.revision.revId;
	manifest = cp.manifest;

	// Create 6 more revisions with maxRevisions=4 to trigger GC + mark-and-sweep
	for (let i = 1; i <= 6; i++) {
		await writeFile(
			join(deckDir, "svg_output", "slide_01_intro.svg"),
			`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text id="el_t01" x="80" y="100">Unique ${i}</text></svg>`,
		);
		({ manifest } = await commitWorkspaceRevision(deckDir, manifest, {
			actor: "user",
			source: "canvas_edit",
			summary: `Edit ${i}`,
			touchedSlides: ["slide_01_intro"],
			gcLimits: { maxRevisions: 4 },
		}));
	}
	const ids = manifest.revisions.map((r) => r.revId);
	expect(ids).toContain("r0001");
	expect(ids).toContain(cpRevId);
	expect(ids).toContain(manifest.headRevId);
	expect(ids.length).toBeLessThanOrEqual(4);
	// Evicted unique revisions must have their orphan objects swept
	expect(await countObjects(deckDir)).toBeLessThan(8);
});

it("captures external ppt-master disk drift as system revision and guards symlinks/watcher filters", async ({
	onTestFinished,
}) => {
	const deckDir = await makeDeckDir(onTestFinished);
	const m1 = await ensureHistoryInitialized(deckDir);
	expect(m1.headRevId).toBe("r0001");

	// External script edits slide_02_data.svg directly
	await writeFile(
		join(deckDir, "svg_output", "slide_02_data.svg"),
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text id="el_t01" x="80" y="100">External AI</text></svg>',
	);
	const m2 = await ensureHistoryInitialized(deckDir);
	expect(m2.headRevId).toBe("r0002");
	expect(m2.revisions.at(-1)).toMatchObject({
		actor: "system",
		source: "ppt_master_external",
		touchedSlides: ["slide_02_data"],
	});

	// Watcher must ignore .drone-history and temp files
	expect(shouldIgnoreSlideWatchFilename(".drone-history")).toBe(true);
	expect(shouldIgnoreSlideWatchFilename(".drone-history/manifest.json")).toBe(true);
	expect(shouldIgnoreSlideWatchFilename("slide_01.svg.tmp.123")).toBe(true);
	expect(shouldIgnoreSlideWatchFilename("export.pptx.part")).toBe(true);
	expect(classifyRootChange(".drone-history")).toBeNull();
	expect(classifyRootChange("slide_01.svg")).toBe("slides");

	// Symlink ancestor and traversal rejected fail-closed
	await expect(assertHistorySubpath(deckDir, "..", "outside")).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	const symDir = join(deckDir, "symlink-deck");
	await symlink(deckDir, symDir);
	await expect(ensureHistoryInitialized(symDir)).rejects.toMatchObject({ code: "INVALID_PATH" });
});

it("enforces optimistic lock, userEditGuards, slide lock, undo/redo, and slide/deck rollback", async ({
	onTestFinished,
}) => {
	const deckDir = await makeDeckDir(onTestFinished);
	let manifest = await ensureHistoryInitialized(deckDir);

	// User edits slide_01_intro el_t01
	await writeFile(
		join(deckDir, "svg_output", "slide_01_intro.svg"),
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text id="el_t01" x="80" y="100">User Title</text></svg>',
	);
	({ manifest } = await commitWorkspaceRevision(deckDir, manifest, {
		actor: "user",
		source: "canvas_edit",
		summary: "User edited title",
		touchedSlides: ["slide_01_intro"],
		touchedElements: ["el_t01"],
	}));
	const userRevId = manifest.headRevId;

	// Stale expectedHeadRev fails with REVISION_CONFLICT
	expect(() => assertOptimisticLock(manifest, "r0001")).toThrow(/Revision conflict/);
	try {
		assertOptimisticLock(manifest, "r0001");
	} catch (err) {
		expect(err).toMatchObject({
			code: "REVISION_CONFLICT",
			details: { expectedHeadRev: "r0001", currentHeadRev: userRevId },
		});
	}

	// Agent editing protected element without acknowledgeUserEditRev fails with USER_EDIT_PROTECTED
	try {
		assertUserEditGuards(manifest, {
			actor: "agent",
			slideStem: "slide_01_intro",
			elementIds: ["el_t01"],
		});
		expect.unreachable("Should reject unacknowledged agent edit");
	} catch (err) {
		expect(err).toMatchObject({
			code: "USER_EDIT_PROTECTED",
			details: { lastUserRevId: userRevId, touchedElements: ["el_t01"] },
		});
	}

	// Agent editing with matching acknowledgeUserEditRev passes
	expect(() =>
		assertUserEditGuards(manifest, {
			actor: "agent",
			slideStem: "slide_01_intro",
			elementIds: ["el_t01"],
			acknowledgeUserEditRev: userRevId,
		}),
	).not.toThrow();

	// Locking slide blocks agent even with acknowledgeUserEditRev
	manifest = await setSlideUserLock(deckDir, "slide_01_intro", true);
	try {
		assertUserEditGuards(manifest, {
			actor: "agent",
			slideStem: "slide_01_intro",
			elementIds: ["el_t01"],
			acknowledgeUserEditRev: userRevId,
		});
		expect.unreachable("Should reject locked slide");
	} catch (err) {
		expect(err).toMatchObject({ code: "SLIDE_LOCKED_BY_USER" });
	}
});

it("supports undo/redo, slide-scoped and deck-scoped rollback, and structured element diff", async ({
	onTestFinished,
}) => {
	const deckDir = await makeDeckDir(onTestFinished);
	let manifest = await ensureHistoryInitialized(deckDir);
	await writeFile(
		join(deckDir, "svg_output", "slide_01_intro.svg"),
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text id="el_t01" x="80" y="100">User Title</text></svg>',
	);
	({ manifest } = await commitWorkspaceRevision(deckDir, manifest, {
		actor: "user",
		source: "canvas_edit",
		summary: "User edited title",
		touchedSlides: ["slide_01_intro"],
		touchedElements: ["el_t01"],
	}));
	const userRevId = manifest.headRevId;

	// Undo restores v1; Redo restores User Title
	const undone = await undoSlideRevision(deckDir);
	expect(undone.manifest.headRevId).toBe("r0001");
	expect(await readFile(join(deckDir, "svg_output", "slide_01_intro.svg"), "utf8")).toContain("Intro v1");

	const redone = await redoSlideRevision(deckDir);
	expect(redone.manifest.headRevId).toBe(userRevId);
	expect(await readFile(join(deckDir, "svg_output", "slide_01_intro.svg"), "utf8")).toContain("User Title");

	// Edit slide_02 as well, then test slide-scoped rollback of slide_01 only
	await writeFile(
		join(deckDir, "svg_output", "slide_02_data.svg"),
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text id="el_t01" x="80" y="100">Data v2</text></svg>',
	);
	({ manifest } = await commitWorkspaceRevision(deckDir, redone.manifest, {
		actor: "user",
		source: "canvas_edit",
		summary: "Edit slide 2",
		touchedSlides: ["slide_02_data"],
	}));
	const rbSlide = await rollbackSlideRevision(deckDir, {
		targetRev: "r0001",
		scope: "slide",
		slideStem: "slide_01_intro",
	});
	expect(rbSlide.revision.source).toBe("rollback");
	expect(rbSlide.revision.baseRevision).toBe("r0001");
	expect(await readFile(join(deckDir, "svg_output", "slide_01_intro.svg"), "utf8")).toContain("Intro v1");
	expect(await readFile(join(deckDir, "svg_output", "slide_02_data.svg"), "utf8")).toContain("Data v2");

	// Deck-scoped rollback restores both slides and appends another revision
	const rbDeck = await rollbackSlideRevision(deckDir, { targetRev: "r0001", scope: "deck" });
	expect(rbDeck.revision.source).toBe("rollback");
	expect(await readFile(join(deckDir, "svg_output", "slide_02_data.svg"), "utf8")).toContain("Data v1");

	// Structured diff between r0001 and userRevId
	const diff = await diffSlideRevisions(deckDir, "r0001", userRevId, undefined, diffSlideSvgElements);
	expect(diff.changedSlides).toHaveLength(1);
	expect(diff.changedSlides[0]?.elementDiffs[0]).toMatchObject({
		id: "el_t01",
		change: "text",
		before: "Intro v1",
		after: "User Title",
	});
	expect((await readManifestFile(deckDir))?.revisions.length).toBeGreaterThanOrEqual(5);
});

it("P2-1 & P3-1: byte-budget GC evicts only enough revisions to fit budget and slide rollback cleans absent notes", async ({
	onTestFinished,
}) => {
	const deckDir = await makeDeckDir(onTestFinished);
	let manifest = await ensureHistoryInitialized(deckDir);

	// Create 4 revisions with distinct incompressible-ish payloads
	for (let i = 1; i <= 4; i++) {
		const noise = Array.from({ length: 400 }, (_, k) =>
			String.fromCharCode(65 + ((i * 31 + k * 17) % 26)),
		).join("");
		await writeFile(
			join(deckDir, "svg_output", "slide_01_intro.svg"),
			`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text id="el_t01">${noise}</text></svg>`,
		);
		({ manifest } = await commitWorkspaceRevision(deckDir, manifest, {
			actor: "user",
			source: "canvas_edit",
			summary: `Payload ${i}`,
			touchedSlides: ["slide_01_intro"],
		}));
	}
	// Trigger byte-budget GC that requires evicting only 1-2 revisions (not wiping all unprotected revisions)
	const { runHistoryGc } = await import("./slides-history-store");
	const afterGc = await runHistoryGc(deckDir, manifest, { maxRevisions: 50, maxHistoryBytes: 3500 });
	expect(afterGc.revisions.length).toBeGreaterThan(2);
	expect(afterGc.revisions.length).toBeLessThan(manifest.revisions.length);

	// P3-1: Add a note in latest revision, then slide-rollback to r0001 (which had no note) -> note removed
	await mkdir(join(deckDir, "notes"), { recursive: true });
	const notePath = join(deckDir, "notes", "slide_01_intro.md");
	await writeFile(notePath, "Temporary speaker note", "utf8");
	await commitWorkspaceRevision(deckDir, afterGc, {
		actor: "user",
		source: "notes_edit",
		summary: "Add note",
		touchedSlides: ["slide_01_intro"],
		touchedElements: ["__notes__"],
	});
	expect(existsSync(notePath)).toBe(true);
	await rollbackSlideRevision(deckDir, { targetRev: "r0001", scope: "slide", slideStem: "slide_01_intro" });
	expect(existsSync(notePath)).toBe(false);
});
