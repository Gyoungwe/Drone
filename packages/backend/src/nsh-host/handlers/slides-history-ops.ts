import type {
	SlideElementDiff,
	SlidePageDiff,
	SlideRevisionActor,
	SlideRevisionDiffResult,
	SlideRevisionManifest,
	SlideRevisionSummary,
	SlideUserEditGuard,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import {
	assertOptimisticLock,
	assertUserEditGuards,
	commitWorkspaceRevision,
	ensureHistoryInitialized,
	mergeStaleDerived,
	SlidesHistoryError,
	slideStemFromRel,
} from "./slides-history";
import {
	applyWorkspaceFiles,
	type HistoryGcLimits,
	readContentObject,
	readRevisionRecord,
	type StoredRevisionRecord,
	writeManifestFile,
} from "./slides-history-store";

async function loadRevisionFiles(
	deckDir: string,
	record: StoredRevisionRecord,
): Promise<Map<string, Buffer>> {
	const out = new Map<string, Buffer>();
	for (const [rel, hash] of Object.entries(record.files)) {
		out.set(rel, await readContentObject(deckDir, hash));
	}
	return out;
}

const DEFAULT_HISTORY_LIMIT = 20;
const MAX_HISTORY_LIMIT = 50;

export async function listSlideHistory(
	deckDir: string,
	opts?: { readonly limit?: number; readonly slideId?: string; readonly gcLimits?: HistoryGcLimits },
) {
	const manifest = await ensureHistoryInitialized(deckDir, opts?.gcLimits);
	const limit = Math.min(MAX_HISTORY_LIMIT, Math.max(1, opts?.limit ?? DEFAULT_HISTORY_LIMIT));
	const filtered = opts?.slideId
		? manifest.revisions.filter(
				(r) =>
					r.touchedSlides.includes(opts.slideId ?? "") ||
					r.source === "baseline" ||
					Boolean(r.checkpointLabel),
			)
		: manifest.revisions;
	const curIdx = manifest.revisions.findIndex((r) => r.revId === manifest.undoCursorRevId);
	return {
		headRevId: manifest.headRevId,
		undoCursorRevId: manifest.undoCursorRevId,
		canUndo: curIdx > 0,
		canRedo: manifest.redoStack.length > 0,
		revisions: filtered.slice(-limit).reverse(),
		userEditGuards: manifest.userEditGuards,
	};
}

export async function undoSlideRevision(
	deckDir: string,
	expectedHeadRev?: string,
): Promise<{ readonly manifest: SlideRevisionManifest; readonly revision: SlideRevisionSummary }> {
	const manifest = await ensureHistoryInitialized(deckDir);
	assertOptimisticLock(manifest, expectedHeadRev);
	const curIdx = manifest.revisions.findIndex((r) => r.revId === manifest.undoCursorRevId);
	if (curIdx <= 0) {
		throw new SlidesHistoryError("NOTHING_TO_UNDO", "Already at oldest revision");
	}
	const targetRev = manifest.revisions[curIdx - 1];
	if (!targetRev) throw new SlidesHistoryError("NOTHING_TO_UNDO", "No previous revision");
	const targetRec = await readRevisionRecord(deckDir, targetRev.revId);
	await applyWorkspaceFiles(deckDir, await loadRevisionFiles(deckDir, targetRec), "deck");
	const nextManifest: SlideRevisionManifest = {
		...manifest,
		headRevId: targetRev.revId,
		undoCursorRevId: targetRev.revId,
		redoStack: [manifest.undoCursorRevId, ...manifest.redoStack],
		staleDerived: mergeStaleDerived(manifest.staleDerived, ["svg_final", "review", "pptx"]),
	};
	await writeManifestFile(deckDir, nextManifest);
	return { manifest: nextManifest, revision: targetRev };
}

export async function redoSlideRevision(
	deckDir: string,
	expectedHeadRev?: string,
): Promise<{ readonly manifest: SlideRevisionManifest; readonly revision: SlideRevisionSummary }> {
	const manifest = await ensureHistoryInitialized(deckDir);
	assertOptimisticLock(manifest, expectedHeadRev);
	const [nextRevId, ...restRedo] = manifest.redoStack;
	if (!nextRevId) {
		throw new SlidesHistoryError("NOTHING_TO_REDO", "No revision available to redo");
	}
	const targetRec = await readRevisionRecord(deckDir, nextRevId);
	await applyWorkspaceFiles(deckDir, await loadRevisionFiles(deckDir, targetRec), "deck");
	const nextManifest: SlideRevisionManifest = {
		...manifest,
		headRevId: nextRevId,
		undoCursorRevId: nextRevId,
		redoStack: restRedo,
		staleDerived: mergeStaleDerived(manifest.staleDerived, ["svg_final", "review", "pptx"]),
	};
	await writeManifestFile(deckDir, nextManifest);
	return { manifest: nextManifest, revision: targetRec.summary };
}

export async function rollbackSlideRevision(
	deckDir: string,
	params: {
		readonly targetRev: string;
		readonly scope: "deck" | "slide";
		readonly slideStem?: string;
		readonly expectedHeadRev?: string;
		readonly acknowledgeUserEditRev?: string;
		readonly summary?: string;
		readonly actor?: SlideRevisionActor;
		readonly gcLimits?: HistoryGcLimits;
	},
): Promise<{ readonly manifest: SlideRevisionManifest; readonly revision: SlideRevisionSummary }> {
	const manifest = await ensureHistoryInitialized(deckDir, params.gcLimits);
	assertOptimisticLock(manifest, params.expectedHeadRev);
	const targetRec = await readRevisionRecord(deckDir, params.targetRev);
	const targetFiles = await loadRevisionFiles(deckDir, targetRec);
	const actor = params.actor ?? "user";
	if (actor === "agent") {
		if (params.scope === "slide") {
			if (!params.slideStem) {
				throw new SlidesHistoryError("INVALID_ARGS", "slideStem is required for slide-scoped rollback");
			}
			assertUserEditGuards(manifest, {
				actor,
				slideStem: params.slideStem,
				wholeSlide: true,
				acknowledgeUserEditRev: params.acknowledgeUserEditRev,
			});
		} else {
			const stemsToCheck = new Set<string>(Object.keys(manifest.userEditGuards));
			for (const rel of targetFiles.keys()) {
				const stem = slideStemFromRel(rel);
				if (stem) stemsToCheck.add(stem);
			}
			for (const stem of stemsToCheck) {
				assertUserEditGuards(manifest, {
					actor,
					slideStem: stem,
					wholeSlide: true,
					acknowledgeUserEditRev: params.acknowledgeUserEditRev,
				});
			}
		}
	}
	await applyWorkspaceFiles(deckDir, targetFiles, params.scope, params.slideStem);
	const touchedSlides =
		params.scope === "slide" && params.slideStem
			? [params.slideStem]
			: [
					...new Set([...targetFiles.keys()].map(slideStemFromRel).filter((x): x is string => Boolean(x))),
				].sort();
	return commitWorkspaceRevision(deckDir, manifest, {
		actor,
		source: "rollback",
		summary:
			params.summary?.trim() ||
			(params.scope === "slide"
				? `回滚单页 ${params.slideStem} 至 ${params.targetRev}`
				: `回滚整套演示至 ${params.targetRev}`),
		touchedSlides,
		baseRevision: params.targetRev,
		gcLimits: params.gcLimits,
	});
}

export async function createSlideCheckpoint(
	deckDir: string,
	params: {
		readonly label: string;
		readonly expectedHeadRev?: string;
		readonly actor?: SlideRevisionActor;
		readonly gcLimits?: HistoryGcLimits;
	},
): Promise<{ readonly manifest: SlideRevisionManifest; readonly revision: SlideRevisionSummary }> {
	const label = params.label.trim();
	if (!label) throw new SlidesHistoryError("INVALID_ARGS", "Checkpoint label is required");
	const manifest = await ensureHistoryInitialized(deckDir, params.gcLimits);
	assertOptimisticLock(manifest, params.expectedHeadRev);
	return commitWorkspaceRevision(deckDir, manifest, {
		actor: params.actor ?? "user",
		source: "checkpoint",
		summary: `里程碑：${label}`,
		touchedSlides: [],
		checkpointLabel: label,
		staleDerived: [],
		gcLimits: params.gcLimits,
	});
}

export async function setSlideUserLock(
	deckDir: string,
	slideStem: string,
	locked: boolean,
): Promise<SlideRevisionManifest> {
	const manifest = await ensureHistoryInitialized(deckDir);
	const prev = manifest.userEditGuards[slideStem];
	const nextGuards: Record<string, SlideUserEditGuard> = { ...manifest.userEditGuards };
	if (locked) {
		nextGuards[slideStem] = {
			lastUserRevId: prev?.lastUserRevId ?? manifest.headRevId,
			lastUserAt: prev?.lastUserAt ?? Date.now(),
			touchedElements: prev?.touchedElements ?? [],
			summary: prev?.summary ?? "用户已锁定此页",
			lockedByUser: true,
		};
	} else if (prev) {
		const { lockedByUser: _removed, ...rest } = prev;
		nextGuards[slideStem] = rest;
	}
	const nextManifest: SlideRevisionManifest = { ...manifest, userEditGuards: nextGuards };
	await writeManifestFile(deckDir, nextManifest);
	return nextManifest;
}

export async function diffSlideRevisions(
	deckDir: string,
	fromRev: string,
	toRev: string,
	slideFilter: string | undefined,
	diffElementsFn: (fromSvg: string, toSvg: string) => SlideElementDiff[],
): Promise<SlideRevisionDiffResult> {
	const fromRec = await readRevisionRecord(deckDir, fromRev);
	const toRec = await readRevisionRecord(deckDir, toRev);
	const stemsOf = (rec: StoredRevisionRecord) =>
		new Set(
			Object.keys(rec.files)
				.filter((k) => k.startsWith("svg_output/") && k.endsWith(".svg"))
				.map((k) => k.slice("svg_output/".length, -4)),
		);
	const fromStems = stemsOf(fromRec);
	const toStems = stemsOf(toRec);
	const addedSlides: string[] = [];
	const removedSlides: string[] = [];
	const changedSlides: SlidePageDiff[] = [];
	for (const s of [...toStems].sort()) {
		if (!slideFilter || s === slideFilter) {
			if (!fromStems.has(s)) addedSlides.push(s);
		}
	}
	for (const s of [...fromStems].sort()) {
		if (!slideFilter || s === slideFilter) {
			if (!toStems.has(s)) removedSlides.push(s);
		}
	}
	for (const s of [...fromStems].filter((x) => toStems.has(x)).sort()) {
		if (slideFilter && s !== slideFilter) continue;
		const svgKey = `svg_output/${s}.svg`;
		const noteKey = `notes/${s}.md`;
		const svgChanged = fromRec.files[svgKey] !== toRec.files[svgKey];
		const notesChanged = fromRec.files[noteKey] !== toRec.files[noteKey];
		if (!svgChanged && !notesChanged) continue;
		let elementDiffs: SlideElementDiff[] = [];
		if (svgChanged && fromRec.files[svgKey] && toRec.files[svgKey]) {
			const fromSvg = (await readContentObject(deckDir, fromRec.files[svgKey])).toString("utf8");
			const toSvg = (await readContentObject(deckDir, toRec.files[svgKey])).toString("utf8");
			elementDiffs = diffElementsFn(fromSvg, toSvg);
		}
		changedSlides.push({ slideId: s, elementDiffs, notesChanged });
	}
	return { fromRev, toRev, addedSlides, removedSlides, changedSlides };
}
