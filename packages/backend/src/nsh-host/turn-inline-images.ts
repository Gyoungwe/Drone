import { realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import type { SessionEvent, SessionMessage } from "@drone/shared";
import type { ChatInlineImage, ChatMessage, DroneEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { BridgeTraceEvent } from "./events-bridge-heartbeat";
import { asRec, parsePayloadJson, stripBoardControlChars } from "./handlers/research-plans-board-project";
import {
	isChildWakeupMarker,
	isReceiptMarker,
	sanitizeReceiptText,
	WAKEUP_USER_MESSAGE_RE,
} from "./receipt-projection";

export const SHOW_IMAGE_TOOL_NAME = "show_image" as const;
const MAX_TURN_IMAGES = 24;
const MAX_PATH_CHARS = 1024;
const UNSAFE_PATH_RE = /[\0\r\n\t\p{Cf}]/u;

const EXT_TO_MIME = new Map<string, string>([
	["png", "image/png"],
	["jpg", "image/jpeg"],
	["jpeg", "image/jpeg"],
	["webp", "image/webp"],
	["gif", "image/gif"],
	["svg", "image/svg+xml"],
	["avif", "image/avif"],
	["tif", "image/tiff"],
	["tiff", "image/tiff"],
	["bmp", "image/bmp"],
]);

function isSafePathString(raw: unknown): raw is string {
	if (typeof raw !== "string") return false;
	const t = raw.trim();
	return Boolean(
		t &&
			t.length <= MAX_PATH_CHARS &&
			!UNSAFE_PATH_RE.test(t) &&
			stripBoardControlChars(t) === t &&
			(isAbsolute(t) || !t.split(/[\\/]/).includes("..")),
	);
}

const realpathFallback = (p: string) => {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
};

const existsRegularFileSafe = (filePath: string): boolean | undefined => {
	if (!isAbsolute(filePath)) return undefined;
	try {
		return statSync(filePath).isFile();
	} catch {
		return false;
	}
};

function toPosixRelative(filePath: string, cwd?: string): string | undefined {
	if (!cwd || !isAbsolute(cwd) || !isAbsolute(filePath)) return undefined;
	const realRel = relative(realpathFallback(resolve(cwd)), realpathFallback(resolve(filePath)));
	if (realRel && !realRel.startsWith("..") && !isAbsolute(realRel)) return realRel.replaceAll("\\", "/");
	const lexRel = relative(resolve(cwd), resolve(filePath));
	return lexRel && !lexRel.startsWith("..") && !isAbsolute(lexRel) ? lexRel.replaceAll("\\", "/") : undefined;
}

function canonicalImageKey(filePath: string, cwd?: string): string {
	const resolved = isAbsolute(filePath) ? resolve(filePath) : cwd ? resolve(cwd, filePath) : filePath;
	const key = isAbsolute(resolved)
		? realpathFallback(resolved).replaceAll("\\", "/")
		: resolved.replaceAll("\\", "/").replace(/^\.\//, "");
	return process.platform === "win32" ? key.toLowerCase() : key;
}

function inferImageMime(filePath: string, rawMime?: unknown): string | undefined {
	if (typeof rawMime === "string" && rawMime.trim().toLowerCase().startsWith("image/")) {
		return rawMime.trim().toLowerCase();
	}
	const ext = extname(filePath).replace(/^\./, "").toLowerCase();
	return ext ? EXT_TO_MIME.get(ext) : undefined;
}

function buildInlineImage(
	rawPath: string,
	options: {
		readonly cwd?: string;
		readonly mimeType?: unknown;
		readonly title?: unknown;
		readonly source: ChatInlineImage["source"];
		readonly toolCallId?: string;
	},
): ChatInlineImage | undefined {
	if (!isSafePathString(rawPath)) return undefined;
	const trimmed = rawPath.trim();
	const absPath = isAbsolute(trimmed)
		? resolve(trimmed)
		: options.cwd && isAbsolute(options.cwd)
			? resolve(options.cwd, trimmed)
			: trimmed;
	const relativePath = !isAbsolute(trimmed)
		? trimmed.replaceAll("\\", "/").replace(/^\.\//, "")
		: toPosixRelative(absPath, options.cwd);
	const mimeType = inferImageMime(absPath, options.mimeType);
	const exists = existsRegularFileSafe(absPath);
	const title = sanitizeReceiptText(options.title, 120) ?? (basename(absPath) || trimmed);
	return {
		path: absPath,
		...(relativePath ? { relativePath } : {}),
		...(title ? { title } : {}),
		...(mimeType ? { mimeType } : {}),
		source: options.source,
		...(exists !== undefined ? { exists } : {}),
		...(options.toolCallId ? { toolCallId: options.toolCallId } : {}),
	};
}

function readStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function readImageMimeList(detailsRec: Record<string, unknown> | undefined): (string | undefined)[] {
	if (!detailsRec) return [];
	if (Array.isArray(detailsRec.images)) {
		return detailsRec.images.map((item) => {
			const rec = asRec(item);
			return typeof rec?.mimeType === "string" ? rec.mimeType : undefined;
		});
	}
	const single = asRec(detailsRec.image);
	return typeof single?.mimeType === "string" ? [single.mimeType] : [];
}

/** Extracts lightweight `ChatInlineImage` items from `show_image` tool details / args (never base64). */
export function extractShowImageEntries(
	details: unknown,
	args?: unknown,
	options?: { readonly cwd?: string; readonly toolCallId?: string },
): ChatInlineImage[] {
	const dRec = asRec(details);
	const aRec = asRec(args) ?? parsePayloadJson(args);
	const mimes = readImageMimeList(dRec ?? undefined);
	let rawPaths = dRec ? readStringArray(dRec.attachedPaths) : [];
	if (!rawPaths.length && dRec) rawPaths = readStringArray(dRec.paths);
	if (!rawPaths.length && typeof dRec?.path === "string" && dRec.path.trim()) rawPaths = [dRec.path];
	if (!rawPaths.length && aRec) rawPaths = readStringArray(aRec.paths);
	if (!rawPaths.length && typeof aRec?.path === "string" && aRec.path.trim()) rawPaths = [aRec.path];
	if (!rawPaths.length) return [];
	const titles = readStringArray(aRec?.titles);
	const singleTitle = rawPaths.length === 1 && typeof aRec?.title === "string" ? aRec.title : undefined;
	const entries = rawPaths.flatMap((rawPath, i) => {
		const item = buildInlineImage(rawPath, {
			cwd: options?.cwd,
			mimeType: mimes[i],
			title: titles[i] ?? singleTitle,
			source: "show_image",
			toolCallId: options?.toolCallId,
		});
		return item ? [item] : [];
	});
	return mergeTurnInlineImages(entries, options?.cwd);
}

/** Deduplicates inline images per turn while preserving order. */
export function mergeTurnInlineImages(entries: readonly ChatInlineImage[], cwd?: string): ChatInlineImage[] {
	if (entries.length === 0) return [];
	const seen = new Set<string>();
	const seenRel = new Set<string>();
	const out: ChatInlineImage[] = [];
	for (const item of entries) {
		const key = canonicalImageKey(item.path, cwd);
		const relKey = item.relativePath?.replaceAll("\\", "/").replace(/^\.\//, "");
		if (seen.has(key) || (relKey && seenRel.has(relKey))) continue;
		seen.add(key);
		if (relKey) seenRel.add(relKey);
		out.push(item);
		if (out.length >= MAX_TURN_IMAGES) break;
	}
	return out;
}

/** Formats `show_image` tool args for process trace detail (supports single `path` and array `paths`). */
export function formatShowImageSummary(
	record: Record<string, unknown>,
	cleanInline: (raw: string, maxLen?: number) => string | undefined,
): string | undefined {
	const paths = readStringArray(record.paths);
	if (paths.length === 0 && typeof record.path === "string" && record.path.trim()) {
		paths.push(record.path.trim());
	}
	if (paths.length === 0) return undefined;
	const first = cleanInline(basename(paths[0] ?? "") || (paths[0] ?? ""), 80);
	if (!first) return undefined;
	return paths.length === 1 ? first : cleanInline(`${first} 等 ${paths.length} 张`, 220);
}

function extractRoleImageMessage(
	message: Extract<SessionMessage, { role: "image" }>,
	cwd?: string,
): ChatInlineImage[] {
	const paths = Array.isArray(message.paths) ? message.paths : [];
	return paths.flatMap((rawPath, i) => {
		const item = buildInlineImage(rawPath, {
			cwd,
			mimeType: message.images?.[i]?.mimeType,
			source: "show_image",
		});
		return item ? [item] : [];
	});
}

function collectTurnImages(raw: readonly SessionMessage[], cwd?: string): Map<number, ChatInlineImage[]> {
	const byTurn = new Map<number, ChatInlineImage[]>();
	let turn = 0;
	for (const m of raw) {
		if (isReceiptMarker(m) || isChildWakeupMarker(m)) continue;
		if (m.role === "user") {
			if (!WAKEUP_USER_MESSAGE_RE.test(m.text.trimStart())) turn += 1;
			continue;
		}
		if (m.role === "image") {
			const extracted = extractRoleImageMessage(m, cwd);
			if (extracted.length > 0) byTurn.set(turn, [...(byTurn.get(turn) ?? []), ...extracted]);
			continue;
		}
		if (m.role !== "assistant") continue;
		for (const tool of m.tools ?? []) {
			if (tool.name !== SHOW_IMAGE_TOOL_NAME || tool.isError) continue;
			const extracted = extractShowImageEntries(tool.details, tool.args, { cwd, toolCallId: tool.id });
			if (extracted.length > 0) byTurn.set(turn, [...(byTurn.get(turn) ?? []), ...extracted]);
		}
	}
	return byTurn;
}

/** Projects each turn's deduplicated `show_image` / `role: "image"` items onto its assistant message. */
export function attachTurnInlineImages(
	rows: ChatMessage[],
	raw: readonly SessionMessage[],
	cwd?: string,
): ChatMessage[] {
	if (rows.length === 0) return rows;
	const imagesByTurn = collectTurnImages(raw, cwd);
	if (imagesByTurn.size === 0) return rows;
	const out = [...rows];
	let turn = 0;
	let lastVisibleIdx = -1;
	let lastAssistantIdx = -1;
	const flushTurn = (turnIndex: number) => {
		const idx = lastVisibleIdx >= 0 ? lastVisibleIdx : lastAssistantIdx;
		const turnImages = imagesByTurn.get(turnIndex);
		if (idx >= 0 && out[idx] && turnImages?.length) {
			const merged = mergeTurnInlineImages([...(out[idx].images ?? []), ...turnImages], cwd);
			if (merged.length > 0) out[idx] = { ...out[idx], images: merged };
		}
		lastVisibleIdx = -1;
		lastAssistantIdx = -1;
	};
	for (let i = 0; i < out.length; i += 1) {
		const row = out[i];
		if (!row) continue;
		if (row.role === "user") {
			flushTurn(turn);
			turn += 1;
			continue;
		}
		if (row.role !== "assistant") continue;
		lastAssistantIdx = i;
		if (!row.subagentHandoff || row.content.trim().length > 0) lastVisibleIdx = i;
	}
	flushTurn(turn);
	return out;
}

function isNonWakeupUserMessage(message: unknown): boolean {
	const rec = asRec(message);
	if (rec?.role !== "user") return false;
	const { content } = rec;
	const text =
		typeof content === "string"
			? content
			: Array.isArray(content)
				? content.map((b) => (asRec(b)?.type === "text" ? String(asRec(b)?.text ?? "") : "")).join("")
				: "";
	return !text || !WAKEUP_USER_MESSAGE_RE.test(text.trimStart());
}

/** Resolves a live session's cwd synchronously from a `SessionService`-like handle, if available. */
export function resolveLiveSessionCwd(sessions: unknown, sessionId: string): string | undefined {
	const registry = (sessions as { registry?: { get?: (id: string) => { cwd?: string } | undefined } } | null)
		?.registry;
	const cwd = registry?.get?.(sessionId)?.cwd;
	return typeof cwd === "string" && cwd.trim() ? cwd : undefined;
}

/** Tracks live per-session `show_image` items for streaming projection onto `stream_delta.images`. */
export class TurnInlineImagesTracker {
	private readonly bySession = new Map<string, ChatInlineImage[]>();

	clear(sessionId: string): void {
		this.bySession.delete(sessionId);
	}

	snapshot(sessionId: string, cwd?: string): ChatInlineImage[] {
		const entries = this.bySession.get(sessionId);
		return entries?.length ? mergeTurnInlineImages(entries, cwd) : [];
	}

	attachTerminal(delta: BridgeTraceEvent, sessionId: string, cwd?: string): BridgeTraceEvent {
		if (delta.type !== "stream_delta") return delta;
		const images = this.snapshot(sessionId, cwd);
		return images.length ? { ...delta, images } : delta;
	}

	observe(
		sessionId: string,
		event: SessionEvent,
		cachedArgs: unknown,
		messageId: string,
		cwd?: string,
	): DroneEvent | null {
		if (event.type === "message_start" && isNonWakeupUserMessage(event.message)) {
			this.clear(sessionId);
			return null;
		}
		if (event.type !== "tool_execution_end" || event.toolName !== SHOW_IMAGE_TOOL_NAME || event.isError) {
			return null;
		}
		const details = (event.result as { details?: unknown } | null | undefined)?.details;
		const added = extractShowImageEntries(details, cachedArgs, { cwd, toolCallId: event.toolCallId });
		if (added.length === 0) return null;
		const bucket = this.bySession.get(sessionId) ?? [];
		bucket.push(...added);
		this.bySession.set(sessionId, bucket);
		const images = mergeTurnInlineImages(bucket, cwd);
		return images.length ? { type: "stream_delta", sessionId, messageId, delta: "", images } : null;
	}
}
