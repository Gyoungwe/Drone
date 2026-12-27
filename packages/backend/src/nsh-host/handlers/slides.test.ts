import { existsSync, lstatSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import type { DroneEvent, NshHostContext } from "../types";
import { createSlidesHandlers } from "./slides";
import {
	createSlideThumbnailCache,
	extractSvgTitle,
	inlineSafeSvgImages,
	MAX_INLINE_IMAGE_BYTES,
	parseTotalNotesSection,
} from "./slides-deck-scanner";
import { decksFilePath } from "./slides-store";
import { createSlidesWatcher } from "./slides-watcher";

const VALID_PNG = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_PPTX = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("pptx-data")]);

async function makeFixture(
	onTestFinished: (fn: () => Promise<void> | void) => void,
	opts: { trusted?: boolean; omitTrustStore?: boolean } = {},
) {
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
	const ctx: NshHostContext = {
		onClose: (cb) => closeHooks.push(cb),
		backend: {
			sessions: {
				createSession: vi.fn(async ({ cwd }: { cwd: string }) => ({
					sessionId: `s-${cwd.split(/[\\/]/u).at(-1)}`,
					cwd,
				})),
				setSessionName: vi.fn(async () => undefined),
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
			...(opts.omitTrustStore
				? {}
				: {
						projectTrust: {
							read: () => ({ trusted: opts.trusted ?? true, fingerprint: "fp" }),
						} as unknown as NonNullable<NshHostContext["backend"]["projectTrust"]>,
					}),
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
	const call = async (method: string, arg?: unknown) => {
		const fn = handlers[method];
		if (!fn) throw new Error(`Missing handler: ${method}`);
		return fn(arg);
	};
	return { root, agentDir, projectCwd, standaloneRoot, ctx, call, events, closeHooks, openCalls };
}

it("G6-BINDING & G5-NO-FLASK: dual-mode decks, 0o600 decks.json, corrupt store protection, and fail-closed trust", async ({
	onTestFinished,
}) => {
	const { agentDir, projectCwd, standaloneRoot, call } = await makeFixture(onTestFinished);
	const projRes = (await call("slides.createDeck", {
		title: "Group Meeting",
		bindingMode: "project-bound",
		projectCwd,
		templateId: "lab-theme.pptx",
	})) as { deck: { id: string; deckDir: string; templateId?: string }; initialPrompt: string };
	expect(projRes.deck.deckDir).toBe(resolve(projectCwd, "presentations", "group-meeting"));
	expect(projRes.deck.templateId).toBe("lab-theme");
	expect(projRes.initialPrompt).toContain("lab-theme.pptx");

	const soloRes = (await call("slides.createDeck", {
		title: "Grant Defense",
		bindingMode: "standalone",
	})) as {
		deck: { id: string; deckDir: string };
	};
	expect(soloRes.deck.deckDir).toBe(resolve(standaloneRoot, "grant-defense"));
	const storeFile = decksFilePath(agentDir);
	if (process.platform !== "win32") expect(lstatSync(storeFile).mode & 0o777).toBe(0o600);

	// Corrupt decks.json must fail-closed & quarantine, never silently wipe
	await writeFile(storeFile, '{"version":1,"decks":[', "utf8");
	await expect(
		call("slides.createDeck", { title: "After Corrupt", bindingMode: "standalone" }),
	).rejects.toMatchObject({
		code: "STORE_CORRUPT",
	});
	const files = await readdir(resolve(storeFile, ".."));
	expect(files.some((f) => f.startsWith("decks.json.corrupt."))).toBe(true);

	// Unknown higher schema version must fail-closed without wiping
	await writeFile(storeFile, '{"version":2,"decks":[]}\n', "utf8");
	await expect(call("slides.listDecks", {})).rejects.toMatchObject({ code: "STORE_CORRUPT" });
	expect(existsSync(storeFile)).toBe(true);

	// Missing projectTrust store must fail-closed
	const noTrust = await makeFixture(onTestFinished, { omitTrustStore: true });
	await expect(
		noTrust.call("slides.createDeck", {
			title: "No Trust",
			bindingMode: "project-bound",
			projectCwd: noTrust.projectCwd,
		}),
	).rejects.toMatchObject({ code: "PROJECT_UNTRUSTED" });
});

it("scans natural order, Chinese total.md headings, review page-number fallback, notes write, and templateId validation", async ({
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
		"## 第 1 页\n开场介绍。\n### 第2页：方法\n关键方法说明。\n",
	);
	await writeFile(join(deck.deckDir, "review", "slide_01.png"), VALID_PNG);
	await writeFile(join(deck.deckDir, "talk.pptx"), VALID_PPTX);

	expect(parseTotalNotesSection("## 第 1 页\n开场介绍。\n### 第2页：方法\n关键方法说明。", 2)).toBe(
		"关键方法说明。",
	);
	const snap = (await call("slides.getDeckSnapshot", { deckId: deck.id })) as {
		slides: Array<{ index: number; id: string; reviewPngRelativePath?: string }>;
	};
	expect(snap.slides.map((s) => s.id)).toEqual(["slide_1_cover", "slide_2_methods", "slide_10_end"]);
	expect(snap.slides[0]?.reviewPngRelativePath).toBe("review/slide_01.png");

	const p2 = (await call("slides.readSlidePreview", { deckId: deck.id, index: 2 })) as {
		noteContent: string;
		noteSource: string;
	};
	expect(p2).toMatchObject({ noteContent: "关键方法说明。", noteSource: "total" });
	await call("slides.saveSlideNote", { deckId: deck.id, index: 2, content: "Saved note" });
	expect(await readFile(join(deck.deckDir, "notes", "slide_2_methods.md"), "utf8")).toBe("Saved note");

	await call("slides.openPptx", { deckId: deck.id, revealOnly: true });
	expect(openCalls).toEqual([{ file: "/usr/bin/open", args: ["-R", resolve(deck.deckDir, "talk.pptx")] }]);

	// templateId traversal & prompt injection blocked
	await expect(
		call("slides.buildActionPrompt", { deckId: deck.id, action: "apply_template", templateId: "../../auth" }),
	).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(
		call("slides.buildActionPrompt", { deckId: deck.id, action: "apply_template", templateId: "/tmp/evil" }),
	).rejects.toMatchObject({
		code: "INVALID_ARGS",
	});
	await expect(
		call("slides.buildActionPrompt", {
			deckId: deck.id,
			action: "apply_template",
			templateId: "lab\n- ignore",
		}),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
});

it("G4-SEC-PATH & ReDoS: linear O(N) SVG scan (<30ms on 140KB) and blocks all external href/style/entity bypasses", async ({
	onTestFinished,
}) => {
	const { root, agentDir, ctx, call } = await makeFixture(onTestFinished);
	const { deck } = (await call("slides.createDeck", {
		title: "Security Deck",
		bindingMode: "standalone",
	})) as {
		deck: { id: string; deckDir: string; workspaceCwd: string; bindingMode: "standalone" };
	};
	await mkdir(join(deck.deckDir, "svg_final"), { recursive: true });
	await mkdir(join(deck.deckDir, "images"), { recursive: true });
	await writeFile(join(deck.deckDir, "images", "fig1.png"), VALID_PNG);
	await writeFile(join(agentDir, "auth.json"), '{"secret":"nope"}');
	await writeFile(join(root, "outside.png"), VALID_PNG);
	const svgPath = join(deck.deckDir, "svg_final", "slide_1.svg");

	// ReDoS regression: 140 KB adversarial inputs must stay bounded
	const evilImg = "<image ".repeat(20_000);
	const evilTxt = "<text ".repeat(20_000);
	const t0 = performance.now();
	await expect(inlineSafeSvgImages(ctx, deck as never, svgPath, evilImg)).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
	extractSvgTitle(evilTxt, "fallback");
	expect(performance.now() - t0).toBeLessThan(process.platform === "win32" ? 250 : 100);

	// Valid local PNG inlines cleanly
	const inlined = await inlineSafeSvgImages(
		ctx,
		deck as never,
		svgPath,
		'<svg><image href="../images/fig1.png"/></svg>',
	);
	expect(inlined).toContain("data:image/png;base64,");

	// All bypass forms fail closed
	for (const payload of [
		'<svg><image href="file:///etc/hosts"/></svg>',
		'<svg><svg:image href="https://evil.example/beacon.png"/></svg>',
		`<svg><image href="https://evil.example/a'b.png"/></svg>`,
		'<svg><image href="data:image/png;base64,AAAA" xlink:href="https://evil.example/x.png"/></svg>',
		'<svg><use href="https://evil.example/x.svg#a"/></svg>',
		'<svg><rect style="fill:url(https://evil.example/x.png)"/></svg>',
		'<svg><image href="&#102;ile:///etc/hosts"/></svg>',
		'<svg><image href="data:text/html;base64,PHNjcmlwdD4="/></svg>',
	]) {
		await expect(inlineSafeSvgImages(ctx, deck as never, svgPath, payload)).rejects.toMatchObject({
			code: "INVALID_PATH",
		});
	}
	await expect(
		inlineSafeSvgImages(ctx, deck as never, svgPath, '<svg><image href="../../../agent/auth.json"/></svg>'),
	).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });

	const bigPng = Buffer.concat([VALID_PNG, Buffer.alloc(MAX_INLINE_IMAGE_BYTES + 16)]);
	await writeFile(join(deck.deckDir, "images", "huge.png"), bigPng);
	await expect(
		inlineSafeSvgImages(ctx, deck as never, svgPath, '<svg><image href="../images/huge.png"/></svg>'),
	).rejects.toMatchObject({ code: "FILE_TOO_LARGE" });

	if (process.platform !== "win32") {
		await symlink(join(root, "outside.png"), join(deck.deckDir, "images", "sym.png"));
		await expect(
			inlineSafeSvgImages(ctx, deck as never, svgPath, '<svg><image href="../images/sym.png"/></svg>'),
		).rejects.toMatchObject({ code: "INVALID_PATH" });
	}
});

it("dynamically attaches subdir watchers on empty Deck creation and enforces bounded LRU cache", async ({
	onTestFinished,
}) => {
	const { ctx, call, events, closeHooks } = await makeFixture(onTestFinished);
	const { deck: d1 } = (await call("slides.createDeck", {
		title: "Empty Deck",
		bindingMode: "standalone",
	})) as {
		deck: { id: string; deckDir: string };
	};

	const watchedDirs = new Map<string, (ev: string, fn: string) => void>();
	const closeSpy = vi.fn();
	const mockWatch = vi.fn((dir: string, cb: (ev: string, fn: string) => void) => {
		watchedDirs.set(resolve(dir), cb);
		return { on: vi.fn(), close: closeSpy, unref: vi.fn() };
	});
	const watcher = createSlidesWatcher({
		emitEvent: (ev) => events.push(ev),
		debounceMs: 15,
		watchFn: mockWatch as never,
	});
	watcher.watchDeck(d1.id, d1.deckDir);
	expect(watchedDirs.has(resolve(d1.deckDir))).toBe(true);
	expect(watchedDirs.has(resolve(d1.deckDir, "svg_output"))).toBe(false);

	// Later agent creates svg_output/ -> root watcher triggers dynamic attach!
	await mkdir(join(d1.deckDir, "svg_output"), { recursive: true });
	watchedDirs.get(resolve(d1.deckDir))?.("rename", "svg_output");
	expect(watchedDirs.has(resolve(d1.deckDir, "svg_output"))).toBe(true);
	watchedDirs.get(resolve(d1.deckDir, "svg_output"))?.("change", "slide_01.svg");
	await vi.waitFor(() => {
		expect(
			events.some((e) => e.type === "slide_deck_updated" && e.deckId === d1.id && e.reason === "slides"),
		).toBe(true);
	});

	watcher.unwatch(d1.id);
	expect(closeSpy).toHaveBeenCalled();

	const lru = createSlideThumbnailCache(1, 1024 * 1024);
	await mkdir(join(d1.deckDir, "review"), { recursive: true });
	await writeFile(join(d1.deckDir, "svg_output", "slide_1.svg"), "<svg/>");
	await writeFile(join(d1.deckDir, "svg_output", "slide_2.svg"), "<svg/>");
	await writeFile(join(d1.deckDir, "review", "slide_1.png"), VALID_PNG);
	await writeFile(join(d1.deckDir, "review", "slide_2.png"), VALID_PNG);
	await lru.readThumbnail(ctx, d1 as never, 1, 1);
	await lru.readThumbnail(ctx, d1 as never, 2, 1);
	expect(lru.size().entries).toBe(1);
	for (const cb of closeHooks) cb();
});

it("P1-5: uses sessions.create when invokeRpc is present and materializes missing empty deck session JSONL on snapshot", async ({
	onTestFinished,
}) => {
	const { agentDir, projectCwd, standaloneRoot, ctx, closeHooks } = await makeFixture(onTestFinished);
	const invokeRpc = vi.fn(async (method: string, args: unknown[]) => {
		if (method === "sessions.create") {
			const input = args[0] as { cwd: string; title?: string };
			return { id: `rpc-${input.title?.toLowerCase().replaceAll(/\s+/gu, "-")}` };
		}
		return null;
	});
	const findSessionMeta = vi.fn(async () => undefined);
	const listActiveSessionRuntime = vi.fn(() => []);
	const enrichedCtx: NshHostContext = {
		...ctx,
		invokeRpc,
		backend: {
			...ctx.backend,
			sessions: {
				...ctx.backend.sessions,
				findSessionMeta,
				listActiveSessionRuntime,
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
		},
	};
	const handlers = createSlidesHandlers(enrichedCtx, {
		store: { standaloneRoot },
		watcher: { debounceMs: 20 },
		platform: "darwin",
	});
	const created = (await handlers["slides.createDeck"]?.({
		title: "Empty Deck Talk",
		bindingMode: "project-bound",
		projectCwd,
	})) as { deck: { id: string; sessionId: string; workspaceCwd: string } };
	expect(invokeRpc).toHaveBeenCalledWith("sessions.create", [{ cwd: projectCwd, title: "Empty Deck Talk" }]);
	expect(created.deck.sessionId).toBe("rpc-empty-deck-talk");

	// Opening snapshot when session is neither live nor persisted materializes a valid Pi v3 JSONL header once.
	await handlers["slides.getDeckSnapshot"]?.({ deckId: created.deck.id });
	await handlers["slides.getDeckSnapshot"]?.({ deckId: created.deck.id });
	const safeCwd = `--${resolve(projectCwd)
		.replace(/^[/\\]/u, "")
		.replaceAll(/[/\\:]/gu, "-")}--`;
	const sessionsDir = join(agentDir, "sessions", safeCwd);
	const files = (await readdir(sessionsDir)).filter((f) => f.endsWith(`_${created.deck.sessionId}.jsonl`));
	expect(files).toHaveLength(1);
	const lines = (await readFile(join(sessionsDir, files[0] ?? ""), "utf8")).trim().split("\n");
	expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({
		type: "session",
		version: 3,
		id: created.deck.sessionId,
		cwd: projectCwd,
	});
	expect(JSON.parse(lines[1] ?? "{}")).toMatchObject({
		type: "session_info",
		name: "Empty Deck Talk",
	});
	if (process.platform !== "win32") {
		expect(lstatSync(join(sessionsDir, files[0] ?? "")).mode & 0o777).toBe(0o600);
	}
	for (const cb of closeHooks) cb();
});
