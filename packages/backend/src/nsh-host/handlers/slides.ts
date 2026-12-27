import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import type * as proto from "@gyoungwe/drone-contracts/nsh-protocol";
import { registerActiveSlidesBridgeHost } from "../../extensions/slides-bridge";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import { assertNoSymlinkAncestors, isWithinDirectory } from "./settings-guards";
import { hasControlChars } from "./skills-security";
import { createSlideThumbnailCache, readSlidePreview, scanDeckArtifacts } from "./slides-deck-scanner";
import { createSlideEditRpcHandlers } from "./slides-edit-rpc";
import type { SlidesExportDeps } from "./slides-export";
import { ensureHistoryInitialized, withDeckWriteLock } from "./slides-history";
import { createSlidesMutationService } from "./slides-mutation-service";
import { buildInitialDeckPrompt, buildStructuredActionPrompt } from "./slides-prompt";
import { createSlidesRuntimeHandlers, getSlidesRuntimePaths, type SlidesRuntimeDeps } from "./slides-runtime";
import {
	assertDeckSubpath,
	createSlidesStore,
	normalizeTemplateId,
	type SlidesStoreOptions,
} from "./slides-store";
import { createSlidesWatcher, type SlidesWatcherOptions } from "./slides-watcher";

const OS_OPEN_TIMEOUT_MS = 10_000;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

async function hasPersistedDeckSession(
	sessions: NonNullable<NshHostContext["backend"]["sessions"]>,
	sessionId: string,
): Promise<boolean> {
	if (sessions.listActiveSessionRuntime?.().some((rt) => rt.sessionId === sessionId)) return true;
	try {
		if (sessions.findSessionMeta) return Boolean(await sessions.findSessionMeta(sessionId));
		if (sessions.listAllSessions) {
			return (await sessions.listAllSessions()).some((m) => m.sessionId === sessionId);
		}
		return false;
	} catch {
		// Fail closed on lookup error: never risk creating a duplicate JSONL for an existing session.
		return true;
	}
}

async function ensureDeckSessionReady(ctx: NshHostContext, deck: proto.SlideDeckRecord): Promise<void> {
	const sessionId = deck.sessionId?.trim();
	if (!sessionId || sessionId === "." || sessionId.includes("..") || !SAFE_SESSION_ID_RE.test(sessionId))
		return;
	if (typeof deck.workspaceCwd !== "string" || !deck.workspaceCwd.trim() || deck.workspaceCwd.includes("\0"))
		return;
	const sessions = ctx.backend.sessions;
	if (!sessions || (await hasPersistedDeckSession(sessions, sessionId))) return;
	const safeCwd = `--${resolve(deck.workspaceCwd)
		.replace(/^[/\\]/u, "")
		.replaceAll(/[/\\:]/gu, "-")}--`;
	const sessionsRoot = resolve(ctx.agentDir, "sessions");
	const dir = resolve(sessionsRoot, safeCwd);
	if (!isWithinDirectory(dir, sessionsRoot)) return;
	await assertNoSymlinkAncestors(dir);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const dirStat = fs.lstatSync(dir, { throwIfNoEntry: false });
	if (!dirStat?.isDirectory() || dirStat.isSymbolicLink()) return;
	if (!isWithinDirectory(fs.realpathSync(dir), fs.realpathSync(sessionsRoot))) return;
	const suffix = `_${sessionId}.jsonl`;
	if ((await readdir(dir)).some((name) => name.endsWith(suffix))) return;
	const createdMs =
		typeof deck.createdAt === "number" && Number.isFinite(deck.createdAt) ? deck.createdAt : Date.now();
	const parsedDate = new Date(createdMs);
	const iso = Number.isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();
	const filePath = resolve(dir, `${iso.replaceAll(/[:.]/gu, "-")}${suffix}`);
	if (!isWithinDirectory(filePath, dir)) return;
	const header = JSON.stringify({
		type: "session",
		version: 3,
		id: sessionId,
		timestamp: iso,
		cwd: deck.workspaceCwd,
	});
	const title = typeof deck.title === "string" ? deck.title.replaceAll(/[\r\n]+/gu, " ").trim() : "";
	const info = title
		? `\n${JSON.stringify({ type: "session_info", id: randomUUID().slice(0, 8), parentId: null, timestamp: iso, name: title })}`
		: "";
	await writeFile(filePath, `${header}${info}\n`, { flag: "wx", mode: 0o600 }).catch((err: unknown) => {
		if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
	});
}

export type SlidesOsOpenFn = (file: string, args: readonly string[]) => Promise<void>;

export interface SlidesHandlerDeps {
	readonly runtime?: SlidesRuntimeDeps;
	readonly store?: SlidesStoreOptions;
	readonly watcher?: Omit<SlidesWatcherOptions, "emitEvent">;
	readonly exportDeps?: SlidesExportDeps;
	readonly openExec?: SlidesOsOpenFn;
	readonly platform?: NodeJS.Platform;
	readonly createSession?: (cwd: string, title?: string) => Promise<string>;
}

function fail(code: string, msg: string): never {
	throw new NshHostError(code, msg);
}

function defaultOpenExec(file: string, args: readonly string[]): Promise<void> {
	return new Promise((done, reject) => {
		execFile(file, [...args], { timeout: OS_OPEN_TIMEOUT_MS }, (err) => {
			if (err) reject(err);
			else done();
		});
	});
}

function asObj(raw: unknown): Record<string, unknown> {
	if (raw === undefined || raw === null) return {};
	if (typeof raw !== "object" || Array.isArray(raw)) fail("INVALID_ARGS", "Expected object params");
	return raw as Record<string, unknown>;
}

function requirePositiveInt(raw: unknown, field: string): number {
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
		fail("INVALID_ARGS", `${field} must be a positive integer`);
	}
	return raw;
}

async function openPathOnOs(
	targetPath: string,
	revealOnly: boolean,
	platform: NodeJS.Platform,
	execFn: SlidesOsOpenFn,
): Promise<void> {
	if (platform === "darwin") {
		await execFn("/usr/bin/open", revealOnly ? ["-R", targetPath] : [targetPath]);
		return;
	}
	if (platform === "win32") {
		if (targetPath.includes('"') || targetPath.includes(",") || hasControlChars(targetPath)) {
			fail("INVALID_PATH", "Path contains unsupported characters for Explorer");
		}
		await execFn("explorer.exe", [revealOnly ? `/select,${targetPath}` : targetPath]);
		return;
	}
	if (platform === "linux") {
		await execFn("xdg-open", [revealOnly ? resolve(targetPath, "..") : targetPath]);
		return;
	}
	fail("UNSUPPORTED_PLATFORM", `openPptx is not supported on ${platform}`);
}

async function openPptxImpl(
	ctx: NshHostContext,
	deck: proto.SlideDeckRecord,
	revision: number,
	input: Record<string, unknown>,
	platform: NodeJS.Platform,
	openExec: SlidesOsOpenFn,
) {
	let relPath = typeof input.relativePath === "string" ? input.relativePath.trim() : "";
	if (!relPath) {
		const latest = (await scanDeckArtifacts(deck, revision)).pptxFiles[0];
		if (!latest) fail("NOT_FOUND", "No exported .pptx file found in deck");
		relPath = latest.relativePath;
	}
	if (extname(relPath).toLowerCase() !== ".pptx") fail("INVALID_FILE", "Target file must be a .pptx");
	const canonical = await assertDeckSubpath(ctx, deck, relPath);
	const st = fs.lstatSync(canonical, { throwIfNoEntry: false });
	if (!st?.isFile() || st.isSymbolicLink()) fail("NOT_FOUND", "Target .pptx file does not exist");
	await openPathOnOs(canonical, Boolean(input.revealOnly), platform, openExec);
	return { ok: true as const, path: canonical };
}

async function createDeckImpl(
	ctx: NshHostContext,
	store: ReturnType<typeof createSlidesStore>,
	paths: ReturnType<typeof getSlidesRuntimePaths>,
	createSession: SlidesHandlerDeps["createSession"],
	raw: unknown,
) {
	const input = asObj(raw) as unknown as proto.CreateSlideDeckInput;
	const deck = await store.createDeckRecord(input, async (workspaceCwd) => {
		if (input.bindingMode === "project-bound" && input.reuseSourceSession && input.sourceSessionId?.trim()) {
			return input.sourceSessionId.trim();
		}
		if (createSession) {
			return createSession(workspaceCwd, input.title.trim());
		}
		if (ctx.invokeRpc && ctx.backend.sessions?.createSession) {
			const created = (await ctx.invokeRpc("sessions.create", [
				{ cwd: workspaceCwd, title: input.title.trim() },
			])) as { id?: string } | undefined;
			if (created?.id) return created.id;
		}
		if (ctx.backend.sessions?.createSession) {
			const meta = await ctx.backend.sessions.createSession({ cwd: workspaceCwd });
			await ctx.backend.sessions.setSessionName?.(meta.sessionId, input.title.trim()).catch(() => undefined);
			return meta.sessionId;
		}
		return randomUUID();
	});
	return { deck, initialPrompt: buildInitialDeckPrompt(deck, paths.venvPython, paths.templatesDir, input) };
}

async function buildActionPromptImpl(
	deck: proto.SlideDeckRecord,
	paths: ReturnType<typeof getSlidesRuntimePaths>,
	input: Record<string, unknown>,
) {
	const action = input.action as proto.SlideActionKind;
	if (!["export_pptx", "visual_review", "apply_template", "regenerate_slide"].includes(action)) {
		fail("INVALID_ARGS", `Unsupported slide action: ${String(input.action ?? "")}`);
	}
	const idx = input.slideIndex !== undefined ? requirePositiveInt(input.slideIndex, "slideIndex") : undefined;
	const tpl = input.templateId !== undefined ? normalizeTemplateId(String(input.templateId)) : undefined;
	return {
		prompt: await buildStructuredActionPrompt(deck, paths.venvPython, paths.templatesDir, action, idx, tpl),
	};
}

function createSlideBaseHandlers(args: {
	readonly ctx: NshHostContext;
	readonly deps: SlidesHandlerDeps;
	readonly runtime: ReturnType<typeof createSlidesRuntimeHandlers>;
	readonly store: ReturnType<typeof createSlidesStore>;
	readonly thumbCache: ReturnType<typeof createSlideThumbnailCache>;
	readonly watcher: ReturnType<typeof createSlidesWatcher>;
	readonly mutation: ReturnType<typeof createSlidesMutationService>;
	readonly paths: ReturnType<typeof getSlidesRuntimePaths>;
	readonly platform: NodeJS.Platform;
	readonly openExec: SlidesOsOpenFn;
}): Record<string, RpcHandler> {
	const { ctx, deps, runtime, store, thumbCache, watcher, mutation, paths, platform, openExec } = args;
	const deckOf = (raw: unknown) => {
		const input = asObj(raw);
		return { input, deck: store.getDeck(String(input.deckId ?? "")) };
	};
	return {
		"slides.getRuntimeStatus": () => runtime.getRuntimeStatus(),
		"slides.installRuntime": (raw) => runtime.installRuntime(asObj(raw) as proto.SlideRuntimeInstallInput),
		"slides.upgradeRuntime": (raw) => runtime.upgradeRuntime(asObj(raw) as proto.SlideRuntimeInstallInput),
		"slides.listTemplates": () => runtime.listTemplates(),
		"slides.importTemplate": (raw) => runtime.importTemplate(asObj(raw) as proto.SlideImportTemplateInput),
		"slides.listDecks": (raw) => store.listDecks(asObj(raw) as Parameters<typeof store.listDecks>[0]),
		"slides.createDeck": (raw) => createDeckImpl(ctx, store, paths, deps.createSession, raw),
		"slides.updateDeck": (raw) =>
			store.updateDeckRecord(asObj(raw) as Parameters<typeof store.updateDeckRecord>[0]),
		"slides.getDeckSnapshot": async (raw) => {
			const { input, deck } = deckOf(raw);
			await ensureDeckSessionReady(ctx, deck);
			const rev = input.watch ? watcher.watchDeck(deck.id, deck.deckDir) : watcher.getRevision(deck.id);
			return scanDeckArtifacts(deck, rev);
		},
		"slides.unwatchDeck": (raw) => {
			const deckId = typeof asObj(raw).deckId === "string" ? String(asObj(raw).deckId).trim() : "";
			watcher.unwatch(deckId || undefined);
			return { ok: true as const };
		},
		"slides.readSlidePreview": (raw) => {
			const { input, deck } = deckOf(raw);
			return readSlidePreview(
				ctx,
				deck,
				requirePositiveInt(input.index, "index"),
				watcher.getRevision(deck.id),
			);
		},
		"slides.readSlideThumbnail": (raw) => {
			const { input, deck } = deckOf(raw);
			return thumbCache.readThumbnail(
				ctx,
				deck,
				requirePositiveInt(input.index, "index"),
				watcher.getRevision(deck.id),
			);
		},
		"slides.saveSlideNote": async (raw) => {
			const input = asObj(raw);
			const res = await mutation.updateNotes({
				deckId: String(input.deckId ?? ""),
				slideIndex: requirePositiveInt(input.index, "index"),
				content: input.content as string,
				actor: "user",
			});
			return { saved: res.saved, relativePath: res.relativePath };
		},
		"slides.openPptx": (raw) => {
			const { input, deck } = deckOf(raw);
			return openPptxImpl(ctx, deck, watcher.getRevision(deck.id), input, platform, openExec);
		},
		"slides.buildActionPrompt": (raw) => {
			const { input, deck } = deckOf(raw);
			return buildActionPromptImpl(deck, paths, input);
		},
	};
}

export function createSlidesHandlers(
	ctx: NshHostContext,
	deps: SlidesHandlerDeps = {},
): Record<string, RpcHandler> {
	const platform = deps.platform ?? process.platform;
	const runtime = createSlidesRuntimeHandlers(ctx, { ...deps.runtime, platform });
	const store = createSlidesStore(ctx, deps.store);
	const thumbCache = createSlideThumbnailCache();
	const watcher = createSlidesWatcher({
		...deps.watcher,
		emitEvent: ctx.emitEvent,
		onExternalChange: async (_deckId, deckDir, reason) => {
			if (reason === "slides" || reason === "notes") {
				await withDeckWriteLock(deckDir, () => ensureHistoryInitialized(deckDir)).catch(() => undefined);
			}
		},
	});
	const openExec = deps.openExec ?? defaultOpenExec;
	const paths = getSlidesRuntimePaths(ctx.agentDir, platform);
	const mutation = createSlidesMutationService(ctx, {
		getDeck: (id) => store.getDeck(id),
		watcher,
		exportDeps: deps.exportDeps ?? { platform, execImpl: deps.runtime?.execImpl },
	});
	const unregisterBridge = registerActiveSlidesBridgeHost(ctx.agentDir, {
		mutation,
		listDecks: () => store.listDecks({ includeArchived: true }),
		getDeck: (id) => store.getDeck(id),
	});
	ctx.onClose?.(() => {
		unregisterBridge();
		watcher.stop();
		thumbCache.clear();
	});
	return {
		...createSlideBaseHandlers({
			ctx,
			deps,
			runtime,
			store,
			thumbCache,
			watcher,
			mutation,
			paths,
			platform,
			openExec,
		}),
		...createSlideEditRpcHandlers(mutation),
	};
}
