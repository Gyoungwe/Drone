import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWriteFile } from "../../atomic-write";
import { droneDir } from "../../storage/drone-dir";
import { type LiteratureAnnotation, type NshHostContext, NshHostError } from "../types";
import {
	buildCreatedAnnotation,
	buildUpdatedAnnotation,
	computeSortIndex,
	MAX_ANNOTATION_RECTS,
	normalizeStoredAnnotation,
	requireAnnotationInputObject,
	sortAnnotations,
} from "./literature-annotations-schema";
import { assertNoSymlinks } from "./literature-pdf";
import { assertPathWithinRoots } from "./workspace";

export { computeSortIndex, MAX_ANNOTATION_RECTS };
export const MAX_ANNOTATIONS_PER_PAPER = 500;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const writeQueues = new Map<string, Promise<unknown>>();

export function literatureAnnotationsDir(ctx: Pick<NshHostContext, "agentDir">): string {
	return join(droneDir(ctx.agentDir), "nsh", "literature-annotations");
}

function normalizePaperId(raw: unknown): string {
	const paperId = typeof raw === "string" ? raw.trim() : "";
	if (!paperId || paperId.includes("\0") || paperId.includes("..")) {
		throw new NshHostError("INVALID_ARGS", "Invalid paperId");
	}
	return paperId;
}

export function annotationShaForPaper(paperId: string): string {
	const id = normalizePaperId(paperId);
	return SHA256_RE.test(id) ? id.toLowerCase() : createHash("sha256").update(id).digest("hex");
}

export function annotationFilePath(ctx: Pick<NshHostContext, "agentDir">, paperId: string): string {
	return join(literatureAnnotationsDir(ctx), `${annotationShaForPaper(paperId)}.json`);
}

async function resolveSafeTarget(
	ctx: Pick<NshHostContext, "agentDir">,
	paperId: string,
	createDir: boolean,
): Promise<string> {
	const dir = literatureAnnotationsDir(ctx);
	const target = annotationFilePath(ctx, paperId);
	await assertNoSymlinks([droneDir(ctx.agentDir), join(droneDir(ctx.agentDir), "nsh"), dir, target]);
	if (createDir) await mkdir(dir, { recursive: true });
	if (!existsSync(dir)) return target;
	const realDir = await realpath(dir);
	const safeTarget = await assertPathWithinRoots(target, [dir]);
	if (dirname(safeTarget) !== realDir)
		throw new NshHostError("INVALID_PATH", "Annotation path escapes managed directory");
	const info = await lstat(safeTarget).catch((err: NodeJS.ErrnoException) =>
		err.code === "ENOENT" ? null : Promise.reject(err),
	);
	if (info && (info.isSymbolicLink() || !info.isFile()))
		throw new NshHostError("INVALID_PATH", "Expected regular annotation file");
	return safeTarget;
}

function withWriteLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const next = (writeQueues.get(key) ?? Promise.resolve()).then(fn);
	const tracked = next
		.catch(() => undefined)
		.finally(() => {
			if (writeQueues.get(key) === tracked) writeQueues.delete(key);
		});
	writeQueues.set(key, tracked);
	return next;
}

async function readAnnotationsRaw(safeTarget: string): Promise<LiteratureAnnotation[]> {
	if (!existsSync(safeTarget)) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(safeTarget, "utf8"));
	} catch {
		throw new NshHostError("INVALID_DATA", "Corrupted literature annotations file");
	}
	if (!Array.isArray(parsed))
		throw new NshHostError("INVALID_DATA", "Invalid literature annotations payload");
	return parsed.map(normalizeStoredAnnotation);
}

export async function listPaperAnnotations(
	ctx: Pick<NshHostContext, "agentDir">,
	rawPaperId: unknown,
): Promise<LiteratureAnnotation[]> {
	const paperId = normalizePaperId(rawPaperId);
	return sortAnnotations(await readAnnotationsRaw(await resolveSafeTarget(ctx, paperId, false)));
}

export async function createPaperAnnotation(
	ctx: Pick<NshHostContext, "agentDir">,
	rawPaperId: unknown,
	rawInput: unknown,
): Promise<LiteratureAnnotation> {
	const paperId = normalizePaperId(rawPaperId);
	const input = requireAnnotationInputObject(rawInput);
	return withWriteLock(annotationFilePath(ctx, paperId), async () => {
		const safeTarget = await resolveSafeTarget(ctx, paperId, true);
		const list = await readAnnotationsRaw(safeTarget);
		if (list.length >= MAX_ANNOTATIONS_PER_PAPER) {
			throw new NshHostError(
				"LIMIT_EXCEEDED",
				`Maximum ${MAX_ANNOTATIONS_PER_PAPER} annotations per paper reached`,
			);
		}
		const existingId = typeof input.id === "string" && input.id.trim() ? input.id.trim() : undefined;
		if (existingId && existingId.length > 128)
			throw new NshHostError("INVALID_ARGS", "Invalid annotation id");
		if (existingId && list.some((item) => item.id === existingId)) {
			throw new NshHostError("INVALID_ARGS", "Annotation id already exists");
		}
		const saved = buildCreatedAnnotation(paperId, input, existingId, Date.now());
		list.push(saved);
		await atomicWriteFile(safeTarget, `${JSON.stringify(sortAnnotations(list), null, 2)}\n`, { mode: 0o600 });
		return saved;
	});
}

export async function updatePaperAnnotation(
	ctx: Pick<NshHostContext, "agentDir">,
	rawPaperId: unknown,
	rawAnnotationId: unknown,
	rawPatch: unknown,
): Promise<LiteratureAnnotation> {
	const paperId = normalizePaperId(rawPaperId);
	const annotationId = typeof rawAnnotationId === "string" ? rawAnnotationId.trim() : "";
	if (!annotationId || annotationId.length > 128) {
		throw new NshHostError("INVALID_ARGS", "Invalid annotationId");
	}
	const patch = requireAnnotationInputObject(rawPatch);
	return withWriteLock(annotationFilePath(ctx, paperId), async () => {
		const safeTarget = await resolveSafeTarget(ctx, paperId, false);
		if (!existsSync(safeTarget)) throw new NshHostError("NOT_FOUND", "Unknown annotation");
		const list = await readAnnotationsRaw(safeTarget);
		const idx = list.findIndex((item) => item.id === annotationId);
		if (idx < 0) throw new NshHostError("NOT_FOUND", "Unknown annotation");
		const saved = buildUpdatedAnnotation(list[idx] as LiteratureAnnotation, patch, Date.now());
		list[idx] = saved;
		await atomicWriteFile(safeTarget, `${JSON.stringify(sortAnnotations(list), null, 2)}\n`, { mode: 0o600 });
		return saved;
	});
}

export async function savePaperAnnotation(
	ctx: Pick<NshHostContext, "agentDir">,
	rawPaperId: unknown,
	rawInput: unknown,
): Promise<LiteratureAnnotation> {
	const paperId = normalizePaperId(rawPaperId);
	const input = requireAnnotationInputObject(rawInput);
	const existingId = typeof input.id === "string" && input.id.trim() ? input.id.trim() : undefined;
	if (existingId && existingId.length > 128) throw new NshHostError("INVALID_ARGS", "Invalid annotation id");
	if (!existingId) return createPaperAnnotation(ctx, paperId, input);
	const existing = await listPaperAnnotations(ctx, paperId);
	if (existing.some((item) => item.id === existingId)) {
		return updatePaperAnnotation(ctx, paperId, existingId, input);
	}
	return createPaperAnnotation(ctx, paperId, input);
}

export async function deletePaperAnnotation(
	ctx: Pick<NshHostContext, "agentDir">,
	rawPaperId: unknown,
	rawAnnotationId: unknown,
): Promise<{ deleted: boolean; id: string }> {
	const paperId = normalizePaperId(rawPaperId);
	const annotationId = typeof rawAnnotationId === "string" ? rawAnnotationId.trim() : "";
	if (!annotationId) throw new NshHostError("INVALID_ARGS", "Invalid annotationId");
	return withWriteLock(annotationFilePath(ctx, paperId), async () => {
		const safeTarget = await resolveSafeTarget(ctx, paperId, false);
		if (!existsSync(safeTarget)) return { deleted: false, id: annotationId };
		const list = await readAnnotationsRaw(safeTarget);
		const next = list.filter((item) => item.id !== annotationId);
		if (next.length === list.length) return { deleted: false, id: annotationId };
		await atomicWriteFile(safeTarget, `${JSON.stringify(sortAnnotations(next), null, 2)}\n`, { mode: 0o600 });
		return { deleted: true, id: annotationId };
	});
}

export async function removePaperAnnotations(
	ctx: Pick<NshHostContext, "agentDir">,
	paperId: string,
): Promise<void> {
	if (!paperId.trim() || paperId.includes("\0") || paperId.includes("..")) return;
	return withWriteLock(annotationFilePath(ctx, paperId), async () => {
		if (!existsSync(literatureAnnotationsDir(ctx))) return;
		await rm(await resolveSafeTarget(ctx, paperId, false), { force: true });
	});
}
