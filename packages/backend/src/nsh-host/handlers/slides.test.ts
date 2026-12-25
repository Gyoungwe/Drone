import { existsSync, lstatSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import type { DroneEvent, NshHostContext } from "../types";
import { createSlidesHandlers } from "./slides";
import {
	createSlideThumbnailCache,
	inlineSafeSvgImages,
	MAX_INLINE_IMAGE_BYTES,
} from "./slides-deck-scanner";
import { decksFilePath } from "./slides-store";
import { createSlidesWatcher } from "./slides-watcher";

const VALID_PNG = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_PPTX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("pptx-data")]);

async function makeFixture(onTestFinished: (fn: () => Promise<void> | void) => void, trusted = true) {
	const root = await realpath(await mkdtemp(resolve(tmpdir(), "drone-slides-s2-")));
	const agentDir = resolve(root, "agent");
	const projectCwd = resolve(root, "bio-project");
	const standaloneRoot = resolve(root, "standalone-slides");
	await mkdir(agentDir, { recursive: true });
	await mkdir(projectCwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const events: DroneEvent[] = [];
	const closeHooks: Array<() => void> = [];
	const openCalls: Array<{ file: string; args: readonly string[] }> = [];
	const createSession = vi.fn(async ({ cwd }: { cwd: string }) => ({
		sessionId: `sess-${cwd.split(/[\\/]/u).at(-1)}`,
		cwd,
	}));
	const ctx: NshHostContext = {
		onClose: (cb) => closeHooks.push(cb),
		backend: {
			sessions: {
				createSession,
				setSessionName: vi.fn(async () => undefined),
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
			projectTrust: {
				read: () => ({ trusted, fingerprint: "fp" }),
			} as unknown as NonNullable<NshHostContext["backend"]["projectTrust"]>,
		},
		agentDir,
		defaultCwd: projectCwd,
		workspaceRoots: new Set([projectCwd]),
		emitEvent: (ev) => events.push(ev),
	};
	const handlers = createSlidesHandlers(ctx, {
		store: { standaloneRoot },
		watcher: { debounceMs: 20 },
		platform: "darwin",
		openExec: async (file, args) => {
			openCalls.push({ file, args });
		},
	});
	const call = (method: string, arg?: unknown) => {
		const fn = handlers[method];
		if (!fn) throw new Error(`Missing handler: ${method}`);
		return fn(arg);
	};
	return {
		root,
		agentDir,
		projectCwd,
		standaloneRoot,
		ctx,
		call,
		events,
		closeHooks,
		openCalls,
		createSession,
	};
}

it("G6-BINDING & G5-NO-FLASK: supports dual-mode project-bound and standalone decks with 0o600 decks.json", async ({
	onTestFinished,
}) => {
	const { agentDir, projectCwd, standaloneRoot, call } = await makeFixture(onTestFinished);
	const projRes = (await call("slides.createDeck", {
		title: "Group Meeting",
		bindingMode: "project-bound",
		projectId: "proj-1",
		projectCwd,
		generationMode: "guided",
		templateId: "lab-theme",
	})) as {
		deck: { id: string; deckDir: string; workspaceCwd: string; projectName?: string };
		initialPrompt: string;
	};
	expect(projRes.deck.deckDir).toBe(resolve(projectCwd, "presentations", "group-meeting"));
	expect(projRes.deck.projectName).toBe("bio-project");
	expect(projRes.initialPrompt).toContain("explicit template root:");
	expect(projRes.initialPrompt).not.toContain("svg_to_pptx.py");

	const soloRes = (await call("slides.createDeck", {
		title: "Grant Defense",
		bindingMode: "standalone",
	})) as { deck: { id: string; deckDir: string; workspaceCwd: string } };
	expect(soloRes.deck.deckDir).toBe(resolve(standaloneRoot, "grant-defense"));
	expect(soloRes.deck.deckDir.startsWith(projectCwd)).toBe(false);

	const storeFile = decksFilePath(agentDir);
	expect(existsSync(storeFile)).toBe(true);
	if (process.platform !== "win32") expect(lstatSync(storeFile).mode & 0o777).toBe(0o600);
	const projOnly = (await call("slides.listDecks", { projectCwd })) as Array<{ id: string }>;
	expect(projOnly.map((d) => d.id)).toEqual([projRes.deck.id]);

	const updated = (await call("slides.updateDeck", {
		deckId: soloRes.deck.id,
		title: "Grant Defense Final",
		archived: true,
	})) as { title: string; archived: boolean };
	expect(updated).toMatchObject({ title: "Grant Defense Final", archived: true });
	expect((await call("slides.listDecks", {})) as unknown[]).toHaveLength(1);
	expect((await call("slides.listDecks", { includeArchived: true })) as unknown[]).toHaveLength(2);
});

it("G6-BINDING: rejects project-bound creation when project is untrusted", async ({ onTestFinished }) => {
	const { projectCwd, call } = await makeFixture(onTestFinished, false);
	await expect(
		call("slides.createDeck", { title: "Untrusted Deck", bindingMode: "project-bound", projectCwd }),
	).rejects.toMatchObject({ code: "PROJECT_UNTRUSTED" });
});

it("scans slides in natural numeric order, saves notes atomically, opens pptx, and builds zero-coupling prompts", async ({
	onTestFinished,
}) => {
	const { projectCwd, call, openCalls } = await makeFixture(onTestFinished);
	const { deck } = (await call("slides.createDeck", {
		title: "Single Cell Talk",
		bindingMode: "project-bound",
		projectCwd,
		templateId: "nature-tpl",
	})) as { deck: { id: string; deckDir: string } };

	await mkdir(join(deck.deckDir, "svg_output"), { recursive: true });
	await mkdir(join(deck.deckDir, "notes"), { recursive: true });
	await mkdir(join(deck.deckDir, "review"), { recursive: true });
	await writeFile(join(deck.deckDir, "svg_output", "slide_10_end.svg"), "<svg><title>Summary</title></svg>");
	await writeFile(join(deck.deckDir, "svg_output", "slide_2_methods.svg"), "<svg><text>Methods</text></svg>");
	await writeFile(join(deck.deckDir, "svg_output", "slide_1_cover.svg"), "<svg><title>Cover</title></svg>");
	await writeFile(
		join(deck.deckDir, "notes", "total.md"),
		"## Slide 2\nKey methods note.\n## Slide 3\nOther",
	);
	await writeFile(join(deck.deckDir, "review", "slide_1_cover.png"), VALID_PNG);
	await writeFile(join(deck.deckDir, "design_spec.md"), "# Spec\n");
	await writeFile(join(deck.deckDir, "talk.pptx"), VALID_PPTX);

	const snap = (await call("slides.getDeckSnapshot", { deckId: deck.id })) as {
		slides: Array<{ index: number; id: string; title: string; stage: string }>;
		pptxFiles: Array<{ name: string }>;
		hasDesignSpec: boolean;
	};
	expect(snap.slides.map((s) => `${s.index}:${s.id}:${s.title}`)).toEqual([
		"1:slide_1_cover:Cover",
		"2:slide_2_methods:Methods",
		"3:slide_10_end:Summary",
	]);
	expect(snap.hasDesignSpec).toBe(true);
	expect(snap.pptxFiles[0]?.name).toBe("talk.pptx");

	const p2 = (await call("slides.readSlidePreview", { deckId: deck.id, index: 2 })) as {
		noteContent: string;
		noteSource: string;
	};
	expect(p2).toMatchObject({ noteContent: "Key methods note.", noteSource: "total" });

	const saved = (await call("slides.saveSlideNote", {
		deckId: deck.id,
		index: 2,
		content: "Updated note for slide 2",
	})) as { saved: true; relativePath: string };
	expect(saved).toEqual({ saved: true, relativePath: "notes/slide_2_methods.md" });
	expect(await readFile(join(deck.deckDir, "notes", "slide_2_methods.md"), "utf8")).toBe(
		"Updated note for slide 2",
	);

	const thumb1 = (await call("slides.readSlideThumbnail", { deckId: deck.id, index: 1 })) as {
		dataUrl: string | null;
	};
	const thumb2 = (await call("slides.readSlideThumbnail", { deckId: deck.id, index: 2 })) as {
		dataUrl: string | null;
	};
	expect(thumb1.dataUrl?.startsWith("data:image/png;base64,")).toBe(true);
	expect(thumb2.dataUrl).toBeNull();

	await call("slides.openPptx", { deckId: deck.id, revealOnly: true });
	expect(openCalls).toEqual([{ file: "/usr/bin/open", args: ["-R", resolve(deck.deckDir, "talk.pptx")] }]);

	const { prompt } = (await call("slides.buildActionPrompt", {
		deckId: deck.id,
		action: "apply_template",
		slideIndex: 2,
	})) as { prompt: string };
	expect(prompt).toContain("explicit template root:");
	expect(prompt).toContain("nature-tpl.pptx");
	expect(prompt).not.toMatch(/svg_to_pptx\.py|--/u);
});

it("G4-SEC-PATH: inlines valid local PNGs and blocks file://, traversal, ~/.pi/agent, symlinks, and oversized images", async ({
	onTestFinished,
}) => {
	const { root, agentDir, projectCwd, ctx, call } = await makeFixture(onTestFinished);
	const { deck } = (await call("slides.createDeck", {
		title: "Security Deck",
		bindingMode: "standalone",
	})) as { deck: { id: string; deckDir: string; workspaceCwd: string; bindingMode: "standalone" } };

	await mkdir(join(deck.deckDir, "svg_final"), { recursive: true });
	await mkdir(join(deck.deckDir, "images"), { recursive: true });
	await writeFile(join(deck.deckDir, "images", "fig1.png"), VALID_PNG);
	await writeFile(join(agentDir, "auth.json"), '{"secret":"nope"}');
	await writeFile(join(root, "outside.png"), VALID_PNG);

	const goodSvg = '<svg><image href="../images/fig1.png" width="100" height="100"/></svg>';
	await writeFile(join(deck.deckDir, "svg_final", "slide_1.svg"), goodSvg);
	const preview = (await call("slides.readSlidePreview", { deckId: deck.id, index: 1 })) as {
		svgContent: string;
	};
	expect(preview.svgContent).toContain("data:image/png;base64,");

	const svgPath = join(deck.deckDir, "svg_final", "slide_1.svg");
	await expect(
		inlineSafeSvgImages(ctx, deck as never, svgPath, '<svg><image href="file:///etc/hosts"/></svg>'),
	).rejects.toMatchObject({ code: "INVALID_PATH" });
	await expect(
		inlineSafeSvgImages(ctx, deck as never, svgPath, '<svg><image href="../../../agent/auth.json"/></svg>'),
	).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });

	const bigPng = Buffer.concat([VALID_PNG, Buffer.alloc(MAX_INLINE_IMAGE_BYTES + 16)]);
	await writeFile(join(deck.deckDir, "images", "huge.png"), bigPng);
	await expect(
		inlineSafeSvgImages(ctx, deck as never, svgPath, '<svg><image href="../images/huge.png"/></svg>'),
	).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });

	await expect(
		call("slides.openPptx", { deckId: deck.id, relativePath: "../../agent/auth.json" }),
	).rejects.toMatchObject({ code: "INVALID_FILE" });
	await expect(
		call("slides.openPptx", { deckId: deck.id, relativePath: "../escape.pptx" }),
	).rejects.toMatchObject({ code: "INVALID_PATH" });

	if (process.platform !== "win32") {
		await symlink(join(root, "outside.png"), join(deck.deckDir, "images", "sym.png"));
		await expect(
			inlineSafeSvgImages(ctx, deck as never, svgPath, '<svg><image href="../images/sym.png"/></svg>'),
		).rejects.toMatchObject({ code: "INVALID_PATH" });
	}
	expect(projectCwd).toBeTruthy();
});

it("manages single-active-deck watcher lifecycle, unwatchDeck cleanup, and bounded thumbnail LRU cache", async ({
	onTestFinished,
}) => {
	const { ctx, call, events, closeHooks } = await makeFixture(onTestFinished);
	const { deck: d1 } = (await call("slides.createDeck", {
		title: "Deck One",
		bindingMode: "standalone",
	})) as { deck: { id: string; deckDir: string } };
	const { deck: d2 } = (await call("slides.createDeck", {
		title: "Deck Two",
		bindingMode: "standalone",
	})) as { deck: { id: string; deckDir: string } };

	const closeSpy = vi.fn();
	const listeners: Array<() => void> = [];
	const mockWatch = vi.fn((_dir: unknown, cb: (ev: string, fn: string) => void) => {
		listeners.push(() => cb("change", "slide_1.svg"));
		return { on: vi.fn(), close: closeSpy, unref: vi.fn() };
	});
	const watcher = createSlidesWatcher({
		emitEvent: (ev) => events.push(ev),
		debounceMs: 15,
		watchFn: mockWatch as never,
	});
	watcher.watchDeck(d1.id, d1.deckDir);
	expect(watcher.activeDeckId()).toBe(d1.id);
	listeners[0]?.();
	await new Promise((r) => setTimeout(r, 40));
	expect(events.some((e) => e.type === "slide_deck_updated" && e.deckId === d1.id)).toBe(true);

	watcher.watchDeck(d2.id, d2.deckDir);
	expect(watcher.activeDeckId()).toBe(d2.id);
	expect(closeSpy).toHaveBeenCalled();
	watcher.unwatch(d2.id);
	expect(watcher.activeDeckId()).toBeNull();

	const lru = createSlideThumbnailCache(1, 1024 * 1024);
	await mkdir(join(d1.deckDir, "svg_final"), { recursive: true });
	await mkdir(join(d1.deckDir, "review"), { recursive: true });
	await writeFile(join(d1.deckDir, "svg_final", "slide_1.svg"), "<svg/>");
	await writeFile(join(d1.deckDir, "svg_final", "slide_2.svg"), "<svg/>");
	await writeFile(join(d1.deckDir, "review", "slide_1.png"), VALID_PNG);
	await writeFile(join(d1.deckDir, "review", "slide_2.png"), VALID_PNG);
	await lru.readThumbnail(ctx, d1 as never, 1, 1);
	await lru.readThumbnail(ctx, d1 as never, 2, 1);
	expect(lru.size().entries).toBe(1);
	for (const cb of closeHooks) cb();
});
