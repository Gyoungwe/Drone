import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { posix } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const MAX_ORIGINAL_CONTEXT_IMAGES = 9;
export const MAX_TURN_ORIGINAL_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_DERIVED_CROP_OBSERVATIONS = 3;
export const MAX_TURN_DERIVED_IMAGE_BYTES = 6 * 1024 * 1024;
export const MAX_TURN_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;
export const SMALL_IMAGE_SHORT_EDGE_PX = 600;
const MAX_JPEG_HEADER_SCAN_BYTES = 256 * 1024;
const MAX_JPEG_SEGMENTS = 1024;
const MAX_HEADER_B64_CHARS = Math.ceil(MAX_JPEG_HEADER_SCAN_BYTES / 3) * 4;
const MAX_TURN_ORIGINAL_IMAGE_MIB = Math.round(MAX_TURN_ORIGINAL_IMAGE_BYTES / (1024 * 1024));
const MAX_TURN_DERIVED_IMAGE_MIB = Math.round(MAX_TURN_DERIVED_IMAGE_BYTES / (1024 * 1024));
const MAX_TURN_TOTAL_IMAGE_MIB = Math.round(MAX_TURN_TOTAL_IMAGE_BYTES / (1024 * 1024));

export interface ImageDimensions {
	readonly width: number;
	readonly height: number;
}

export interface VisionTurnState {
	readonly seenHashes: Map<string, { dims?: ImageDimensions; path?: string }>;
	derivedCropCount: number;
	derivedCropBytes: number;
	originalContextImages: number;
	originalContextBytes: number;
	totalContextImages: number;
}

const PNG_HEADER = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const isIhdr = (b: Buffer) => b[12] === 0x49 && b[13] === 0x48 && b[14] === 0x44 && b[15] === 0x52;
const parseDimsFromB64 = (b64: string) =>
	parseImageDimensions(Buffer.from(b64.slice(0, MAX_HEADER_B64_CHARS), "base64"));

export function createVisionTurnState(): VisionTurnState {
	return {
		seenHashes: new Map(),
		derivedCropCount: 0,
		derivedCropBytes: 0,
		originalContextImages: 0,
		originalContextBytes: 0,
		totalContextImages: 0,
	};
}

/** Pure Node Buffer header parser for PNG (IHDR) and JPEG (SOF) dimensions; zero platform dependencies. */
export function parseImageDimensions(buf: Buffer): ImageDimensions | undefined {
	if (buf.length >= 24 && PNG_HEADER.every((b, i) => buf[i] === b) && isIhdr(buf)) {
		const width = buf.readUInt32BE(16);
		const height = buf.readUInt32BE(20);
		return width > 0 && height > 0 ? { width, height } : undefined;
	}
	if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
		const scanLimit = Math.min(buf.length, MAX_JPEG_HEADER_SCAN_BYTES);
		let offset = 2;
		let segments = 0;
		while (offset + 1 < scanLimit && segments < MAX_JPEG_SEGMENTS) {
			if (buf[offset] !== 0xff) break;
			while (offset < scanLimit && buf[offset] === 0xff) offset += 1;
			if (offset >= scanLimit) break;
			const marker = buf[offset] ?? 0;
			offset += 1;
			segments += 1;
			if (marker === 0x00 || marker === 0xd9 || marker === 0xda) break;
			if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
			if (offset + 2 > scanLimit) break;
			const segLen = buf.readUInt16BE(offset);
			if (segLen < 2 || offset + segLen > buf.length) break;
			const isSof =
				(marker >= 0xc0 && marker <= 0xc3) ||
				(marker >= 0xc5 && marker <= 0xc7) ||
				(marker >= 0xc9 && marker <= 0xcb) ||
				(marker >= 0xcd && marker <= 0xcf);
			if (isSof && segLen >= 7 && offset + 7 <= buf.length) {
				const height = buf.readUInt16BE(offset + 3);
				const width = buf.readUInt16BE(offset + 5);
				return width > 0 && height > 0 ? { width, height } : undefined;
			}
			offset += segLen;
		}
	}
	return undefined;
}

const DERIVED_CROP_NAME_RE =
	/(?:^|[/_.-])(?:crop|cropped|zoom|zoomed|upscale|upscaled|magnify|magnified|inset[_-]?zoom)(?:[/_.-]|\d|$)/iu;

const TRAVERSAL_TEMP_RE = /^(?:\.\.\/)+(?:private\/)?(?:tmp|var\/folders)(?:\/|$)/i;

function normalizePathSlashes(filePath: string): string {
	const replaced = filePath.replaceAll("\\", "/").trim();
	return replaced ? posix.normalize(replaced).toLowerCase() : "";
}

function canonicalTempAlias(norm: string): string {
	const unprefixed = TRAVERSAL_TEMP_RE.test(norm) ? `/${norm.replace(/^(?:\.\.\/)+/, "")}` : norm;
	return unprefixed.startsWith("/private/tmp/") || unprefixed.startsWith("/private/var/folders/")
		? unprefixed.slice("/private".length)
		: unprefixed;
}

function isSystemTempPath(filePath: string | undefined): boolean {
	if (!filePath) return false;
	const normLower = normalizePathSlashes(filePath);
	const sysTmpLower = normalizePathSlashes(tmpdir()).replace(/\/+$/u, "");
	return (
		normLower === "/tmp" ||
		normLower.startsWith("/tmp/") ||
		normLower === "/private/tmp" ||
		normLower.startsWith("/private/tmp/") ||
		normLower === "/var/folders" ||
		normLower.startsWith("/var/folders/") ||
		normLower === "/private/var/folders" ||
		normLower.startsWith("/private/var/folders/") ||
		(sysTmpLower.length > 0 && (normLower === sysTmpLower || normLower.startsWith(`${sysTmpLower}/`))) ||
		TRAVERSAL_TEMP_RE.test(normLower) ||
		/\/temp\//iu.test(normLower)
	);
}

function pathsAlign(attached: string, input: string): boolean {
	const a = canonicalTempAlias(normalizePathSlashes(attached));
	const b = canonicalTempAlias(normalizePathSlashes(input));
	if (!a || !b) return false;
	if (isSystemTempPath(attached) !== isSystemTempPath(input)) return false;
	if (a === b) return true;
	if (!b.startsWith("/") && a.endsWith(`/${b}`)) return true;
	if (!a.startsWith("/") && b.endsWith(`/${a}`)) return true;
	return false;
}

function isOrderedAttachedSubsequence(
	attached: readonly (string | undefined)[],
	inputs: readonly string[],
): boolean {
	if (inputs.length === 0) return false;
	let cursor = 0;
	for (const item of attached) {
		if (!item) return false;
		let found = -1;
		for (let i = cursor; i < inputs.length; i += 1) {
			const candidate = inputs[i];
			if (candidate && pathsAlign(item, candidate)) {
				found = i;
				break;
			}
		}
		if (found === -1) return false;
		cursor = found + 1;
	}
	return true;
}

function isDerivedCropImage(toolName: string, filePath: string | undefined): boolean {
	if (!filePath) return false;
	const isTemp = isSystemTempPath(filePath);
	const base = filePath.replaceAll("\\", "/").split("/").pop() ?? "";
	const matchesCropName = DERIVED_CROP_NAME_RE.test(base);
	if (toolName === "show_image") return isTemp && matchesCropName;
	return isTemp || matchesCropName;
}

function extractAttachedPaths(details: unknown): Array<string | undefined> {
	if (!details || typeof details !== "object") return [];
	const raw = (details as Record<string, unknown>).attachedPaths;
	if (!Array.isArray(raw)) return [];
	return raw.map((p) => (typeof p === "string" && p.trim().length > 0 ? p.trim() : undefined));
}

function extractPaths(input: unknown): string[] {
	if (!input || typeof input !== "object") return [];
	const rec = input as Record<string, unknown>;
	if (typeof rec.path === "string" && rec.path.trim()) return [rec.path.trim()];
	if (typeof rec.filePath === "string" && rec.filePath.trim()) return [rec.filePath.trim()];
	if (Array.isArray(rec.paths)) {
		return rec.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
	}
	return [];
}

function formatDims(dims?: ImageDimensions): string {
	return dims ? `${dims.width}×${dims.height}` : "unknown resolution";
}

type ContentBlock = { type: string; text?: string; data?: string; mimeType?: string };

export interface VisionBudgetDecision {
	readonly modified: boolean;
	readonly blockedDuplicate: boolean;
	readonly blockedCropBudget: boolean;
	readonly blockedOriginalBudget: boolean;
	readonly content?: ContentBlock[];
}

const UNCHANGED: VisionBudgetDecision = {
	modified: false,
	blockedDuplicate: false,
	blockedCropBudget: false,
	blockedOriginalBudget: false,
};
type BlockFlag = "blockedDuplicate" | "blockedCropBudget" | "blockedOriginalBudget";
type ImageEvalResult = VisionBudgetDecision & { readonly keep: boolean; readonly notice?: string };

function blockImage(reason: BlockFlag, notice: string): ImageEvalResult {
	return { ...UNCHANGED, keep: false, modified: true, [reason]: true, notice };
}

function evaluateImageBlock(
	state: VisionTurnState,
	toolName: string,
	blockData: string,
	imgPath: string | undefined,
	inputPathCount: number,
): ImageEvalResult {
	const hash = createHash("sha256").update(blockData).digest("hex");
	const dims = parseDimsFromB64(blockData);
	const existing = state.seenHashes.get(hash);
	if (existing) {
		return blockImage(
			"blockedDuplicate",
			`[Vision guard] Duplicate image skipped (${formatDims(existing.dims ?? dims)}): this image is already in the current turn's context. Repeatedly reading or upscaling/cropping will not add clarity — use text extraction/OCR if available, or ask the user for a higher-resolution source image.`,
		);
	}
	const isSmall = dims !== undefined && Math.min(dims.width, dims.height) <= SMALL_IMAGE_SHORT_EDGE_PX;
	const derived =
		isDerivedCropImage(toolName, imgPath) ||
		(toolName === "read" && state.totalContextImages > 0 && isSmall && inputPathCount <= 1);
	const imageBytes = Buffer.byteLength(blockData, "base64");
	const totalBytesAfter = state.originalContextBytes + state.derivedCropBytes + imageBytes;
	if (derived) {
		if (
			state.derivedCropCount + 1 > MAX_DERIVED_CROP_OBSERVATIONS ||
			state.derivedCropBytes + imageBytes > MAX_TURN_DERIVED_IMAGE_BYTES ||
			totalBytesAfter > MAX_TURN_TOTAL_IMAGE_BYTES
		) {
			return blockImage(
				"blockedCropBudget",
				`[Vision guard] Vision crop budget reached (${MAX_DERIVED_CROP_OBSERVATIONS} derived/cropped images / ${MAX_TURN_DERIVED_IMAGE_MIB} MiB derived / ${MAX_TURN_TOTAL_IMAGE_MIB} MiB total this turn; ${formatDims(dims)}). Image bytes were not re-injected. Stop cropping/zooming and do not guess unreadable text — answer from available evidence, use OCR if available, or ask the user for a clearer original image.`,
			);
		}
		state.derivedCropCount += 1;
		state.derivedCropBytes += imageBytes;
	} else {
		if (
			state.originalContextImages + 1 > MAX_ORIGINAL_CONTEXT_IMAGES ||
			state.originalContextBytes + imageBytes > MAX_TURN_ORIGINAL_IMAGE_BYTES ||
			totalBytesAfter > MAX_TURN_TOTAL_IMAGE_BYTES
		) {
			return blockImage(
				"blockedOriginalBudget",
				`[Vision guard] Turn image context budget reached (${MAX_ORIGINAL_CONTEXT_IMAGES} original images / ${MAX_TURN_ORIGINAL_IMAGE_MIB} MiB this turn; ${MAX_TURN_TOTAL_IMAGE_MIB} MiB total cap; ${formatDims(dims)}). Image bytes were not injected. Summarize from the images already in context or continue in a follow-up turn.`,
			);
		}
		state.originalContextImages += 1;
		state.originalContextBytes += imageBytes;
	}
	state.seenHashes.set(hash, { dims, path: imgPath });
	state.totalContextImages += 1;
	if (!isSmall || !dims) return { ...UNCHANGED, keep: true };
	return {
		...UNCHANGED,
		keep: true,
		modified: true,
		notice: `[Vision note] Image resolution is ${formatDims(dims)}. Upscaling or cropping does not increase legibility; if small text is unreadable, use OCR or request a clearer source image.`,
	};
}

/** Evaluates `read` / `show_image` tool results against decoupled original (9 / 16 MiB) and derived crop (3) budgets. */
export function evaluateVisionToolResult(
	state: VisionTurnState,
	event: { toolName: string; input: unknown; details?: unknown; content: readonly ContentBlock[] },
): VisionBudgetDecision {
	if (event.toolName !== "read" && event.toolName !== "show_image") return UNCHANGED;
	const imageCount = event.content.filter((b) => b.type === "image" && typeof b.data === "string").length;
	if (imageCount === 0) return UNCHANGED;
	const paths = extractPaths(event.input);
	const rawAttached = event.toolName === "show_image" ? extractAttachedPaths(event.details) : [];
	const attachedPaths =
		rawAttached.length === imageCount && isOrderedAttachedSubsequence(rawAttached, paths) ? rawAttached : [];
	const nextContent: ContentBlock[] = [];
	const notices: string[] = [];
	let imageIdx = 0;
	let flags = { ...UNCHANGED };
	for (const block of event.content) {
		if (block.type !== "image" || typeof block.data !== "string") {
			nextContent.push(block);
			continue;
		}
		const imgPath = attachedPaths[imageIdx] ?? paths[imageIdx] ?? paths[0];
		imageIdx += 1;
		const res = evaluateImageBlock(state, event.toolName, block.data, imgPath, paths.length);
		flags = {
			modified: flags.modified || res.modified,
			blockedDuplicate: flags.blockedDuplicate || res.blockedDuplicate,
			blockedCropBudget: flags.blockedCropBudget || res.blockedCropBudget,
			blockedOriginalBudget: flags.blockedOriginalBudget || res.blockedOriginalBudget,
		};
		if (res.keep) nextContent.push(block);
		if (res.notice) notices.push(res.notice);
	}
	if (!flags.modified) return UNCHANGED;
	for (const notice of notices) nextContent.push({ type: "text", text: notice });
	return { ...flags, content: nextContent };
}

/** Registers the per-turn vision hard-budget guard (`read` and `show_image`). */
export function registerVisionBudgetGuard(pi: ExtensionAPI): void {
	let state = createVisionTurnState();
	const reset = () => {
		state = createVisionTurnState();
	};
	pi.on("session_start", reset);
	pi.on("session_tree", reset);
	pi.on("session_shutdown", reset);
	pi.on("before_agent_start", (event) => {
		if (event.messageType === "user") reset();
	});
	pi.on("tool_result", (event) => {
		const decision = evaluateVisionToolResult(state, {
			toolName: event.toolName,
			input: event.input,
			details: event.details,
			content: (event.content ?? []) as readonly ContentBlock[],
		});
		if (!decision.modified || !decision.content) return undefined;
		return { content: decision.content as typeof event.content };
	});
}
