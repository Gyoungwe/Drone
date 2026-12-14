import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWriteFile } from "../../atomic-write";
import { droneDir } from "../../storage/drone-dir";
import {
	type LiteratureAnnotation,
	type LiteratureAnnotationColor,
	type LiteratureAnnotationKind,
	type NshHostContext,
	NshHostError,
} from "../types";
import { assertNoSymlinks } from "./literature-pdf";
import { assertPathWithinRoots } from "./workspace";

export const MAX_ANNOTATIONS_PER_PAPER = 500;
const MAX_TEXT_LENGTH = 4_000;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const KINDS = new Set<LiteratureAnnotationKind>(["highlight", "underline", "note", "bookmark"]);
const COLORS = new Set<LiteratureAnnotationColor>(["yellow", "green", "blue", "pink"]);
const writeQueues = new Map<string, Promise<unknown>>();

export function literatureAnnotationsDir(ctx: Pick<NshHostContext, "agentDir">): string {
	return join(droneDir(ctx.agentDir), "nsh", "literature-annotations");
}

function normalizePaperId(raw: unknown): string {
	const paperId = typeof raw === "string" ? raw.trim() : "";
	if (!paperId || paperId.includes("\0")) throw new NshHostError("INVALID_ARGS", "Invalid paperId");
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
	return parsed as LiteratureAnnotation[];
}

function parseField<T extends string>(val: unknown, allowed: Set<T>, label: string): T {
	if (typeof val !== "string" || !allowed.has(val as T))
		throw new NshHostError("INVALID_ARGS", `Invalid annotation ${label}`);
	return val as T;
}

function parsePage(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
		throw new NshHostError("INVALID_ARGS", "Invalid annotation page");
	return value;
}

function parseText(value: unknown, field: string, allowEmpty: boolean): string {
	if (typeof value !== "string") throw new NshHostError("INVALID_ARGS", `Invalid annotation ${field}`);
	const trimmed = value.trim();
	if (!allowEmpty && !trimmed) throw new NshHostError("INVALID_ARGS", `Missing annotation ${field}`);
	if (trimmed.length > MAX_TEXT_LENGTH)
		throw new NshHostError("INVALID_ARGS", `Annotation ${field} exceeds ${MAX_TEXT_LENGTH} characters`);
	return trimmed;
}

export async function listPaperAnnotations(
	ctx: Pick<NshHostContext, "agentDir">,
	rawPaperId: unknown,
): Promise<LiteratureAnnotation[]> {
	const paperId = normalizePaperId(rawPaperId);
	return readAnnotationsRaw(await resolveSafeTarget(ctx, paperId, false));
}

export async function savePaperAnnotation(
	ctx: Pick<NshHostContext, "agentDir">,
	rawPaperId: unknown,
	rawInput: unknown,
): Promise<LiteratureAnnotation> {
	const paperId = normalizePaperId(rawPaperId);
	if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput))
		throw new NshHostError("INVALID_ARGS", "Annotation payload must be an object");
	const input = rawInput as Record<string, unknown>;
	return withWriteLock(annotationFilePath(ctx, paperId), async () => {
		const safeTarget = await resolveSafeTarget(ctx, paperId, true);
		const list = await readAnnotationsRaw(safeTarget);
		const now = Date.now();
		const existingId = typeof input.id === "string" && input.id.trim() ? input.id.trim() : undefined;
		if (existingId && existingId.length > 128)
			throw new NshHostError("INVALID_ARGS", "Invalid annotation id");
		const idx = existingId ? list.findIndex((item) => item.id === existingId) : -1;
		let saved: LiteratureAnnotation;
		if (idx >= 0) {
			const cur = list[idx] as LiteratureAnnotation;
			const kind = input.kind !== undefined ? parseField(input.kind, KINDS, "kind") : cur.kind;
			const color = input.color !== undefined ? parseField(input.color, COLORS, "color") : cur.color;
			const page = input.page !== undefined ? parsePage(input.page) : cur.page;
			const quote = parseText(
				input.quote !== undefined ? input.quote : cur.quote,
				"quote",
				kind === "bookmark",
			);
			const nextNote = input.note !== undefined ? parseText(input.note, "note", true) || undefined : cur.note;
			const { note: _old, ...base } = cur;
			saved = { ...base, page, kind, color, quote, ...(nextNote ? { note: nextNote } : {}), updatedAt: now };
			list[idx] = saved;
		} else {
			if (list.length >= MAX_ANNOTATIONS_PER_PAPER)
				throw new NshHostError(
					"LIMIT_EXCEEDED",
					`Maximum ${MAX_ANNOTATIONS_PER_PAPER} annotations per paper reached`,
				);
			const kind = parseField(input.kind, KINDS, "kind");
			const color = parseField(input.color, COLORS, "color");
			const page = parsePage(input.page);
			const quote = parseText(input.quote ?? "", "quote", kind === "bookmark");
			const note = input.note !== undefined ? parseText(input.note, "note", true) : "";
			saved = {
				id: existingId ?? randomUUID(),
				paperId,
				page,
				kind,
				color,
				quote,
				...(note ? { note } : {}),
				createdAt: now,
				updatedAt: now,
			};
			list.push(saved);
		}
		await atomicWriteFile(safeTarget, `${JSON.stringify(list, null, 2)}\n`, { mode: 0o600 });
		return saved;
	});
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
		await atomicWriteFile(safeTarget, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
		return { deleted: true, id: annotationId };
	});
}

export async function removePaperAnnotations(
	ctx: Pick<NshHostContext, "agentDir">,
	paperId: string,
): Promise<void> {
	if (!paperId.trim() || paperId.includes("\0")) return;
	return withWriteLock(annotationFilePath(ctx, paperId), async () => {
		if (!existsSync(literatureAnnotationsDir(ctx))) return;
		await rm(await resolveSafeTarget(ctx, paperId, false), { force: true });
	});
}
