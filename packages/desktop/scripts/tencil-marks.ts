// 开发态 Tencil 标记记录（T709）：把 overlay 发出的 thread.create / thread.edit 变成 marks.jsonl 的一行，截图存同目录。
// 由 tencil-gate.ts 在转发前调用；只写标记目录，拒绝路径穿越与非图片 MIME，不碰仓库源码。
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const IMAGE_EXT: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpeg",
	"image/jpg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
};
const MAX_ATTACHMENTS = 8;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

interface ComponentFrame {
	name: string;
	source?: { file: string; line?: number; column?: number };
	library?: string;
}
interface MarkMessage {
	type: string;
	id?: string;
	threadId?: string;
	pageUrl?: string;
	prompt?: string;
	context?: {
		selector?: string;
		html?: string;
		text?: string;
		components?: ComponentFrame[];
		rect?: unknown;
	};
	attachments?: { name: string; mimeType: string; dataUrl: string }[];
}

function isSafeId(id: unknown): id is string {
	return typeof id === "string" && SAFE_ID.test(id) && !id.includes("..");
}

function sourceOf(frame: ComponentFrame): string | undefined {
	const src = frame.source;
	return src && [src.file, src.line, src.column].filter((part) => part !== undefined).join(":");
}

function saveScreenshots(
	base: string,
	id: string,
	message: MarkMessage,
	warn: (msg: string) => void,
): string[] {
	const saved: string[] = [];
	for (const [index, image] of (message.attachments ?? []).slice(0, MAX_ATTACHMENTS).entries()) {
		const ext = IMAGE_EXT[image?.mimeType?.toLowerCase() ?? ""];
		if (!ext || typeof image.dataUrl !== "string" || !image.dataUrl.startsWith("data:image/")) {
			warn(`[tencil-marks] 跳过非法截图附件：${String(image?.mimeType)}`);
			continue;
		}
		const bytes = Buffer.from(image.dataUrl.split(",", 2)[1] ?? "", "base64");
		if (bytes.length > MAX_IMAGE_BYTES) {
			warn(`[tencil-marks] 跳过超大截图（${bytes.length} B）`);
			continue;
		}
		const file = resolve(base, `${id}-${index + 1}.${ext}`);
		if (dirname(file) !== base) {
			warn(`[tencil-marks] 拒绝越界截图路径：${id}`);
			continue;
		}
		writeFileSync(file, bytes, { mode: 0o600 });
		saved.push(file);
	}
	return saved;
}

/** 一条 overlay 消息 → marks.jsonl 的一行；与标记无关或标识非法的消息返回 undefined。 */
function markRecord(
	base: string,
	message: MarkMessage,
	at: string,
	warn: (msg: string) => void,
): object | undefined {
	if (message.type === "thread.edit") {
		if (!isSafeId(message.threadId)) {
			warn(`[tencil-marks] 拒绝非法标记 ID：${String(message.threadId)}`);
			return undefined;
		}
		return { at, kind: "edit", id: message.threadId, note: message.prompt };
	}
	if (message.type !== "thread.create") return undefined;
	if (!isSafeId(message.id)) {
		warn(`[tencil-marks] 拒绝非法标记 ID：${String(message.id)}`);
		return undefined;
	}
	const context = message.context ?? {};
	return {
		at,
		kind: "mark",
		id: message.id,
		pageUrl: message.pageUrl,
		note: message.prompt,
		components: (context.components ?? []).map((frame) => ({
			name: frame.name,
			source: sourceOf(frame),
			library: frame.library,
		})),
		selector: context.selector,
		text: context.text,
		html: context.html?.slice(0, 2000),
		rect: context.rect,
		screenshots: saveScreenshots(base, message.id, message, warn),
	};
}

export function recordMark(dir: string, text: string, warn: (msg: string) => void): void {
	if (!text.includes('"thread.create"') && !text.includes('"thread.edit"')) return;
	let message: MarkMessage;
	try {
		message = JSON.parse(text);
	} catch (error) {
		warn(`[tencil-marks] 无法解析 overlay 消息：${String(error)}`);
		return;
	}
	const base = markBase(dir);
	const record = markRecord(base, message, new Date().toISOString(), warn);
	if (record) appendRecord(base, record);
}

function markBase(dir: string): string {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return realpathSync(dir);
}

/** 往 marks.jsonl 追加一行（tencil-gate.ts 用它记 blocked-send）。 */
export function appendRecord(dir: string, record: object): void {
	appendFileSync(resolve(markBase(dir), "marks.jsonl"), `${JSON.stringify(record)}\n`, { mode: 0o600 });
}
