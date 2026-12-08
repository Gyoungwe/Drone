import { realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import { getAgentDir } from "../session-engine/engine";
import { droneDir } from "../storage/drone-dir";
import type { EventBus } from "./host-events";

export const PDF_RENDER_TOPIC = "pi-research:render-pdf-pages";
export const PDF_RENDER_BRAND = Symbol.for("@gyoungwe/pi-research/render-pdf-pages@1");

export const PDF_RENDER_MAX_PAGES = 4;
export const PDF_RENDER_MIN_DPI = 72;
export const PDF_RENDER_MAX_DPI = 220;
export const PDF_RENDER_DEFAULT_DPI = 150;
export const PDF_RENDER_MIN_EDGE_PX = 512;
export const PDF_RENDER_MAX_EDGE_PX = 2048;
export const PDF_RENDER_DEFAULT_EDGE_PX = 1568;
export const PDF_RENDER_MIN_QUALITY = 0.5;
export const PDF_RENDER_MAX_QUALITY = 0.95;
export const PDF_RENDER_DEFAULT_QUALITY = 0.85;
export const PDF_RENDER_MAX_PAGE_BYTES = 4 * 1024 * 1024;
export const PDF_RENDER_MAX_TOTAL_BYTES = 12 * 1024 * 1024;
export const PDF_RENDER_MAX_INPUT_BYTES = 100 * 1024 * 1024;
export const PDF_RENDER_TIMEOUT_MS = 25_000;

export interface PdfPageRenderRequest {
	readonly v: 1;
	readonly path: string;
	readonly pages: readonly number[];
	readonly dpi: number;
	readonly maxEdgePx: number;
	readonly format: "jpeg" | "png";
	readonly quality: number;
	reply(result: unknown): void;
}

export interface RenderedPdfPageImage {
	readonly page: number;
	readonly mimeType: "image/jpeg" | "image/png";
	readonly data: string;
	readonly width: number;
	readonly height: number;
	readonly bytes: number;
}

export interface PdfPageRenderReply {
	readonly v: 1;
	readonly [PDF_RENDER_BRAND]: true;
	readonly ok: boolean;
	readonly totalPages?: number;
	readonly pages?: readonly RenderedPdfPageImage[];
	readonly error?: string;
}

export interface PdfPageRenderParams {
	readonly path: string;
	readonly pages: readonly number[];
	readonly dpi: number;
	readonly maxEdgePx: number;
	readonly format: "jpeg" | "png";
	readonly quality: number;
	readonly timeoutMs: number;
}

export interface PdfPageRenderOutput {
	readonly totalPages: number;
	readonly pages: readonly RenderedPdfPageImage[];
}

export type PdfPageRenderer = (params: PdfPageRenderParams) => Promise<PdfPageRenderOutput>;

export interface PdfRenderBridgeOptions {
	readonly renderPdfPages: PdfPageRenderer;
	readonly allowedRoots?: (sessionCwd: string) => readonly string[];
	readonly agentDir?: () => string;
	readonly timeoutMs?: number;
}

type RawPayload = Record<string, unknown>;

function makeErrorReply(error: string): PdfPageRenderReply {
	return { v: 1, [PDF_RENDER_BRAND]: true, ok: false, error };
}

function isInsideRoot(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function resolveExistingRealpath(dir: string): Promise<string | null> {
	const trimmed = dir.trim();
	if (!trimmed || trimmed.includes("\0")) return null;
	try {
		return await realpath(trimmed);
	} catch {
		return null;
	}
}

async function isSensitivePath(realPath: string, agentDir: string): Promise<boolean> {
	const home = homedir();
	const forbiddenDirs = ["/etc", "/private/etc", join(home, ".ssh")];
	for (const dir of forbiddenDirs) {
		const resolved = await resolveExistingRealpath(dir);
		if (resolved && (realPath === resolved || isInsideRoot(resolved, realPath))) return true;
	}
	const authFile = join(agentDir, "auth.json");
	const resolvedAuth = await resolveExistingRealpath(authFile);
	if (resolvedAuth && realPath === resolvedAuth) return true;
	return false;
}

function collectCandidateRoots(sessionCwd: string, agentDir: string, extra?: readonly string[]): string[] {
	const roots: string[] = [];
	if (sessionCwd.trim()) roots.push(sessionCwd);
	const vault = process.env.DRONE_KNOWLEDGE_DIR?.trim();
	if (vault) roots.push(vault);
	roots.push(droneDir(agentDir));
	const temp = tmpdir();
	roots.push(join(temp, "pi-research"), join(temp, "pi-evidence"), join(temp, "drone-evidence"));
	if (extra) {
		for (const root of extra) {
			if (root.trim()) roots.push(root);
		}
	}
	return roots;
}

async function validatePdfPath(
	rawPath: unknown,
	sessionCwd: string,
	options: PdfRenderBridgeOptions,
): Promise<{ ok: true; realPath: string } | { ok: false; error: string }> {
	if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0") || !isAbsolute(rawPath)) {
		return { ok: false, error: "PDF path must be a non-empty absolute path without NUL bytes" };
	}
	let realPath: string;
	try {
		realPath = await realpath(rawPath);
	} catch {
		return { ok: false, error: "PDF file does not exist or cannot be resolved" };
	}
	if (extname(realPath).toLowerCase() !== ".pdf") {
		return { ok: false, error: "Only .pdf files can be rendered" };
	}
	const agentDir = options.agentDir ? options.agentDir() : getAgentDir();
	if (await isSensitivePath(realPath, agentDir)) {
		return { ok: false, error: "PDF path is in a forbidden sensitive directory" };
	}
	const candidates = collectCandidateRoots(sessionCwd, agentDir, options.allowedRoots?.(sessionCwd));
	const resolvedRoots = (await Promise.all(candidates.map(resolveExistingRealpath))).filter(
		(root): root is string => root !== null,
	);
	if (!resolvedRoots.some((root) => isInsideRoot(root, realPath))) {
		return { ok: false, error: "PDF path is outside allowed directories" };
	}
	try {
		const info = await stat(realPath);
		if (!info.isFile()) return { ok: false, error: "PDF path must refer to a regular file" };
		if (info.size <= 0) return { ok: false, error: "PDF file is empty" };
		if (info.size > PDF_RENDER_MAX_INPUT_BYTES) {
			return { ok: false, error: "PDF file exceeds 100 MiB size limit" };
		}
	} catch {
		return { ok: false, error: "Unable to stat PDF file" };
	}
	return { ok: true, realPath };
}

function validateRenderParams(
	raw: RawPayload,
): { ok: true; value: Omit<PdfPageRenderParams, "path" | "timeoutMs"> } | { ok: false; error: string } {
	if (!Array.isArray(raw.pages) || raw.pages.length === 0 || raw.pages.length > PDF_RENDER_MAX_PAGES) {
		return { ok: false, error: `pages must contain 1..${PDF_RENDER_MAX_PAGES} positive integers` };
	}
	const seen = new Set<number>();
	const pages: number[] = [];
	for (const entry of raw.pages) {
		if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 1) {
			return { ok: false, error: "Each page number must be a positive integer" };
		}
		if (!seen.has(entry)) {
			seen.add(entry);
			pages.push(entry);
		}
	}
	const dpi = raw.dpi === undefined ? PDF_RENDER_DEFAULT_DPI : raw.dpi;
	if (
		typeof dpi !== "number" ||
		!Number.isFinite(dpi) ||
		dpi < PDF_RENDER_MIN_DPI ||
		dpi > PDF_RENDER_MAX_DPI
	) {
		return { ok: false, error: `dpi must be within ${PDF_RENDER_MIN_DPI}..${PDF_RENDER_MAX_DPI}` };
	}
	const maxEdgePx = raw.maxEdgePx === undefined ? PDF_RENDER_DEFAULT_EDGE_PX : raw.maxEdgePx;
	if (
		typeof maxEdgePx !== "number" ||
		!Number.isFinite(maxEdgePx) ||
		maxEdgePx < PDF_RENDER_MIN_EDGE_PX ||
		maxEdgePx > PDF_RENDER_MAX_EDGE_PX
	) {
		return {
			ok: false,
			error: `maxEdgePx must be within ${PDF_RENDER_MIN_EDGE_PX}..${PDF_RENDER_MAX_EDGE_PX}`,
		};
	}
	const format = raw.format === undefined ? "jpeg" : raw.format;
	if (format !== "jpeg" && format !== "png") {
		return { ok: false, error: 'format must be "jpeg" or "png"' };
	}
	const quality = raw.quality === undefined ? PDF_RENDER_DEFAULT_QUALITY : raw.quality;
	if (
		typeof quality !== "number" ||
		!Number.isFinite(quality) ||
		quality < PDF_RENDER_MIN_QUALITY ||
		quality > PDF_RENDER_MAX_QUALITY
	) {
		return {
			ok: false,
			error: `quality must be within ${PDF_RENDER_MIN_QUALITY}..${PDF_RENDER_MAX_QUALITY}`,
		};
	}
	return { ok: true, value: { pages, dpi, maxEdgePx, format, quality } };
}

function verifyRenderedOutput(output: PdfPageRenderOutput): PdfPageRenderReply {
	if (!Number.isInteger(output.totalPages) || output.totalPages < 1) {
		return makeErrorReply("Renderer returned invalid totalPages");
	}
	if (
		!Array.isArray(output.pages) ||
		output.pages.length === 0 ||
		output.pages.length > PDF_RENDER_MAX_PAGES
	) {
		return makeErrorReply("Renderer returned invalid pages array");
	}
	let totalBytes = 0;
	const verified: RenderedPdfPageImage[] = [];
	for (const img of output.pages) {
		if (
			!Number.isInteger(img.page) ||
			img.page < 1 ||
			(img.mimeType !== "image/jpeg" && img.mimeType !== "image/png") ||
			typeof img.data !== "string" ||
			img.data.length === 0 ||
			img.data.startsWith("data:") ||
			!Number.isInteger(img.width) ||
			img.width < 1 ||
			!Number.isInteger(img.height) ||
			img.height < 1
		) {
			return makeErrorReply("Renderer returned malformed page image");
		}
		const decodedBytes = Buffer.byteLength(img.data, "base64");
		const reportedBytes = Number.isFinite(img.bytes) && img.bytes > 0 ? img.bytes : decodedBytes;
		const effectiveBytes = Math.max(decodedBytes, reportedBytes);
		if (effectiveBytes > PDF_RENDER_MAX_PAGE_BYTES) {
			return makeErrorReply("Rendered PDF page exceeds 4 MiB limit");
		}
		totalBytes += effectiveBytes;
		if (totalBytes > PDF_RENDER_MAX_TOTAL_BYTES) {
			return makeErrorReply("Rendered PDF pages exceed 12 MiB total limit");
		}
		verified.push({
			page: img.page,
			mimeType: img.mimeType,
			data: img.data,
			width: img.width,
			height: img.height,
			bytes: decodedBytes,
		});
	}
	return {
		v: 1,
		[PDF_RENDER_BRAND]: true,
		ok: true,
		totalPages: output.totalPages,
		pages: verified,
	};
}

async function runWithTimeout<T>(task: Promise<T>, timeoutMs: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(`PDF render timed out after ${timeoutMs}ms`)), timeoutMs);
	});
	try {
		return await Promise.race([task, timeout]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

async function handlePdfRenderRequest(
	raw: RawPayload,
	sessionCwd: string,
	options: PdfRenderBridgeOptions,
): Promise<PdfPageRenderReply> {
	const validatedParams = validateRenderParams(raw);
	if (!validatedParams.ok) return makeErrorReply(validatedParams.error);
	const validatedPath = await validatePdfPath(raw.path, sessionCwd, options);
	if (!validatedPath.ok) return makeErrorReply(validatedPath.error);
	const timeoutMs = Math.min(
		PDF_RENDER_TIMEOUT_MS,
		Math.max(1_000, options.timeoutMs ?? PDF_RENDER_TIMEOUT_MS),
	);
	try {
		const output = await runWithTimeout(
			options.renderPdfPages({
				path: validatedPath.realPath,
				...validatedParams.value,
				timeoutMs,
			}),
			timeoutMs,
		);
		return verifyRenderedOutput(output);
	} catch (error: unknown) {
		return makeErrorReply(error instanceof Error ? error.message : String(error));
	}
}

/**
 * Attaches the host-side `pi-research:render-pdf-pages` (v1) event bus listener.
 * Only call when a host PDF renderer is available; omitting it lets `pi-research` fall back to CLI tools.
 */
export function attachPdfRenderBridge(
	bus: EventBus,
	sessionCwd: string,
	options: PdfRenderBridgeOptions,
): () => void {
	return bus.on(PDF_RENDER_TOPIC, (raw) => {
		if (raw === null || typeof raw !== "object") return;
		const payload = raw as RawPayload;
		if (payload.v !== 1 || typeof payload.reply !== "function") return;
		const reply = payload.reply as (result: unknown) => void;
		reply(handlePdfRenderRequest(payload, sessionCwd, options));
	});
}
