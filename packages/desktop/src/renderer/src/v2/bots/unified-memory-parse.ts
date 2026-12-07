import type { MemoryEntryView } from "@drone/shared";

export type MemoryLayer = "global" | "project";
export type MemoryClaim = "fact" | "judgment";

export interface UnifiedMemoryInput {
	readonly global: readonly MemoryEntryView[];
	readonly project: readonly MemoryEntryView[];
	readonly projectAvailable: boolean;
}

export interface ParsedMemorySection {
	readonly layer: MemoryLayer;
	readonly refKey: string | null;
	readonly title: string;
	readonly claim: MemoryClaim;
	readonly claimExplicit: boolean;
	readonly body: string;
}

const REF_RE = /<!--\s*ref:(global|project):(file|observation):([^>]+?)\s*-->\s*$/u;
const CLAIM_RE = /\s*\[(fact|judgment)\]\s*$/iu;

export function refKeyOf(entry: MemoryEntryView): string {
	return entry.ref.kind === "file"
		? `${entry.layer}:file:${entry.ref.file}`
		: `${entry.layer}:observation:${entry.ref.id}`;
}

function formatEntryBlock(entry: MemoryEntryView): string {
	const head = `## ${(entry.title ?? "").trim()}`;
	const body = (entry.body ?? "").replaceAll("\r\n", "\n").trim();
	return body ? `${head}\n${body}` : head;
}

/** 仅序列化单一作用域（全局或项目）的长期记忆文档。 */
export function serializeScopedMemoryDoc(entries: readonly MemoryEntryView[], scope: MemoryLayer): string {
	const heading = scope === "global" ? "# 全局记忆" : "# 本项目记忆";
	const blocks = entries.map(formatEntryBlock);
	return blocks.length > 0 ? `${heading}\n\n${blocks.join("\n\n")}` : heading;
}

/** 将全局与项目长期记忆合成为一整篇结构化 Markdown 文档（MEMORY.md）。 */
export function serializeUnifiedMemoryDoc(input: UnifiedMemoryInput): string {
	const sections: string[] = [serializeScopedMemoryDoc(input.global, "global")];
	if (input.projectAvailable || input.project.length > 0) {
		sections.push(serializeScopedMemoryDoc(input.project, "project"));
	}
	return sections.join("\n\n");
}

function detectLayerHeading(heading: string): MemoryLayer | null {
	if (/项目|project/iu.test(heading)) return "project";
	if (/全局|global/iu.test(heading)) return "global";
	return null;
}

function trimBlankLines(lines: readonly string[]): string {
	let start = 0;
	let end = lines.length;
	while (start < end && lines[start]?.trim() === "") start++;
	while (end > start && lines[end - 1]?.trim() === "") end--;
	return lines.slice(start, end).join("\n");
}

function parseEntryHeading(rawHeading: string, currentLayer: MemoryLayer) {
	let rest = rawHeading.trim();
	let refKey: string | null = null;
	let layer = currentLayer;

	const refMatch = REF_RE.exec(rest);
	if (refMatch) {
		const refLayer = refMatch[1] as MemoryLayer;
		const kind = refMatch[2];
		const id = refMatch[3]?.trim() ?? "";
		if (id) {
			refKey = `${refLayer}:${kind}:${id}`;
			layer = refLayer;
		}
		rest = rest.slice(0, refMatch.index).trim();
	}

	let claim: MemoryClaim = "fact";
	let claimExplicit = false;
	const claimMatch = CLAIM_RE.exec(rest);
	if (claimMatch) {
		claim = claimMatch[1]?.toLowerCase() === "judgment" ? "judgment" : "fact";
		claimExplicit = true;
		rest = rest.slice(0, claimMatch.index).trim();
	}

	return { layer, refKey, title: rest, claim, claimExplicit };
}

type FenceState = { char: "`" | "~"; len: number } | null;

function matchFenceToggle(line: string, openFence: FenceState): { next: FenceState; matched: boolean } {
	const m = /^\s*(`{3,}|~{3,})(.*)$/u.exec(line);
	if (!m) return { next: openFence, matched: false };
	const seq = m[1] ?? "";
	const char = seq[0] as "`" | "~";
	const rest = (m[2] ?? "").trim();
	if (!openFence) return { next: { char, len: seq.length }, matched: true };
	if (char === openFence.char && seq.length >= openFence.len && rest === "") {
		return { next: null, matched: true };
	}
	return { next: openFence, matched: false };
}

/** 预览态清洗：剥离标题末尾可能残留的隐藏 ref 注释与 [fact]/[judgment] 机器标签，保持与 SOUL.md 一致的纯 Markdown。 */
export function cleanMemoryMarkdownForPreview(markdown: string): string {
	const lines = markdown.replaceAll("\r\n", "\n").split("\n");
	let openFence: FenceState = null;
	return lines
		.map((line) => {
			const fence = matchFenceToggle(line, openFence);
			if (fence.matched) {
				openFence = fence.next;
				return line;
			}
			if (openFence) return line;
			const h2 = /^##\s+(.+)$/u.exec(line);
			if (!h2) return line;
			const meta = parseEntryHeading(h2[1] ?? "", "global");
			return meta.title ? `## ${meta.title}` : line;
		})
		.join("\n");
}

interface ActiveSection {
	layer: MemoryLayer;
	refKey: string | null;
	title: string;
	claim: MemoryClaim;
	claimExplicit: boolean;
	body: string[];
}

function finalizeSection(active: ActiveSection | null, out: ParsedMemorySection[]): void {
	if (!active || (!active.title && !active.refKey)) return;
	out.push({
		layer: active.layer,
		refKey: active.refKey,
		title: active.title,
		claim: active.claim,
		claimExplicit: active.claimExplicit,
		body: trimBlankLines(active.body),
	});
}

/** 将编辑后的整篇 MEMORY.md 文档解析为小节列表。 */
export function parseUnifiedMemoryDoc(
	markdown: string,
	defaultLayer: MemoryLayer = "global",
): ParsedMemorySection[] {
	const lines = markdown.replaceAll("\r\n", "\n").split("\n");
	const sections: ParsedMemorySection[] = [];
	let currentLayer: MemoryLayer = defaultLayer;
	let openFence: FenceState = null;
	let active: ActiveSection | null = null;

	for (const line of lines) {
		const fence = matchFenceToggle(line, openFence);
		if (fence.matched) {
			openFence = fence.next;
			if (active) active.body.push(line);
			continue;
		}
		if (openFence) {
			if (active) active.body.push(line);
			continue;
		}
		const h1 = /^#\s+(.+)$/u.exec(line);
		const detected = h1 ? detectLayerHeading(h1[1] ?? "") : null;
		if (detected) {
			finalizeSection(active, sections);
			active = null;
			currentLayer = detected;
			continue;
		}
		const h2 = /^##\s+(.+)$/u.exec(line);
		if (h2) {
			finalizeSection(active, sections);
			active = { ...parseEntryHeading(h2[1] ?? "", currentLayer), body: [] };
			continue;
		}
		if (active) active.body.push(line);
	}
	finalizeSection(active, sections);
	return sections;
}
