import type {
	SlideRevisionActor,
	SlideRevisionManifest,
	SlideRevisionSource,
	SlideRevisionSummary,
	SlideStaleDerivedKind,
	SlideUserEditGuard,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { NshHostError } from "../types";
import {
	captureWorkspaceFiles,
	type HistoryGcLimits,
	materializeLegacySvgOutput,
	readManifestFile,
	readRevisionRecord,
	runHistoryGc,
	sha256Buffer,
	withDeckWriteLock,
	writeContentObject,
	writeManifestFile,
	writeRevisionRecord,
} from "./slides-history-store";

export {
	createSlideCheckpoint,
	diffSlideRevisions,
	listSlideHistory,
	redoSlideRevision,
	rollbackSlideRevision,
	setSlideUserLock,
	undoSlideRevision,
} from "./slides-history-ops";
export { withDeckWriteLock };

export class SlidesHistoryError extends NshHostError {
	constructor(
		code: string,
		message: string,
		readonly details?: Readonly<Record<string, unknown>>,
	) {
		super(code, message);
		this.name = "SlidesHistoryError";
	}
}

export function formatRevId(seq: number): string {
	return `r${String(seq).padStart(4, "0")}`;
}

export function slideStemFromRel(rel: string): string | null {
	if (rel.startsWith("svg_output/") && rel.endsWith(".svg")) {
		return rel.slice("svg_output/".length, -4);
	}
	if (rel.startsWith("notes/") && (rel.endsWith(".md") || rel.endsWith(".txt"))) {
		return rel.slice("notes/".length, rel.lastIndexOf("."));
	}
	return null;
}

export function mergeStaleDerived(
	cur: readonly SlideStaleDerivedKind[],
	add: readonly SlideStaleDerivedKind[],
): SlideStaleDerivedKind[] {
	return [...new Set([...cur, ...add])];
}

function diffFileMaps(
	prevFiles: Readonly<Record<string, string>>,
	nextFiles: Readonly<Record<string, string>>,
): string[] {
	const touched = new Set<string>();
	const keys = new Set([...Object.keys(prevFiles), ...Object.keys(nextFiles)]);
	for (const k of keys) {
		if (prevFiles[k] !== nextFiles[k]) {
			const stem = slideStemFromRel(k);
			if (stem) touched.add(stem);
		}
	}
	return [...touched].sort();
}

async function storeWorkspaceSnapshot(
	deckDir: string,
	files: ReadonlyMap<string, Buffer>,
): Promise<Record<string, string>> {
	const map: Record<string, string> = {};
	for (const [rel, buf] of files) {
		map[rel] = await writeContentObject(deckDir, buf);
	}
	return map;
}

function updateGuardsForCommit(
	existing: Readonly<Record<string, SlideUserEditGuard>>,
	params: {
		readonly actor: SlideRevisionActor;
		readonly revId: string;
		readonly touchedSlides: readonly string[];
		readonly touchedElements?: readonly string[];
		readonly summary: string;
		readonly now: number;
	},
): Record<string, SlideUserEditGuard> {
	const next: Record<string, SlideUserEditGuard> = { ...existing };
	if (params.actor !== "user") return next;
	for (const stem of params.touchedSlides) {
		const prev = next[stem];
		const mergedElements = [
			...new Set([...(prev?.touchedElements ?? []), ...(params.touchedElements ?? [])]),
		];
		next[stem] = {
			lastUserRevId: params.revId,
			lastUserAt: params.now,
			touchedElements: mergedElements,
			summary: params.summary,
			...(prev?.lockedByUser ? { lockedByUser: true } : {}),
		};
	}
	return next;
}

export async function ensureHistoryInitialized(
	deckDir: string,
	gcLimits?: HistoryGcLimits,
): Promise<SlideRevisionManifest> {
	let manifest = await readManifestFile(deckDir);
	if (!manifest) {
		await materializeLegacySvgOutput(deckDir);
		const files = await captureWorkspaceFiles(deckDir);
		const hashes = await storeWorkspaceSnapshot(deckDir, files);
		const revId = formatRevId(1);
		const summary: SlideRevisionSummary = {
			revId,
			parentRevId: null,
			actor: "system",
			source: "baseline",
			summary: "初始基线快照",
			touchedSlides: [
				...new Set([...files.keys()].map(slideStemFromRel).filter((x): x is string => Boolean(x))),
			].sort(),
			createdAt: Date.now(),
		};
		await writeRevisionRecord(deckDir, { version: 1, summary, files: hashes });
		manifest = {
			version: 1,
			headRevId: revId,
			undoCursorRevId: revId,
			redoStack: [],
			nextSeq: 2,
			activeSource: "svg_output",
			staleDerived: [],
			userEditGuards: {},
			revisions: [summary],
		};
		await writeManifestFile(deckDir, manifest);
		return manifest;
	}
	return captureExternalDrift(deckDir, manifest, gcLimits);
}

export async function captureExternalDrift(
	deckDir: string,
	manifest: SlideRevisionManifest,
	gcLimits?: HistoryGcLimits,
): Promise<SlideRevisionManifest> {
	const headRec = await readRevisionRecord(deckDir, manifest.headRevId);
	const diskFiles = await captureWorkspaceFiles(deckDir);
	const diskHashes: Record<string, string> = {};
	for (const [rel, buf] of diskFiles) diskHashes[rel] = sha256Buffer(buf);
	const touchedSlides = diffFileMaps(headRec.files, diskHashes);
	if (touchedSlides.length === 0) return manifest;
	await storeWorkspaceSnapshot(deckDir, diskFiles);
	const revId = formatRevId(manifest.nextSeq);
	const summary: SlideRevisionSummary = {
		revId,
		parentRevId: manifest.headRevId,
		actor: "system",
		source: "ppt_master_external",
		summary: `收编外部改动（${touchedSlides.length} 页）`,
		touchedSlides,
		createdAt: Date.now(),
	};
	await writeRevisionRecord(deckDir, { version: 1, summary, files: diskHashes });
	let nextManifest: SlideRevisionManifest = {
		...manifest,
		headRevId: revId,
		undoCursorRevId: revId,
		redoStack: [],
		nextSeq: manifest.nextSeq + 1,
		staleDerived: mergeStaleDerived(manifest.staleDerived, ["svg_final", "review", "pptx"]),
		revisions: [...manifest.revisions, summary],
	};
	nextManifest = await runHistoryGc(deckDir, nextManifest, gcLimits);
	await writeManifestFile(deckDir, nextManifest);
	return nextManifest;
}

export function assertOptimisticLock(manifest: SlideRevisionManifest, expectedHeadRev?: string): void {
	if (!expectedHeadRev || expectedHeadRev === manifest.headRevId) return;
	const idx = manifest.revisions.findIndex((r) => r.revId === expectedHeadRev);
	const intervening = idx >= 0 ? manifest.revisions.slice(idx + 1) : manifest.revisions.slice(-5);
	throw new SlidesHistoryError(
		"REVISION_CONFLICT",
		`Revision conflict: expected ${expectedHeadRev}, current HEAD is ${manifest.headRevId}`,
		{
			expectedHeadRev,
			currentHeadRev: manifest.headRevId,
			interveningRevisions: intervening.map((r) => ({
				revId: r.revId,
				actor: r.actor,
				source: r.source,
				summary: r.summary,
			})),
		},
	);
}

export function assertUserEditGuards(
	manifest: SlideRevisionManifest,
	opts: {
		readonly actor: SlideRevisionActor;
		readonly slideStem: string;
		readonly elementIds?: readonly string[];
		readonly wholeSlide?: boolean;
		readonly acknowledgeUserEditRev?: string;
	},
): void {
	if (opts.actor !== "agent") return;
	const guard = manifest.userEditGuards[opts.slideStem];
	if (!guard) return;
	if (guard.lockedByUser) {
		throw new SlidesHistoryError(
			"SLIDE_LOCKED_BY_USER",
			`Slide ${opts.slideStem} is locked by user and cannot be modified by agent`,
			{ slideId: opts.slideStem, lockedByUser: true },
		);
	}
	const overlapsElement =
		Boolean(opts.wholeSlide) ||
		guard.touchedElements.length === 0 ||
		(opts.elementIds ?? []).some((id) => guard.touchedElements.includes(id));
	if (overlapsElement && opts.acknowledgeUserEditRev !== guard.lastUserRevId) {
		throw new SlidesHistoryError(
			"USER_EDIT_PROTECTED",
			`Slide ${opts.slideStem} has recent user edits (${guard.lastUserRevId}); pass acknowledgeUserEditRev to confirm`,
			{
				slideId: opts.slideStem,
				lastUserRevId: guard.lastUserRevId,
				touchedElements: guard.touchedElements,
				summary: guard.summary,
			},
		);
	}
}

export interface CommitRevisionParams {
	readonly actor: SlideRevisionActor;
	readonly source: SlideRevisionSource;
	readonly summary: string;
	readonly touchedSlides: readonly string[];
	readonly touchedElements?: readonly string[];
	readonly baseRevision?: string;
	readonly checkpointLabel?: string;
	readonly staleDerived?: readonly SlideStaleDerivedKind[];
	readonly guardStemRemap?: Readonly<Record<string, string>>;
	readonly gcLimits?: HistoryGcLimits;
}

function remapUserEditGuards(
	existing: Readonly<Record<string, SlideUserEditGuard>>,
	remap: Readonly<Record<string, string>> | undefined,
): Record<string, SlideUserEditGuard> {
	if (!remap) return { ...existing };
	const out: Record<string, SlideUserEditGuard> = {};
	for (const [oldStem, guard] of Object.entries(existing)) {
		const mapped = remap[oldStem];
		if (mapped) out[mapped] = guard;
	}
	return out;
}

export async function commitWorkspaceRevision(
	deckDir: string,
	manifest: SlideRevisionManifest,
	params: CommitRevisionParams,
): Promise<{ readonly manifest: SlideRevisionManifest; readonly revision: SlideRevisionSummary }> {
	const diskFiles = await captureWorkspaceFiles(deckDir);
	const hashes = await storeWorkspaceSnapshot(deckDir, diskFiles);
	const revId = formatRevId(manifest.nextSeq);
	const now = Date.now();
	const revision: SlideRevisionSummary = {
		revId,
		parentRevId: manifest.headRevId,
		actor: params.actor,
		source: params.source,
		summary: params.summary,
		touchedSlides: [...params.touchedSlides],
		...(params.touchedElements && params.touchedElements.length > 0
			? { touchedElements: [...params.touchedElements] }
			: {}),
		...(params.baseRevision ? { baseRevision: params.baseRevision } : {}),
		...(params.checkpointLabel ? { checkpointLabel: params.checkpointLabel } : {}),
		createdAt: now,
	};
	await writeRevisionRecord(deckDir, { version: 1, summary: revision, files: hashes });
	const remappedGuards = remapUserEditGuards(manifest.userEditGuards, params.guardStemRemap);
	const nextGuards = updateGuardsForCommit(remappedGuards, {
		actor: params.actor,
		revId,
		touchedSlides: params.touchedSlides,
		touchedElements: params.touchedElements,
		summary: params.summary,
		now,
	});
	let nextManifest: SlideRevisionManifest = {
		...manifest,
		headRevId: revId,
		undoCursorRevId: revId,
		redoStack: [],
		nextSeq: manifest.nextSeq + 1,
		staleDerived: mergeStaleDerived(
			manifest.staleDerived,
			params.staleDerived ?? ["svg_final", "review", "pptx"],
		),
		userEditGuards: nextGuards,
		revisions: [...manifest.revisions, revision],
	};
	nextManifest = await runHistoryGc(deckDir, nextManifest, params.gcLimits);
	await writeManifestFile(deckDir, nextManifest);
	return { manifest: nextManifest, revision };
}
