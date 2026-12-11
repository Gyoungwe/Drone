import type { ContextRecall } from "../context-recall";
import type { RouteHint } from "../route-hint";
import type { ImageInput, SessionEvent } from "../session";
import type { ActivityEntry, SessionTranscriptState, StreamingState, UIMessage } from "./types";

/** reducer 内部共用工具：本地 id 生成、事件载荷解析、流式容器构造 */

let nextMessageId = 0;
export function newMessageId(): string {
	return `m${nextMessageId++}`;
}

export function cleanStatusText(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const text = value.replaceAll(/\s+/g, " ").trim();
	return text ? [...text].slice(0, 30).join("") : null;
}

export function appendModelSelection(
	state: SessionTranscriptState,
	event: Extract<SessionEvent, { type: "model_select" }>,
): SessionTranscriptState {
	if (event.source === "restore") return state;
	return {
		...state,
		messages: [
			...state.messages,
			{
				kind: "system",
				id: newMessageId(),
				text: "",
				timestamp: Date.now(),
				sessionEvent: {
					type: "model_change",
					provider: event.model.provider,
					model: event.model.id,
				},
			},
		],
	};
}

let nextToolKey = 0;
export function newToolKey(): string {
	return `t${nextToolKey++}`;
}

let nextSubagentKey = 0;
export function newSubagentKey(): string {
	return `s${nextSubagentKey++}`;
}

export function emptyStreaming(): StreamingState {
	return {
		id: newMessageId(),
		text: "",
		thinking: "",
		tools: [],
		pendingImages: [],
		subagentRuns: [],
		subagentByToolCallId: {},
		activeToolIndex: -1,
		toolByContentIndex: {},
		rawToolOutputs: {},
		activity: [],
		textBlockIndex: null,
	};
}

export function parseArgs(raw: unknown): string {
	if (typeof raw !== "string") return JSON.stringify(raw ?? {});
	try {
		const parsed = JSON.parse(raw);
		return JSON.stringify(parsed, null, 0);
	} catch {
		return raw;
	}
}

/** 增量消息里按 contentIndex 找工具名（向后扫描最近的 toolCall 块） */
export function toolNameFromPartial(partial: unknown, contentIndex: number): string {
	const content = (partial as { content?: Array<{ type?: string; name?: string }> } | undefined)?.content;
	const block = content?.[contentIndex];
	if (block?.type === "toolCall" && block.name) return block.name;
	for (let i = contentIndex - 1; i >= 0; i--) {
		const prev = content?.[i];
		if (prev?.type === "toolCall" && prev.name) return prev.name;
	}
	return "tool";
}

/** thinking 按 content block 累积；同一块原地更新，首次到达按顺序追加。 */
export function updateThinkingActivity(
	activity: ActivityEntry[],
	contentIndex: number,
	append: (text: string) => string,
): ActivityEntry[] {
	const id = `h${contentIndex}`;
	const existing = activity.find((entry) => entry.id === id);
	if (!existing) return [...activity, { id, kind: "thinking", text: append("") }];
	return activity.map((entry) =>
		entry.id === id && entry.kind === "thinking" ? { ...entry, text: append(entry.text) } : entry,
	);
}

export function updateToolActivity(
	activity: ActivityEntry[],
	contentIndex: number,
	append: (args: string) => string,
): ActivityEntry[] {
	const id = `c${contentIndex}`;
	return activity.map((entry) =>
		entry.id === id && entry.kind === "tool" ? { ...entry, args: append(entry.args) } : entry,
	);
}

export function findLastIndex<T>(arr: readonly T[], predicate: (item: T) => boolean): number {
	for (let i = arr.length - 1; i >= 0; i--) {
		const item = arr[i];
		if (item && predicate(item)) return i;
	}
	return -1;
}

/** 工具执行增量（partialResult）里的输出文本：string 直取，对象取 output/text 字段 */
export function extractExecutionDelta(partialResult: unknown): string | null {
	if (partialResult == null) return null;
	if (typeof partialResult === "string") return partialResult;
	const partial = partialResult as Record<string, unknown>;
	const output = partial.output;
	if (typeof output === "string" && output.length > 0) return output;
	const text = partial.text;
	if (typeof text === "string" && text.length > 0) return text;
	return null;
}

/** show_image 工具结果 → 待发图片（兼容旧单图 details.image 与外置媒体引用 mediaId；结构不符返回 null） */
export function extractShowImage(result: unknown): { images: ImageInput[]; paths: string[] } | null {
	const details = (result as { details?: unknown } | null | undefined)?.details;
	const d = details as { paths?: unknown; images?: unknown; path?: unknown; image?: unknown } | undefined;
	const toImage = (raw: unknown): ImageInput | null => {
		const img = raw as
			| { data?: unknown; mimeType?: unknown; mediaId?: unknown; width?: unknown; height?: unknown }
			| undefined;
		if (typeof img?.mimeType !== "string") return null;
		const hasData = typeof img.data === "string" && img.data.length > 0;
		const hasMediaId = typeof img.mediaId === "string" && img.mediaId.length > 0;
		if (!hasData && !hasMediaId) return null;
		return {
			data: typeof img.data === "string" ? img.data : "",
			mimeType: img.mimeType,
			...(hasMediaId ? { mediaId: img.mediaId as string } : {}),
			...(typeof img.width === "number" && img.width > 0 ? { width: img.width } : {}),
			...(typeof img.height === "number" && img.height > 0 ? { height: img.height } : {}),
		};
	};
	const toPaths = (raw: unknown): string[] =>
		Array.isArray(raw) ? raw.filter((p): p is string => typeof p === "string") : [];
	if (Array.isArray(d?.images)) {
		const images = d.images.map(toImage).filter((img): img is ImageInput => img !== null);
		return images.length > 0 ? { images, paths: toPaths(d.paths) } : null;
	}
	const legacy = toImage(d?.image);
	if (!legacy) return null;
	return { images: [legacy], paths: typeof d?.path === "string" ? [d.path] : [] };
}

/** edit 工具结果 → unified patch（details.patch 由 SDK edit-diff 产出；结构不符/非字符串返回 null） */
export function extractEditPatch(result: unknown): string | null {
	const details = (result as { details?: unknown } | null | undefined)?.details;
	const patch = (details as { patch?: unknown } | undefined)?.patch;
	return typeof patch === "string" && patch.length > 0 ? patch : null;
}

/** 去重写入单轮路由提示（message_start 与 message_end 幂等）。 */
export function appendRouteHint(
	state: SessionTranscriptState,
	route: { id: string; timestamp: number; route: RouteHint },
): SessionTranscriptState {
	const dup = (m: UIMessage) =>
		m.id === route.id || (m.kind === "assistant" && m.route && m.timestamp === route.timestamp);
	if (state.messages.some(dup)) return state;
	return {
		...state,
		messages: [
			...state.messages,
			{
				kind: "assistant",
				id: route.id,
				text: "",
				thinking: "",
				tools: [],
				timestamp: route.timestamp,
				route: route.route,
			},
		],
	};
}

/** 去重写入首轮自动上下文召回（记忆 + 关联知识库）。 */
export function appendContextRecall(
	state: SessionTranscriptState,
	entry: { id: string; timestamp: number; recall: ContextRecall },
): SessionTranscriptState {
	const dup = (m: UIMessage) =>
		m.id === entry.id || (m.kind === "assistant" && m.contextRecall && m.timestamp === entry.timestamp);
	if (state.messages.some(dup)) return state;
	return {
		...state,
		messages: [
			...state.messages,
			{
				kind: "assistant",
				id: entry.id,
				text: "",
				thinking: "",
				tools: [],
				timestamp: entry.timestamp,
				contextRecall: entry.recall,
			},
		],
	};
}

/** 连续上下文蒸发事件合并为一条 system 消息。 */
export function appendContextEvaporated(
	state: SessionTranscriptState,
	count: number,
): SessionTranscriptState {
	if (!(count > 0)) return state;
	const last = state.messages.at(-1);
	if (last?.kind === "system" && last.evaporated) {
		const merged = { ...last, evaporated: { count: last.evaporated.count + count } };
		return { ...state, messages: [...state.messages.slice(0, -1), merged] };
	}
	return {
		...state,
		messages: [
			...state.messages,
			{ kind: "system", id: newMessageId(), text: "", timestamp: Date.now(), evaporated: { count } },
		],
	};
}
