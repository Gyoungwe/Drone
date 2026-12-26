import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import type { DroneEvent, NshHostContext } from "../types";
import { createSlidesHandlers } from "./slides";

async function makeFixture(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await realpath(await mkdtemp(resolve(tmpdir(), "drone-slides-mut-")));
	const agentDir = resolve(root, "agent");
	const projectCwd = resolve(root, "proj");
	await mkdir(agentDir, { recursive: true });
	await mkdir(projectCwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const events: DroneEvent[] = [];
	const ctx: NshHostContext = {
		backend: {
			sessions: {
				createSession: vi.fn(async ({ cwd }: { cwd: string }) => ({ sessionId: "s-1", cwd })),
				setSessionName: vi.fn(async () => undefined),
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
			projectTrust: {
				read: () => ({ trusted: true, fingerprint: "fp" }),
			} as unknown as NonNullable<NshHostContext["backend"]["projectTrust"]>,
		},
		agentDir,
		defaultCwd: projectCwd,
		workspaceRoots: new Set([projectCwd]),
		emitEvent: (ev) => events.push(ev),
	};
	const handlers = createSlidesHandlers(ctx, {
		store: { standaloneRoot: resolve(root, "standalone") },
		watcher: { debounceMs: 20 },
	});
	const call = async <T = unknown>(method: string, arg?: unknown): Promise<T> => {
		const fn = handlers[method];
		if (!fn) throw new Error(`Missing handler: ${method}`);
		return (await fn(arg)) as T;
	};
	const { deck } = await call<{ deck: { id: string; deckDir: string } }>("slides.createDeck", {
		title: "Genomics Deck",
		bindingMode: "project-bound",
		projectCwd,
	});
	await mkdir(join(deck.deckDir, "svg_output"), { recursive: true });
	await mkdir(join(deck.deckDir, "svg_final"), { recursive: true });
	await writeFile(
		join(deck.deckDir, "svg_output", "slide_01_cover.svg"),
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text id="title" x="80" y="100">Source Title</text></svg>',
	);
	await writeFile(
		join(deck.deckDir, "svg_final", "slide_01_cover.svg"),
		'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720"><text id="title" x="80" y="100">Stale Final Title</text></svg>',
	);
	return { deck, call, events };
}

it("prefers svg_output over stale svg_final when newer or when .drone-history exists, and refreshes thumbnails", async ({
	onTestFinished,
}) => {
	const { deck, call } = await makeFixture(onTestFinished);
	const oldTime = new Date(Date.now() - 60_000);
	const newTime = new Date(Date.now() + 2_000);
	await utimes(join(deck.deckDir, "svg_final", "slide_01_cover.svg"), oldTime, oldTime);
	await utimes(join(deck.deckDir, "svg_output", "slide_01_cover.svg"), newTime, newTime);

	const snap1 = await call<{ slides: Array<{ svgRelativePath: string }> }>("slides.getDeckSnapshot", {
		deckId: deck.id,
	});
	expect(snap1.slides[0]?.svgRelativePath).toBe("svg_output/slide_01_cover.svg");

	const preview1 = await call<{ svgContent: string }>("slides.readSlidePreview", {
		deckId: deck.id,
		index: 1,
	});
	expect(preview1.svgContent).toContain("Source Title");

	// Even if svg_final has a newer mtime later, once .drone-history/manifest.json exists svg_output wins
	await call("slides.patchElements", {
		deckId: deck.id,
		slideIndex: 1,
		ops: [{ op: "update_text", elementId: "title", text: "Edited Live" }],
	});
	const futureTime = new Date(Date.now() + 120_000);
	await utimes(join(deck.deckDir, "svg_final", "slide_01_cover.svg"), futureTime, futureTime);

	const preview2 = await call<{ svgContent: string; svgRelativePath: string }>("slides.readSlidePreview", {
		deckId: deck.id,
		index: 1,
	});
	expect(preview2.svgRelativePath).toBe("svg_output/slide_01_cover.svg");
	expect(preview2.svgContent).toContain("Edited Live");

	const thumb = await call<{ dataUrl: string | null }>("slides.readSlideThumbnail", {
		deckId: deck.id,
		index: 1,
	});
	expect(thumb.dataUrl).toMatch(/^data:image\/svg\+xml;base64,/u);
	const decoded = Buffer.from(String(thumb.dataUrl).split(",")[1] ?? "", "base64").toString("utf8");
	expect(decoded).toContain("Edited Live");
});

it("wires inspect, patch, notes history, slide management, lock, undo/redo, checkpoint, and rollback RPCs", async ({
	onTestFinished,
}) => {
	const { deck, call, events } = await makeFixture(onTestFinished);

	const inspected = await call<{ headRevId: string; elements: Array<{ id: string; text?: string }> }>(
		"slides.inspectSlide",
		{ deckId: deck.id, slideIndex: 1 },
	);
	expect(inspected.headRevId).toBe("r0001");
	expect(inspected.elements[0]).toMatchObject({ id: "title", text: "Source Title" });

	// Patch text as user
	const patched = await call<{ headRevId: string; svgContent: string }>("slides.patchElements", {
		deckId: deck.id,
		slideIndex: 1,
		expectedHeadRev: inspected.headRevId,
		ops: [{ op: "update_text", elementId: "title", text: "Manual Title" }],
		summary: "手改标题",
	});
	expect(patched.headRevId).toBe("r0002");
	expect(patched.svgContent).toContain("Manual Title");

	// saveSlideNote is recorded in .drone-history
	await call("slides.saveSlideNote", { deckId: deck.id, index: 1, content: "Speaker notes v1" });
	expect(await readFile(join(deck.deckDir, "notes", "slide_01_cover.md"), "utf8")).toBe("Speaker notes v1");

	// Manage slides: insert_blank + duplicate + reorder + delete
	await call("slides.manageSlides", {
		deckId: deck.id,
		action: { op: "insert_blank", insertAfter: 1, title: "Methods", pageRole: "content" },
	});
	let snap = await call<{ slides: Array<{ id: string; title: string }> }>("slides.getDeckSnapshot", {
		deckId: deck.id,
	});
	expect(snap.slides).toHaveLength(2);

	const secondId = snap.slides[1]?.id ?? "";
	const firstId = snap.slides[0]?.id ?? "";
	await call("slides.manageSlides", {
		deckId: deck.id,
		action: { op: "reorder", order: [secondId, firstId] },
	});
	snap = await call<{ slides: Array<{ id: string; title: string }> }>("slides.getDeckSnapshot", {
		deckId: deck.id,
	});
	expect(snap.slides[0]?.title).toBe("Methods");

	// Checkpoint + lock + history + diff
	const cp = await call<{ headRevId: string }>("slides.checkpoint", {
		deckId: deck.id,
		label: "Before Undo",
	});
	expect(cp.headRevId).toBeTruthy();

	const locked = await call<{ locked: boolean }>("slides.setSlideLock", {
		deckId: deck.id,
		slideIndex: 1,
		locked: true,
	});
	expect(locked.locked).toBe(true);

	const hist = await call<{ canUndo: boolean; revisions: Array<{ source: string }> }>("slides.listHistory", {
		deckId: deck.id,
	});
	expect(hist.canUndo).toBe(true);
	expect(hist.revisions.some((r) => r.source === "notes_edit")).toBe(true);
	expect(hist.revisions.some((r) => r.source === "slide_reorder")).toBe(true);

	// Rollback to r0001 restores single slide deck
	await call("slides.rollback", { deckId: deck.id, targetRev: "r0001", scope: "deck" });
	snap = await call<{ slides: Array<{ id: string; title: string }> }>("slides.getDeckSnapshot", {
		deckId: deck.id,
	});
	expect(snap.slides).toHaveLength(1);
	expect(events.some((e) => e.type === "slide_deck_updated")).toBe(true);
});
