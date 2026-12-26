import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { extname, resolve } from "node:path";
import type * as proto from "@gyoungwe/drone-contracts/nsh-protocol";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import { isWithinDirectory } from "./settings-guards";
import { hasControlChars } from "./skills-security";
import { createSlideThumbnailCache, readSlidePreview, scanDeckArtifacts } from "./slides-deck-scanner";
import { createSlideEditRpcHandlers } from "./slides-edit-rpc";
import type { SlidesExportDeps } from "./slides-export";
import { ensureHistoryInitialized, withDeckWriteLock } from "./slides-history";
import { createSlidesMutationService } from "./slides-mutation-service";
import { createSlidesRuntimeHandlers, getSlidesRuntimePaths, type SlidesRuntimeDeps } from "./slides-runtime";
import {
	assertDeckSubpath,
	createSlidesStore,
	normalizeTemplateId,
	type SlidesStoreOptions,
} from "./slides-store";
import { createSlidesWatcher, type SlidesWatcherOptions } from "./slides-watcher";

const OS_OPEN_TIMEOUT_MS = 10_000;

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

function sanitizePromptField(raw: string, maxLen = 200): string {
	return raw
		.replaceAll(/[\r\n\t]+/gu, " ")
		.replaceAll(/\p{Cc}/gu, "")
		.trim()
		.slice(0, maxLen);
}

function resolveSafeTemplateRoot(templatesDir: string, rawTemplateId: string | undefined): string | null {
	const id = normalizeTemplateId(rawTemplateId);
	if (!id) return null;
	const target = resolve(templatesDir, `${id}.pptx`);
	if (!isWithinDirectory(target, templatesDir) || target === templatesDir) {
		fail("INVALID_ARGS", "Template path escapes templates directory");
	}
	return target;
}

function buildInitialDeckPrompt(
	deck: proto.SlideDeckRecord,
	pythonEnv: string,
	templatesDir: string,
	input: proto.CreateSlideDeckInput,
): string {
	const lines = [
		`[Slide Studio] 请使用 ppt-master 技能为演示《${sanitizePromptField(deck.title, 120)}》开展创作。`,
		`- deck_dir: ${sanitizePromptField(deck.deckDir, 512)}`,
		`- binding_mode: ${deck.bindingMode}`,
		`- aspect_ratio: ${deck.aspectRatio}`,
		`- mode: ${deck.generationMode}`,
		`- python_env: ${sanitizePromptField(pythonEnv, 512)}`,
	];
	const tplRoot = resolveSafeTemplateRoot(templatesDir, deck.templateId);
	if (tplRoot) lines.push(`- explicit template root: ${tplRoot}`);
	if (input.assets && input.assets.length > 0) {
		lines.push("- source_assets:");
		for (const asset of input.assets.slice(0, 12)) {
			const kind = sanitizePromptField(String(asset.kind ?? ""), 32);
			const label = sanitizePromptField(String(asset.label ?? ""), 120);
			const ref = sanitizePromptField(String(asset.pathOrId ?? ""), 320);
			lines.push(`  * [${kind}] ${label}: ${ref}`);
		}
	}
	if (input.prompt?.trim()) lines.push(`- user_request: ${sanitizePromptField(input.prompt, 1000)}`);
	lines.push(
		deck.generationMode === "guided"
			? "请先给出完整大纲、页数规划与风格配色供确认，待确认后再逐页生成 SVG 与演讲备注。"
			: "请直接规划结构并在 deck_dir 下完成全部 SVG 页面、演讲备注与可编辑 .pptx 输出。",
	);
	return lines.join("\n");
}

function buildStructuredActionPrompt(
	deck: proto.SlideDeckRecord,
	pythonEnv: string,
	templatesDir: string,
	action: proto.SlideActionKind,
	slideIndex?: number,
	templateId?: string,
): string {
	const header = [
		`[Slide Studio] 请使用 ppt-master 技能在演示目录中执行操作（${action}）。`,
		`- deck_dir: ${sanitizePromptField(deck.deckDir, 512)}`,
		`- binding_mode: ${deck.bindingMode}`,
		`- python_env: ${sanitizePromptField(pythonEnv, 512)}`,
	];
	const tplRoot = resolveSafeTemplateRoot(
		templatesDir,
		templateId !== undefined ? templateId : deck.templateId,
	);
	if (tplRoot) header.push(`- explicit template root: ${tplRoot}`);
	if (action === "export_pptx") {
		header.push("请基于当前最新幻灯片产物导出或更新原生可编辑 .pptx 文件到 deck_dir。");
	} else if (action === "visual_review") {
		header.push("请对当前演示进行视觉审阅并更新 review/ 审阅图与改进建议。");
	} else if (action === "apply_template") {
		header.push("请按上述 explicit template root 统一套用母版风格并更新页面与备注。");
	} else if (action === "regenerate_slide") {
		header.push(
			slideIndex
				? `请重新设计与生成第 ${slideIndex} 页幻灯片及其对应演讲备注，保持与其他页面风格一致。`
				: "请重新优化当前页面布局与视觉层级，保持整套演示风格一致。",
		);
	}
	return header.join("\n");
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
		if (ctx.backend.sessions?.createSession) {
			const meta = await ctx.backend.sessions.createSession({ cwd: workspaceCwd });
			await ctx.backend.sessions.setSessionName?.(meta.sessionId, input.title.trim()).catch(() => undefined);
			return meta.sessionId;
		}
		return randomUUID();
	});
	return { deck, initialPrompt: buildInitialDeckPrompt(deck, paths.venvPython, paths.templatesDir, input) };
}

function buildActionPromptImpl(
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
		prompt: buildStructuredActionPrompt(deck, paths.venvPython, paths.templatesDir, action, idx, tpl),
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
		"slides.getDeckSnapshot": (raw) => {
			const { input, deck } = deckOf(raw);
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
	ctx.onClose?.(() => {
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
