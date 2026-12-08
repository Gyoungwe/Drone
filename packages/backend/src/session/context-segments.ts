import type { ContextCategoryId, ContextSegmentKind, ImageInput } from "@drone/shared";

/**
 * 上下文构成（T734）的取材：把会话现有的数据切成带类别的段，不估算、不复制原文
 * （text 是惰性的，展开某段时才拼）。分类参考 pi-context-view（MIT）的做法，合并成用户看得懂的几类。
 */

/** 工具声明里与归类、计数有关的字段（Pi 的 ToolInfo 的子集）。 */
export interface ToolSource {
	name: string;
	description?: string;
	parameters?: unknown;
	sourceInfo: { path: string; source: string };
	namespace?: { name: string };
}

export interface ContextSource {
	/** 会话的当前上下文消息（Pi session.messages，含开头的系统消息与中途的提示词补丁） */
	messages: readonly unknown[];
	/** 会话还没发出第一条请求、记录里没有系统消息时，用渲染好的提示词兜底 */
	systemPrompt: string;
	/** 已向模型声明的工具 */
	tools: readonly ToolSource[];
	/** 本会话注入的记忆块 */
	memory: string | undefined;
}

export interface RawSegment {
	id: string;
	category: ContextCategoryId;
	kind: ContextSegmentKind;
	label: string;
	text: () => string;
	images?: () => ImageInput[];
	/** 估算的缓存键：消息一旦写入不再变，按对象缓存，只算新增部分 */
	ref?: object;
}

type Loose = Record<string, unknown>;
const asRecord = (value: unknown): Loose | undefined =>
	value && typeof value === "object" ? (value as Loose) : undefined;
const str = (value: unknown) => (typeof value === "string" ? value : "");

function partsText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) => {
			const p = asRecord(part);
			return p?.type === "text" ? str(p.text) : "";
		})
		.filter(Boolean)
		.join("\n");
}

function partsImages(content: unknown): ImageInput[] {
	if (!Array.isArray(content)) return [];
	return content.flatMap((part) => {
		const p = asRecord(part);
		return p?.type === "image" ? [{ data: str(p.data), mimeType: str(p.mimeType) }] : [];
	});
}

/** 记录里的系统消息按顺序重放：开头一条的正文 + 按名分段（null 删除），后续正文另记。 */
function replaySystem(
	messages: readonly unknown[],
): { base: string; sections: Map<string, string>; extra: string[] } | null {
	let found = false;
	let base = "";
	const sections = new Map<string, string>();
	const extra: string[] = [];
	for (const message of messages) {
		const m = asRecord(message);
		if (m?.role !== "system") continue;
		const content = partsText(m.content);
		if (!found) base = content;
		else if (content) extra.push(content);
		found = true;
		for (const [name, text] of Object.entries(asRecord(m.sections) ?? {})) {
			if (typeof text === "string") sections.set(name, text);
			else sections.delete(name);
		}
	}
	return found ? { base, sections, extra } : null;
}

/** 渲染好的提示词按 `<name>…</name>` 顶层段拆开（Pi 的 buildSystemPromptSections 的渲染形状）。 */
export function parseRenderedPrompt(text: string): { base: string; sections: Map<string, string> } {
	const sections = new Map<string, string>();
	const re = /(?:^|\n\n)(<([A-Za-z_][\w-]*)>\n[\s\S]*?\n<\/\2>)(?=\n\n<[A-Za-z_]|$)/g;
	let first = -1;
	for (const match of text.matchAll(re)) {
		if (first < 0) first = match.index;
		sections.set(match[2] ?? "", match[1] ?? "");
	}
	return { base: first < 0 ? text : text.slice(0, first), sections };
}

/** 段内的子块（说明文件、技能）：每块一段，剩下的框架文字归同类的「其余」段。 */
function splitBlocks(
	id: string,
	section: string,
	re: RegExp,
	category: ContextCategoryId,
	kind: ContextSegmentKind,
): RawSegment[] {
	const out: RawSegment[] = [];
	for (const match of section.matchAll(re)) {
		const block = match[0];
		out.push({ id: `${id}/${match[1]}`, category, kind, label: match[1] ?? "", text: () => block });
	}
	const rest = () => section.replace(re, "");
	out.push({ id: `${id}/~`, category, kind: "section", label: id.slice(4), text: rest });
	return out;
}

const FILE_RE = /<project_instructions path="([^"]*)">\n[\s\S]*?\n<\/project_instructions>/g;
const SKILL_RE = /<skill>\s*<name>([^<]*)<\/name>[\s\S]*?<\/skill>/g;
const MEMORY_SECTION_NAME = "drone-memory";
const MEMORY_TAG_WRAPPER_RE = /^<drone-memory>\r?\n([\s\S]*?)\r?\n<\/drone-memory>$/u;
const CJK_CHAR_RE =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/gu;
const CJK_CHARS_PER_TOKEN = 1.6;
const ASCII_CHARS_PER_TOKEN = 4;

/**
 * 中英文混合文本 token 估算：CJK 字符按 ~1.6 chars/token，其余按 ~4 chars/token，
 * 避免中文按英文 4 chars/token 估算时严重低估 ~70%。
 */
export function estimateSegmentTokens(text: string): number {
	if (!text) return 0;
	const cjk = text.match(CJK_CHAR_RE)?.length ?? 0;
	return Math.ceil(cjk / CJK_CHARS_PER_TOKEN + (text.length - cjk) / ASCII_CHARS_PER_TOKEN);
}

function unwrapMemorySection(text: string): string {
	const match = MEMORY_TAG_WRAPPER_RE.exec(text.trim());
	return match?.[1] ?? text;
}

function promptSegments(source: ContextSource): { segments: RawSegment[]; memorySection?: string } {
	const replay = replaySystem(source.messages);
	const prompt = replay ?? { ...parseRenderedPrompt(source.systemPrompt), extra: [] };
	const out: RawSegment[] = [];
	let memorySection: string | undefined;
	if (prompt.base)
		out.push({ id: "sys:", category: "system", kind: "section", label: "preamble", text: () => prompt.base });
	for (const [name, text] of prompt.sections) {
		// drone-memory 归入 memory 分段，不重复计入 system，避免双重计数。
		if (name === MEMORY_SECTION_NAME) {
			memorySection = unwrapMemorySection(text);
			continue;
		}
		const id = `sys:${name}`;
		if (name === "project_context") out.push(...splitBlocks(id, text, FILE_RE, "instructions", "file"));
		else if (name === "skills") out.push(...splitBlocks(id, text, SKILL_RE, "skills", "skill"));
		else out.push({ id, category: "system", kind: "section", label: name, text: () => text });
	}
	prompt.extra.forEach((text, i) => {
		out.push({ id: `sys:+${i}`, category: "system", kind: "section", label: `+${i + 1}`, text: () => text });
	});
	return { segments: out, memorySection };
}

export function toolCategory(tool: ToolSource): ContextCategoryId {
	const path = tool.sourceInfo.path;
	if (path === "builtin:mcp" || tool.namespace?.name.startsWith("mcp") || tool.name.startsWith("mcp__"))
		return "mcpTools";
	return path.startsWith("builtin:") ? "builtinTools" : "extensionTools";
}

function toolSegments(tools: readonly ToolSource[]): RawSegment[] {
	return tools.map((tool) => ({
		id: `tool:${tool.name}`,
		category: toolCategory(tool),
		kind: "tool",
		label: tool.name,
		text: () =>
			JSON.stringify(
				{ name: tool.name, description: tool.description ?? "", parameters: tool.parameters ?? {} },
				null,
				1,
			),
	}));
}

function memorySegments(block: string | undefined): RawSegment[] {
	if (!block) return [];
	return block.split(/\n(?=- |\n)/u).flatMap((part, i) => {
		const text = part.trim();
		return text
			? [
					{
						id: `mem:${i}`,
						category: "memory" as const,
						kind: "memory" as const,
						label: text,
						text: () => text,
					},
				]
			: [];
	});
}

/** 系统提示词、工具声明、记忆：会话空闲时才重算的部分。 */
export function fixedSegments(source: ContextSource): RawSegment[] {
	const { segments, memorySection } = promptSegments(source);
	const memoryBlock = source.memory || memorySection;
	return [...segments, ...toolSegments(source.tools), ...memorySegments(memoryBlock)];
}

function userSegment(id: string, m: Loose, kind: "user" | "custom"): RawSegment {
	const label = kind === "custom" ? str(m.customType) : "";
	return {
		id,
		category: "user",
		kind,
		label,
		text: () => partsText(m.content),
		images: () => partsImages(m.content),
		ref: m,
	};
}

function assistantSegments(id: string, m: Loose): RawSegment[] {
	const parts = Array.isArray(m.content) ? m.content.map(asRecord) : [];
	const prose = () =>
		parts
			.map((p) => (p?.type === "text" ? str(p.text) : p?.type === "thinking" ? str(p.thinking) : ""))
			.filter(Boolean)
			.join("\n\n");
	const out: RawSegment[] = [
		{ id, category: "assistant", kind: "assistant", label: "", text: prose, ref: m },
	];
	parts.forEach((p, k) => {
		if (p?.type !== "toolCall") return;
		out.push({
			id: `${id}:call${k}`,
			category: "tools",
			kind: "toolCall",
			label: str(p.name),
			text: () => JSON.stringify(p.arguments ?? {}, null, 1),
			ref: p,
		});
	});
	return out;
}

function messageSegments(message: unknown, index: number): RawSegment[] {
	const m = asRecord(message);
	if (!m) return [];
	const id = `msg:${index}.${typeof m.timestamp === "number" ? m.timestamp : 0}`;
	switch (m.role) {
		case "user":
			return [userSegment(id, m, "user")];
		case "custom":
			return [userSegment(id, m, "custom")];
		case "assistant":
			return assistantSegments(id, m);
		case "toolResult":
			return [
				{
					id,
					category: "tools",
					kind: "toolResult",
					label: str(m.toolName),
					text: () => partsText(m.content),
					images: () => partsImages(m.content),
					ref: m,
				},
			];
		case "bashExecution":
			if (m.excludeFromContext === true) return [];
			return [
				{
					id,
					category: "tools",
					kind: "bash",
					label: str(m.command),
					text: () => `${str(m.command)}\n${str(m.output)}`,
					ref: m,
				},
			];
		case "compactionSummary":
		case "branchSummary":
			return [
				{
					id,
					category: "summary",
					kind: m.role === "branchSummary" ? "branch" : "compaction",
					label: "",
					text: () => str(m.summary),
					ref: m,
				},
			];
		default:
			return [];
	}
}

/** 对话消息：每条消息只在第一次出现时估算（按对象缓存）。 */
export function conversationSegments(messages: readonly unknown[]): RawSegment[] {
	return messages.flatMap(messageSegments);
}
