import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type * as proto from "@gyoungwe/drone-contracts/nsh-protocol";
import { type NshHostContext, NshHostError } from "../types";
import { assertNoSymlinkAncestors } from "./settings-guards";
import {
	inlineSafeSvgImages,
	MAX_SVG_BYTES,
	readSlidePreview,
	scanDeckArtifacts,
} from "./slides-deck-scanner";
import { exportDeckToNativePptx, type SlidesExportDeps } from "./slides-export";
import {
	assertOptimisticLock,
	assertUserEditGuards,
	commitWorkspaceRevision,
	createSlideCheckpoint,
	diffSlideRevisions,
	ensureHistoryInitialized,
	listSlideHistory,
	redoSlideRevision,
	rollbackSlideRevision,
	setSlideUserLock,
	undoSlideRevision,
	withDeckWriteLock,
} from "./slides-history";
import { type HistoryGcLimits, readRegularNoFollowStrict, writeVerifiedFile } from "./slides-history-store";
import { applySlideManageOp } from "./slides-manage";
import { assertDeckSubpath } from "./slides-store";
import { diffSlideSvgElements, inspectSlideSvg, patchSlideSvg } from "./slides-svg-patch";
import type { SlidesWatcher } from "./slides-watcher";

const MAX_NOTE_BYTES = 256 * 1024;

export interface SlidesMutationServiceDeps {
	readonly getDeck: (deckId: string) => proto.SlideDeckRecord;
	readonly watcher: SlidesWatcher;
	readonly exportDeps?: SlidesExportDeps;
	readonly gcLimits?: HistoryGcLimits;
}

function fail(code: string, msg: string): never {
	throw new NshHostError(code, msg);
}

async function readSlidePage(deck: proto.SlideDeckRecord, watcher: SlidesWatcher, slideIndex: number) {
	const snap = await scanDeckArtifacts(deck, watcher.getRevision(deck.id), { preferSource: true });
	const page = snap.slides.find((s) => s.index === slideIndex);
	if (!page) fail("NOT_FOUND", `Slide #${slideIndex} not found in deck ${deck.id}`);
	return { snap, page };
}

async function inspectDeckStatusImpl(deps: SlidesMutationServiceDeps, deckId: string) {
	const deck = deps.getDeck(deckId);
	const manifest = await withDeckWriteLock(deck.deckDir, () =>
		ensureHistoryInitialized(deck.deckDir, deps.gcLimits),
	);
	const snap = await scanDeckArtifacts(deck, deps.watcher.getRevision(deck.id), { preferSource: true });
	const slides = snap.slides.map((s) => {
		const guard = manifest.userEditGuards[s.id];
		return {
			index: s.index,
			id: s.id,
			title: s.title,
			stage: s.stage,
			hasNote: s.hasNote,
			...(guard ? { lastEditedBy: "user" as const } : {}),
			lockedByUser: Boolean(guard?.lockedByUser),
		};
	});
	return {
		deckId: deck.id,
		title: deck.title,
		aspectRatio: deck.aspectRatio,
		headRevId: manifest.headRevId,
		slides,
		recentUserEdits: manifest.userEditGuards,
		pptxFiles: snap.pptxFiles,
		staleDerived: manifest.staleDerived,
	};
}

async function inspectSlideImpl(
	ctx: NshHostContext,
	deps: SlidesMutationServiceDeps,
	deckId: string,
	slideIndex: number,
): Promise<proto.SlideInspectResult> {
	const deck = deps.getDeck(deckId);
	const manifest = await withDeckWriteLock(deck.deckDir, () =>
		ensureHistoryInitialized(deck.deckDir, deps.gcLimits),
	);
	const { page } = await readSlidePage(deck, deps.watcher, slideIndex);
	const svgPath = await assertDeckSubpath(ctx, deck, page.svgRelativePath);
	const rawSvg = readRegularNoFollowStrict(svgPath, MAX_SVG_BYTES).toString("utf8");
	const guard = manifest.userEditGuards[page.id];
	const inspected = inspectSlideSvg(rawSvg, guard);
	const preview = await readSlidePreview(ctx, deck, slideIndex, deps.watcher.getRevision(deck.id), {
		preferSource: true,
	});
	return {
		deckId: deck.id,
		headRevId: manifest.headRevId,
		slideIndex,
		slideId: page.id,
		svgRelativePath: page.svgRelativePath,
		...(inspected.pageRole ? { pageRole: inspected.pageRole } : {}),
		viewBox: inspected.viewBox,
		notePreview: preview.noteContent.slice(0, 400),
		...(guard ? { userEditGuard: guard } : {}),
		elements: inspected.elements,
	};
}

async function patchElementsImpl(
	ctx: NshHostContext,
	deps: SlidesMutationServiceDeps,
	params: proto.SlidePatchElementsParams,
): Promise<proto.SlideMutationResult> {
	const deck = deps.getDeck(params.deckId);
	const actor: proto.SlideRevisionActor = params.actor ?? "user";
	const source: proto.SlideRevisionSource =
		params.source ?? (actor === "agent" ? "agent_tool" : "canvas_edit");
	return withDeckWriteLock(deck.deckDir, async () => {
		const manifest = await ensureHistoryInitialized(deck.deckDir, deps.gcLimits);
		assertOptimisticLock(manifest, params.expectedHeadRev);
		const { page } = await readSlidePage(deck, deps.watcher, params.slideIndex);
		const targetIds = params.ops
			.map((o) => ("elementId" in o && o.elementId ? o.elementId : ""))
			.filter(Boolean);
		assertUserEditGuards(manifest, {
			actor,
			slideStem: page.id,
			elementIds: targetIds,
			acknowledgeUserEditRev: params.acknowledgeUserEditRev,
		});
		const svgPath = await assertDeckSubpath(ctx, deck, `svg_output/${page.id}.svg`);
		const rawSvg = readRegularNoFollowStrict(svgPath, MAX_SVG_BYTES).toString("utf8");
		const patched = patchSlideSvg(rawSvg, params.ops);
		await writeVerifiedFile(svgPath, patched.svg);
		const { manifest: next, revision } = await commitWorkspaceRevision(deck.deckDir, manifest, {
			actor,
			source,
			summary:
				params.summary?.trim() ||
				`编辑第 ${params.slideIndex} 页元素（${patched.touchedElementIds.length} 项）`,
			touchedSlides: [page.id],
			touchedElements: patched.touchedElementIds,
			gcLimits: deps.gcLimits,
		});
		deps.watcher.bumpRevision(deck.id, "slides");
		const svgContent = await inlineSafeSvgImages(ctx, deck, svgPath, patched.svg);
		return {
			deckId: deck.id,
			headRevId: next.headRevId,
			revision,
			...(patched.warnings.length > 0 ? { warnings: patched.warnings } : {}),
			svgContent,
			slideIndex: params.slideIndex,
			slideId: page.id,
		};
	});
}

async function updateNotesImpl(
	ctx: NshHostContext,
	deps: SlidesMutationServiceDeps,
	params: {
		readonly deckId: string;
		readonly slideIndex: number;
		readonly content: string;
		readonly expectedHeadRev?: string;
		readonly acknowledgeUserEditRev?: string;
		readonly summary?: string;
		readonly actor?: proto.SlideRevisionActor;
	},
) {
	const deck = deps.getDeck(params.deckId);
	if (typeof params.content !== "string") fail("INVALID_ARGS", "content must be a string");
	if (Buffer.byteLength(params.content, "utf8") > MAX_NOTE_BYTES) {
		fail("FILE_TOO_LARGE", `Slide note exceeds ${MAX_NOTE_BYTES} bytes`);
	}
	const actor: proto.SlideRevisionActor = params.actor ?? "user";
	return withDeckWriteLock(deck.deckDir, async () => {
		const manifest = await ensureHistoryInitialized(deck.deckDir, deps.gcLimits);
		assertOptimisticLock(manifest, params.expectedHeadRev);
		const { page } = await readSlidePage(deck, deps.watcher, params.slideIndex);
		assertUserEditGuards(manifest, {
			actor,
			slideStem: page.id,
			wholeSlide: false,
			elementIds: ["__notes__"],
			acknowledgeUserEditRev: params.acknowledgeUserEditRev,
		});
		const relativePath = `notes/${page.id}.md`;
		const notesDir = join(deck.deckDir, "notes");
		await assertNoSymlinkAncestors(notesDir);
		await mkdir(notesDir, { recursive: true, mode: 0o700 });
		await writeVerifiedFile(await assertDeckSubpath(ctx, deck, relativePath), params.content);
		const { manifest: next } = await commitWorkspaceRevision(deck.deckDir, manifest, {
			actor,
			source: "notes_edit",
			summary: params.summary?.trim() || `更新第 ${params.slideIndex} 页演讲备注`,
			touchedSlides: [page.id],
			touchedElements: ["__notes__"],
			staleDerived: ["pptx"],
			gcLimits: deps.gcLimits,
		});
		deps.watcher.bumpRevision(deck.id, "notes");
		return { saved: true as const, relativePath, headRevId: next.headRevId };
	});
}

async function manageSlidesImpl(deps: SlidesMutationServiceDeps, params: proto.SlideManageSlidesParams) {
	const deck = deps.getDeck(params.deckId);
	const actor: proto.SlideRevisionActor = params.actor ?? "user";
	return withDeckWriteLock(deck.deckDir, async () => {
		const manifest = await ensureHistoryInitialized(deck.deckDir, deps.gcLimits);
		assertOptimisticLock(manifest, params.expectedHeadRev);
		const applied = await applySlideManageOp({
			deck,
			revision: deps.watcher.getRevision(deck.id),
			manifest,
			action: params.action,
			actor,
			acknowledgeUserEditRev: params.acknowledgeUserEditRev,
			summary: params.summary,
		});
		const { manifest: next, revision } = await commitWorkspaceRevision(deck.deckDir, manifest, {
			actor,
			source: applied.source,
			summary: applied.summary,
			touchedSlides: applied.touchedSlides,
			guardStemRemap: applied.guardStemRemap,
			gcLimits: deps.gcLimits,
		});
		deps.watcher.bumpRevision(deck.id, "slides");
		return { deckId: deck.id, headRevId: next.headRevId, revision };
	});
}

async function rollbackImpl(deps: SlidesMutationServiceDeps, params: proto.SlideRollbackParams) {
	const deck = deps.getDeck(params.deckId);
	return withDeckWriteLock(deck.deckDir, async () => {
		let slideStem: string | undefined;
		if (params.scope === "slide") {
			if (!params.slideIndex) fail("INVALID_ARGS", "slideIndex is required for slide-scoped rollback");
			slideStem = (await readSlidePage(deck, deps.watcher, params.slideIndex)).page.id;
		}
		const { manifest, revision } = await rollbackSlideRevision(deck.deckDir, {
			targetRev: params.targetRev,
			scope: params.scope,
			slideStem,
			expectedHeadRev: params.expectedHeadRev,
			acknowledgeUserEditRev: params.acknowledgeUserEditRev,
			summary: params.summary,
			actor: params.actor,
			gcLimits: deps.gcLimits,
		});
		deps.watcher.bumpRevision(deck.id, "slides");
		return { deckId: deck.id, headRevId: manifest.headRevId, revision };
	});
}

async function runSimpleHistoryOp(
	deps: SlidesMutationServiceDeps,
	deckId: string,
	reason: proto.SlideDeckUpdatedEvent["reason"] | null,
	fn: (deckDir: string) => Promise<{
		readonly manifest: proto.SlideRevisionManifest;
		readonly revision: proto.SlideRevisionSummary;
	}>,
): Promise<proto.SlideMutationResult> {
	const deck = deps.getDeck(deckId);
	return withDeckWriteLock(deck.deckDir, async () => {
		const { manifest, revision } = await fn(deck.deckDir);
		if (reason) deps.watcher.bumpRevision(deck.id, reason);
		return { deckId: deck.id, headRevId: manifest.headRevId, revision };
	});
}

export function createSlidesMutationService(ctx: NshHostContext, deps: SlidesMutationServiceDeps) {
	return {
		inspectDeckStatus: (deckId: string) => inspectDeckStatusImpl(deps, deckId),
		inspectSlide: (deckId: string, slideIndex: number) => inspectSlideImpl(ctx, deps, deckId, slideIndex),
		listHistory: (deckId: string, opts?: { readonly limit?: number; readonly slideId?: string }) => {
			const deck = deps.getDeck(deckId);
			return withDeckWriteLock(deck.deckDir, () =>
				listSlideHistory(deck.deckDir, { ...opts, gcLimits: deps.gcLimits }),
			);
		},
		diffRevisions: async (deckId: string, fromRev: string, toRev: string, slideId?: string) => {
			const deck = deps.getDeck(deckId);
			await withDeckWriteLock(deck.deckDir, () => ensureHistoryInitialized(deck.deckDir, deps.gcLimits));
			return diffSlideRevisions(deck.deckDir, fromRev, toRev, slideId, diffSlideSvgElements);
		},
		patchElements: (params: proto.SlidePatchElementsParams) => patchElementsImpl(ctx, deps, params),
		updateNotes: (params: Parameters<typeof updateNotesImpl>[2]) => updateNotesImpl(ctx, deps, params),
		manageSlides: (params: proto.SlideManageSlidesParams) => manageSlidesImpl(deps, params),
		undo: (deckId: string, expectedHeadRev?: string) =>
			runSimpleHistoryOp(deps, deckId, "slides", (dir) => undoSlideRevision(dir, expectedHeadRev)),
		redo: (deckId: string, expectedHeadRev?: string) =>
			runSimpleHistoryOp(deps, deckId, "slides", (dir) => redoSlideRevision(dir, expectedHeadRev)),
		rollback: (params: proto.SlideRollbackParams) => rollbackImpl(deps, params),
		checkpoint: (params: {
			readonly deckId: string;
			readonly label: string;
			readonly expectedHeadRev?: string;
			readonly actor?: proto.SlideRevisionActor;
		}) =>
			runSimpleHistoryOp(deps, params.deckId, null, (dir) =>
				createSlideCheckpoint(dir, {
					label: params.label,
					expectedHeadRev: params.expectedHeadRev,
					actor: params.actor,
					gcLimits: deps.gcLimits,
				}),
			),
		setSlideLock: async (params: proto.SlideSetLockParams) => {
			const deck = deps.getDeck(params.deckId);
			return withDeckWriteLock(deck.deckDir, async () => {
				const { page } = await readSlidePage(deck, deps.watcher, params.slideIndex);
				await setSlideUserLock(deck.deckDir, page.id, Boolean(params.locked));
				deps.watcher.bumpRevision(deck.id, "meta");
				return { deckId: deck.id, slideId: page.id, locked: Boolean(params.locked) };
			});
		},
		exportPptx: async (params: proto.SlideExportNativeParams) => {
			const deck = deps.getDeck(params.deckId);
			return withDeckWriteLock(deck.deckDir, async () => {
				await ensureHistoryInitialized(deck.deckDir, deps.gcLimits);
				const res = await exportDeckToNativePptx(ctx, deck, params, deps.exportDeps);
				deps.watcher.bumpRevision(deck.id, "pptx");
				return res;
			});
		},
	};
}

export type SlidesMutationService = ReturnType<typeof createSlidesMutationService>;
