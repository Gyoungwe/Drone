import { realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import type { SessionEvent, SessionMessage } from "@drone/shared";
import type {
	ChatMessage,
	DeliverableKind,
	DeliveredArtifact,
	DroneEvent,
	SubBotReceipt,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import type { BridgeTraceEvent } from "./events-bridge-heartbeat";
import { asRec, isMarkedIsolated, stripBoardControlChars } from "./handlers/research-plans-board-project";
import {
	isChildWakeupMarker,
	isReceiptMarker,
	sanitizeReceiptText,
	WAKEUP_USER_MESSAGE_RE,
} from "./receipt-projection";

export const DELIVER_FILES_TOOL_NAME = "deliver_files" as const;
const MAX_TURN_DELIVERABLES = 16;
const MAX_PATH_CHARS = 1024;
const UNSAFE_PATH_RE = /[\0\r\n\t\p{Cf}]/u;

const KIND_PRIORITY = new Map<DeliverableKind, number>(
	("report document figure table data notebook script other".split(" ") as DeliverableKind[]).map((k, i) => [
		k,
		i,
	]),
);
const EXT_TO_KIND = new Map<string, DeliverableKind>(
	(
		[
			["document", "MD DOCX DOC PDF RTF ODT TEX HTML HTM PPTX PPT"],
			["figure", "PNG SVG JPG JPEG WEBP TIF TIFF EPS GIF"],
			["table", "CSV TSV XLSX XLS ODS"],
			[
				"data",
				"JSON JSONL PARQUET H5 H5AD RDS RDATA FASTA FA FASTQ FQ VCF BED BAM GFF GTF TXT XML YAML YML ZIP GZ TAR",
			],
			["script", "PY R SH BASH ZSH TS TSX JS MJS CJS PL JL SQL"],
			["notebook", "IPYNB RMD QMD"],
		] as const
	).flatMap(([kind, exts]) => exts.split(" ").map((ext) => [ext, kind] as const)),
);
const TEMP_DIR_SEGMENTS = new Set("tmp temp scratch .local .tmp .cache node_modules __pycache__".split(" "));

export function formatDeliverFilesSummary(
	record: Record<string, unknown>,
	cleanInline: (raw: string, maxLen?: number) => string | undefined,
): string | undefined {
	if (!Array.isArray(record.files) || record.files.length === 0) return undefined;
	const names = record.files.flatMap((item) => {
		const e = asRec(item);
		const label =
			(typeof e?.title === "string" && e.title.trim()) ||
			(typeof e?.path === "string" && basename(e.path.trim()));
		const cleaned = label ? cleanInline(label, 48) : undefined;
		return cleaned ? [cleaned] : [];
	});
	const head = `交付 ${record.files.length} 个产物`;
	return names.length === 0
		? head
		: cleanInline(`${head}：${names.slice(0, 3).join("、")}${names.length > 3 ? "等" : ""}`, 220);
}

const inferKind = (ext?: string): DeliverableKind =>
	ext ? (EXT_TO_KIND.get(ext.replace(/^\./, "").toUpperCase()) ?? "other") : "other";
const normalizeKind = (raw: unknown): DeliverableKind | undefined => {
	const lower = typeof raw === "string" ? (raw.trim().toLowerCase() as DeliverableKind) : undefined;
	return lower && KIND_PRIORITY.has(lower) ? lower : undefined;
};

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
function isTempArtifactPath(filePath: string, isRel: boolean): boolean {
	const parts = filePath.split(/[\\/]+/).filter(Boolean);
	if (parts.length === 0) return true;
	if ((isRel ? parts : parts.slice(-2)).some((p) => TEMP_DIR_SEGMENTS.has(p.toLowerCase()))) return true;
	const name = parts.at(-1)?.toLowerCase() ?? "";
	return name.startsWith(".") || name.endsWith(".tmp") || name.endsWith(".bak") || name.endsWith(".log");
}
function realpathFallback(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}
function statFileSafe(filePath: string): { exists: boolean; bytes?: number } | undefined {
	if (!isAbsolute(filePath)) return undefined;
	try {
		const st = statSync(filePath);
		return st.isFile() ? { exists: true, bytes: st.size } : { exists: false };
	} catch {
		return { exists: false };
	}
}
function toPosixRelative(filePath: string, cwd?: string): string | undefined {
	if (!cwd || !isAbsolute(cwd) || !isAbsolute(filePath)) return undefined;
	const rel = relative(realpathFallback(resolve(cwd)), realpathFallback(resolve(filePath)));
	return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.replaceAll("\\", "/") : undefined;
}
function canonicalPathKey(filePath: string, cwd?: string): string {
	const resolved = isAbsolute(filePath) ? resolve(filePath) : cwd ? resolve(cwd, filePath) : filePath;
	const key = isAbsolute(resolved)
		? realpathFallback(resolved).replaceAll("\\", "/")
		: resolved.replaceAll("\\", "/").replace(/^\.\//, "");
	return process.platform === "win32" ? key.toLowerCase() : key;
}

function normalizeDeliverFilesEntry(
	raw: unknown,
	cwd?: string,
	toolCallId?: string,
): DeliveredArtifact | undefined {
	const rec = asRec(raw);
	if (!rec || !isSafePathString(rec.path)) return undefined;
	const rawPath = rec.path.trim();
	const absPath = isAbsolute(rawPath) ? resolve(rawPath) : cwd ? resolve(cwd, rawPath) : rawPath;
	const disk = statFileSafe(absPath);
	const rawRel =
		isSafePathString(rec.relativePath) && !isAbsolute(rec.relativePath.trim())
			? rec.relativePath.trim().replaceAll("\\", "/")
			: undefined;
	const relativePath = rawRel ?? toPosixRelative(absPath, cwd);
	const extRaw = typeof rec.ext === "string" ? rec.ext.trim().replace(/^\./, "").toUpperCase() : "";
	const ext = extRaw || extname(absPath).replace(/^\./, "").toUpperCase() || undefined;
	const bytes =
		typeof rec.bytes === "number" && Number.isFinite(rec.bytes) && rec.bytes >= 0 ? rec.bytes : disk?.bytes;
	const reviewRec = asRec(rec.review);
	const review =
		reviewRec && typeof reviewRec.independent === "boolean"
			? { independent: reviewRec.independent }
			: undefined;
	const description = sanitizeReceiptText(rec.description, 400);
	return {
		path: absPath,
		...(relativePath ? { relativePath } : {}),
		title: sanitizeReceiptText(rec.title, 120) ?? (basename(absPath) || absPath),
		...(description ? { description } : {}),
		...(bytes !== undefined ? { bytes } : {}),
		...(ext ? { ext } : {}),
		kind: normalizeKind(rec.kind) ?? inferKind(ext),
		...(typeof rec.primary === "boolean" ? { primary: rec.primary } : {}),
		source: "deliver_files",
		exists: disk ? disk.exists : rec.exists === true,
		...(review ? { review } : {}),
		...(toolCallId ? { toolCallId } : {}),
	};
}

export function extractDeliverFilesArtifacts(
	details: unknown,
	options?: { readonly cwd?: string; readonly toolCallId?: string },
) {
	const rec = asRec(details);
	if (!rec || !Array.isArray(rec.files)) return [];
	return rec.files.flatMap((entry) => {
		const item = normalizeDeliverFilesEntry(entry, options?.cwd, options?.toolCallId);
		return item ? [item] : [];
	});
}

export function extractReceiptArtifacts(receipt: SubBotReceipt, cwd?: string): DeliveredArtifact[] {
	if (isMarkedIsolated(receipt as unknown as Record<string, unknown>)) return [];
	return receipt.artifacts.flatMap((art) => {
		if (!isSafePathString(art.path)) return [];
		const rawPath = art.path.trim();
		const absPath = isAbsolute(rawPath) ? resolve(rawPath) : cwd ? resolve(cwd, rawPath) : rawPath;
		const relativePath = !isAbsolute(rawPath) ? rawPath.replaceAll("\\", "/") : toPosixRelative(absPath, cwd);
		if (isTempArtifactPath(relativePath ?? rawPath, Boolean(relativePath))) return [];
		const disk = statFileSafe(absPath);
		const ext = extname(absPath).replace(/^\./, "").toUpperCase() || undefined;
		const description = sanitizeReceiptText(art.summary, 240);
		return [
			{
				path: absPath,
				...(relativePath ? { relativePath } : {}),
				title: basename(absPath) || rawPath,
				...(description ? { description } : {}),
				...(disk?.bytes !== undefined ? { bytes: disk.bytes } : {}),
				...(ext ? { ext } : {}),
				kind: normalizeKind(art.kind) ?? inferKind(ext),
				source: "subbot_receipt" as const,
				exists: disk ? disk.exists : true,
			},
		];
	});
}

export function mergeTurnDeliverables(
	entries: readonly DeliveredArtifact[],
	cwd?: string,
): DeliveredArtifact[] {
	if (entries.length === 0) return [];
	const byKey = new Map<string, { item: DeliveredArtifact; order: number }>();
	const relToKey = new Map<string, string>();
	for (let i = 0; i < entries.length; i += 1) {
		const item = entries[i];
		if (!item) continue;
		const key = canonicalPathKey(item.path, cwd);
		const rawRel = item.relativePath ?? (!isAbsolute(item.path) ? item.path : undefined);
		const relKey = rawRel?.replaceAll("\\", "/").replace(/^\.\//, "") || undefined;
		const matchedKey = byKey.has(key) ? key : relKey ? relToKey.get(relKey) : undefined;
		const prev = matchedKey ? byKey.get(matchedKey) : undefined;
		if (prev?.item.source === "deliver_files" && item.source === "subbot_receipt") continue;
		if (matchedKey && matchedKey !== key) byKey.delete(matchedKey);
		byKey.set(key, { item, order: i });
		if (relKey) relToKey.set(relKey, key);
	}
	const rank = (d: DeliveredArtifact) =>
		(d.source === "deliver_files" ? 0 : 100) +
		(d.primary === true ? 0 : 10) +
		(KIND_PRIORITY.get(d.kind ?? "other") ?? 7);
	return [...byKey.values()]
		.sort((a, b) => rank(a.item) - rank(b.item) || a.order - b.order)
		.slice(0, MAX_TURN_DELIVERABLES)
		.map((entry) => entry.item);
}

function collectDeliverFilesByTurn(raw: readonly SessionMessage[], cwd?: string) {
	const byTurn = new Map<number, DeliveredArtifact[]>();
	let turn = 0;
	for (const m of raw) {
		if (isReceiptMarker(m) || isChildWakeupMarker(m)) continue;
		if (m.role === "user") {
			if (!WAKEUP_USER_MESSAGE_RE.test(m.text.trimStart())) turn += 1;
			continue;
		}
		if (m.role !== "assistant") continue;
		for (const tool of m.tools ?? []) {
			if (tool.name !== DELIVER_FILES_TOOL_NAME || tool.isError) continue;
			const extracted = extractDeliverFilesArtifacts(tool.details, { cwd, toolCallId: tool.id });
			if (extracted.length > 0) byTurn.set(turn, [...(byTurn.get(turn) ?? []), ...extracted]);
		}
	}
	return byTurn;
}

/** Projects each turn's deduplicated deliverables onto the last visible assistant message of that turn. */
export function attachTurnDeliverables(
	rows: ChatMessage[],
	raw: readonly SessionMessage[],
	cwd?: string,
): ChatMessage[] {
	if (rows.length === 0) return rows;
	const deliverByTurn = collectDeliverFilesByTurn(raw, cwd);
	const out = [...rows];
	let turn = 0;
	let receiptItems: DeliveredArtifact[] = [];
	let lastVisibleIdx = -1;
	let lastAssistantIdx = -1;
	const flushTurn = (turnIndex: number) => {
		const idx = lastVisibleIdx >= 0 ? lastVisibleIdx : lastAssistantIdx;
		if (idx >= 0 && out[idx]) {
			const merged = mergeTurnDeliverables([...(deliverByTurn.get(turnIndex) ?? []), ...receiptItems], cwd);
			if (merged.length > 0) out[idx] = { ...out[idx], deliverables: merged };
		}
		receiptItems = [];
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
		if (row.subagentHandoff?.receipt)
			receiptItems.push(...extractReceiptArtifacts(row.subagentHandoff.receipt, cwd));
	}
	flushTurn(turn);
	return out;
}

export function isNonWakeupUserMessage(message: unknown): boolean {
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
/** Tracks live per-session turn deliverables for streaming projection onto the active assistant message. */
export class TurnDeliverablesTracker {
	private readonly bySession = new Map<string, DeliveredArtifact[]>();
	clear(sessionId: string): void {
		this.bySession.delete(sessionId);
	}
	snapshot(sessionId: string): DeliveredArtifact[] {
		const entries = this.bySession.get(sessionId);
		return entries?.length ? mergeTurnDeliverables(entries) : [];
	}
	terminalDelta(sessionId: string, messageId: string): BridgeTraceEvent {
		const deliverables = this.snapshot(sessionId);
		return {
			type: "stream_delta",
			sessionId,
			messageId,
			delta: "",
			done: true,
			...(deliverables.length ? { deliverables } : {}),
		};
	}
	observe(
		sessionId: string,
		event: SessionEvent,
		mapped: BridgeTraceEvent | null,
		messageId: string,
	): DroneEvent | null {
		if (event.type === "message_start" && isNonWakeupUserMessage(event.message)) {
			this.clear(sessionId);
			return null;
		}
		const added =
			event.type === "tool_execution_end" && event.toolName === DELIVER_FILES_TOOL_NAME && !event.isError
				? extractDeliverFilesArtifacts((event.result as { details?: unknown } | null | undefined)?.details, {
						toolCallId: event.toolCallId,
					})
				: event.type === "subagent_lifecycle" &&
						!isMarkedIsolated(asRec(event)) &&
						mapped &&
						"handoff" in mapped &&
						!isMarkedIsolated(asRec(mapped.handoff)) &&
						mapped.handoff?.receipt?.parentSessionId === sessionId
					? extractReceiptArtifacts(mapped.handoff.receipt)
					: [];
		if (added.length === 0) return null;
		const bucket = this.bySession.get(sessionId) ?? [];
		bucket.push(...added);
		this.bySession.set(sessionId, bucket);
		const deliverables = mergeTurnDeliverables(bucket);
		return deliverables.length
			? { type: "stream_delta", sessionId, messageId, delta: "", deliverables }
			: null;
	}
}
