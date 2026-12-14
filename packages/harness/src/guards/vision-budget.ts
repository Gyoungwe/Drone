import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const MAX_DERIVED_CROP_OBSERVATIONS = 3;
export const SMALL_IMAGE_SHORT_EDGE_PX = 600;
const MAX_JPEG_HEADER_SCAN_BYTES = 256 * 1024;
const MAX_JPEG_SEGMENTS = 1024;
const MAX_HEADER_B64_CHARS = Math.ceil(MAX_JPEG_HEADER_SCAN_BYTES / 3) * 4;

export interface ImageDimensions {
	readonly width: number;
	readonly height: number;
}

export interface VisionTurnState {
	readonly seenHashes: Map<string, { dims?: ImageDimensions; path?: string }>;
	derivedCropCount: number;
	totalContextImages: number;
}

export function createVisionTurnState(): VisionTurnState {
	return {
		seenHashes: new Map(),
		derivedCropCount: 0,
		totalContextImages: 0,
	};
}

/** Pure Node Buffer header parser for PNG (IHDR) and JPEG (SOF) dimensions; zero platform dependencies. */
export function parseImageDimensions(buf: Buffer): ImageDimensions | undefined {
	if (
		buf.length >= 24 &&
		buf[0] === 0x89 &&
		buf[1] === 0x50 &&
		buf[2] === 0x4e &&
		buf[3] === 0x47 &&
		buf[4] === 0x0d &&
		buf[5] === 0x0a &&
		buf[6] === 0x1a &&
		buf[7] === 0x0a &&
		buf[12] === 0x49 &&
		buf[13] === 0x48 &&
		buf[14] === 0x44 &&
		buf[15] === 0x52
	) {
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

const DERIVED_NAME_RE =
	/(?:^|[/_.-])(?:crop|tile|zoom|slice|quad|strip|upscale|magnify|roi|patch|zoomed|cropped|t\d+)(?:[/_.-]|\d|$)/iu;

function isTempOrDerivedPath(filePath: string | undefined): boolean {
	if (!filePath) return false;
	const norm = filePath.replaceAll("\\", "/");
	const normLower = norm.toLowerCase();
	const sysTmpLower = tmpdir().replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
	if (
		normLower.startsWith("/tmp/") ||
		normLower.startsWith("/private/tmp/") ||
		normLower.startsWith("/var/folders/") ||
		normLower.startsWith("/private/var/folders/") ||
		(sysTmpLower && normLower.startsWith(`${sysTmpLower}/`)) ||
		/\/temp\//iu.test(norm)
	) {
		return true;
	}
	const base = norm.split("/").pop() ?? "";
	return DERIVED_NAME_RE.test(base);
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
	readonly content?: ContentBlock[];
}

/**
 * Evaluates a `read` / `show_image` tool result against the per-turn vision budget.
 * - Blocks duplicate image content hashes within the same turn (no byte re-injection).
 * - Hard-stops derived/temp crop loops after `MAX_DERIVED_CROP_OBSERVATIONS` (3) context injections.
 * - Leaves UI-only calls (no image blocks in content) and distinct multi-image galleries untouched.
 */
export function evaluateVisionToolResult(
	state: VisionTurnState,
	event: { toolName: string; input: unknown; content: readonly ContentBlock[] },
): VisionBudgetDecision {
	if (event.toolName !== "read" && event.toolName !== "show_image") {
		return { modified: false, blockedDuplicate: false, blockedCropBudget: false };
	}
	const hasImages = event.content.some((block) => block.type === "image" && typeof block.data === "string");
	if (!hasImages) {
		return { modified: false, blockedDuplicate: false, blockedCropBudget: false };
	}

	const paths = extractPaths(event.input);
	const nextContent: ContentBlock[] = [];
	const notices: string[] = [];
	let imageIdx = 0;
	let modified = false;
	let blockedDuplicate = false;
	let blockedCropBudget = false;

	for (const block of event.content) {
		if (block.type !== "image" || typeof block.data !== "string") {
			nextContent.push(block);
			continue;
		}
		const imgPath = paths[imageIdx] ?? paths[0];
		imageIdx += 1;
		const hash = createHash("sha256").update(block.data).digest("hex");
		const headerSlice =
			block.data.length > MAX_HEADER_B64_CHARS ? block.data.slice(0, MAX_HEADER_B64_CHARS) : block.data;
		const dims = parseImageDimensions(Buffer.from(headerSlice, "base64"));

		const existing = state.seenHashes.get(hash);
		if (existing) {
			modified = true;
			blockedDuplicate = true;
			notices.push(
				`[Vision guard] Duplicate image skipped (${formatDims(existing.dims ?? dims)}): this image is already in the current turn's context. Repeatedly reading or upscaling/cropping will not add clarity — use text extraction/OCR if available, or ask the user for a higher-resolution source image.`,
			);
			continue;
		}

		const isSmall = dims !== undefined && Math.min(dims.width, dims.height) <= SMALL_IMAGE_SHORT_EDGE_PX;
		const derived = isTempOrDerivedPath(imgPath);
		if (derived || (state.totalContextImages > 0 && isSmall && paths.length <= 1)) {
			state.derivedCropCount += 1;
			if (state.derivedCropCount > MAX_DERIVED_CROP_OBSERVATIONS) {
				modified = true;
				blockedCropBudget = true;
				notices.push(
					`[Vision guard] Vision crop budget reached (${MAX_DERIVED_CROP_OBSERVATIONS} derived/cropped images this turn; ${formatDims(dims)}). Image bytes were not re-injected. Stop cropping/zooming and do not guess unreadable text — answer from available evidence, use OCR if available, or ask the user for a clearer original image.`,
				);
				continue;
			}
		}

		state.seenHashes.set(hash, { dims, path: imgPath });
		state.totalContextImages += 1;
		nextContent.push(block);
		if (isSmall && dims) {
			modified = true;
			notices.push(
				`[Vision note] Image resolution is ${formatDims(dims)}. Upscaling or cropping does not increase legibility; if small text is unreadable, use OCR or request a clearer source image.`,
			);
		}
	}

	if (!modified) {
		return { modified: false, blockedDuplicate: false, blockedCropBudget: false };
	}
	for (const notice of notices) {
		nextContent.push({ type: "text", text: notice });
	}
	return { modified: true, blockedDuplicate, blockedCropBudget, content: nextContent };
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
			content: (event.content ?? []) as readonly ContentBlock[],
		});
		if (!decision.modified || !decision.content) return undefined;
		return { content: decision.content as typeof event.content };
	});
}
