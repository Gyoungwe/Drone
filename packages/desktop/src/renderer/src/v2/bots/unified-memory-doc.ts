import type { MemoryCreateInput, MemoryEditPatch, MemoryEntryView } from "@drone/shared";

export type MemoryLayer = "global" | "project";
type MemoryClaim = "fact" | "judgment";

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

export interface UnifiedMemoryDiff {
	readonly edits: ReadonlyArray<{ entry: MemoryEntryView; patch: MemoryEditPatch }>;
	readonly creates: readonly MemoryCreateInput[];
	readonly deletes: readonly MemoryEntryView[];
}

export interface UnifiedMemorySyncOps {
	readonly edit: (entry: MemoryEntryView, patch: MemoryEditPatch) => Promise<void>;
	readonly create: (input: MemoryCreateInput) => Promise<void>;
	readonly remove: (entry: MemoryEntryView) => Promise<void>;
}

export interface UnifiedMemorySyncResult {
	readonly edited: number;
	readonly created: number;
	readonly deleted: number;
	readonly cancelled: boolean;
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

/** 预览态清洗：剥离标题末尾可能残留的隐藏 ref 注释与 [fact]/[judgment] 机器标签，保持与 SOUL.md 一致的纯 Markdown。 */
export function cleanMemoryMarkdownForPreview(markdown: string): string {
	const lines = markdown.replaceAll("\r\n", "\n").split("\n");
	let openFence: { char: "`" | "~"; len: number } | null = null;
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

function matchFenceToggle(
	line: string,
	openFence: { char: "`" | "~"; len: number } | null,
): { next: { char: "`" | "~"; len: number } | null; matched: boolean } {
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

/** 将编辑后的整篇 MEMORY.md 文档解析为小节列表。 */
export function parseUnifiedMemoryDoc(
	markdown: string,
	defaultLayer: MemoryLayer = "global",
): ParsedMemorySection[] {
	const lines = markdown.replaceAll("\r\n", "\n").split("\n");
	const sections: ParsedMemorySection[] = [];
	let currentLayer: MemoryLayer = defaultLayer;
	let openFence: { char: "`" | "~"; len: number } | null = null;
	let active: {
		layer: MemoryLayer;
		refKey: string | null;
		title: string;
		claim: MemoryClaim;
		claimExplicit: boolean;
		body: string[];
	} | null = null;

	const flush = () => {
		if (!active) return;
		if (active.title || active.refKey) {
			sections.push({
				layer: active.layer,
				refKey: active.refKey,
				title: active.title,
				claim: active.claim,
				claimExplicit: active.claimExplicit,
				body: trimBlankLines(active.body),
			});
		}
		active = null;
	};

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
		if (h1) {
			const detected = detectLayerHeading(h1[1] ?? "");
			if (detected) {
				flush();
				currentLayer = detected;
				continue;
			}
		}
		const h2 = /^##\s+(.+)$/u.exec(line);
		if (h2) {
			flush();
			const meta = parseEntryHeading(h2[1] ?? "", currentLayer);
			active = { ...meta, body: [] };
			continue;
		}
		if (active) active.body.push(line);
	}
	flush();
	return sections;
}

function normalizeBody(body: string | undefined): string {
	return (body ?? "").replaceAll("\r\n", "\n").trim();
}

function matchExistingEntry(
	sec: ParsedMemorySection,
	byKey: ReadonlyMap<string, MemoryEntryView>,
	originalEntries: readonly MemoryEntryView[],
	seen: ReadonlySet<string>,
): MemoryEntryView | undefined {
	if (sec.refKey) {
		const exact = byKey.get(sec.refKey);
		if (exact && !seen.has(sec.refKey)) return exact;
		return undefined;
	}
	if (sec.title) {
		const byTitle = originalEntries.find(
			(entry) =>
				entry.layer === sec.layer && !seen.has(refKeyOf(entry)) && (entry.title ?? "").trim() === sec.title,
		);
		if (byTitle) return byTitle;
	}
	if (sec.body) {
		return originalEntries.find(
			(entry) =>
				entry.layer === sec.layer && !seen.has(refKeyOf(entry)) && normalizeBody(entry.body) === sec.body,
		);
	}
	return undefined;
}

function preMatchSections(
	parsed: readonly ParsedMemorySection[],
	byKey: ReadonlyMap<string, MemoryEntryView>,
	originalEntries: readonly MemoryEntryView[],
): { matched: Array<MemoryEntryView | undefined>; seen: Set<string> } {
	const matched = new Array<MemoryEntryView | undefined>(parsed.length);
	const seen = new Set<string>();
	const lock = (index: number, hit: MemoryEntryView | undefined) => {
		if (!hit || seen.has(refKeyOf(hit))) return;
		seen.add(refKeyOf(hit));
		matched[index] = hit;
	};
	for (let i = 0; i < parsed.length; i++) {
		const sec = parsed[i];
		if (!sec) continue;
		if (sec.refKey) lock(i, byKey.get(sec.refKey));
		else if (sec.title) {
			lock(
				i,
				originalEntries.find(
					(e) =>
						e.layer === sec.layer &&
						!seen.has(refKeyOf(e)) &&
						(e.title ?? "").trim() === sec.title &&
						normalizeBody(e.body) === sec.body,
				),
			);
		}
	}
	for (let i = 0; i < parsed.length; i++) {
		const sec = parsed[i];
		if (!sec || matched[i] || sec.refKey || !sec.title) continue;
		lock(
			i,
			originalEntries.find(
				(e) => e.layer === sec.layer && !seen.has(refKeyOf(e)) && (e.title ?? "").trim() === sec.title,
			),
		);
	}
	return { matched, seen };
}

/** 对比编辑后的 MEMORY.md 与原有条目，算出需要原地修改、新增和删除的操作集合。 */
export function diffUnifiedMemoryDoc(
	editedMarkdown: string,
	originalEntries: readonly MemoryEntryView[],
	options: { projectAvailable: boolean; scope?: MemoryLayer },
): UnifiedMemoryDiff {
	const scopedOriginal = options.scope
		? originalEntries.filter((entry) => entry.layer === options.scope)
		: originalEntries;
	const byKey = new Map<string, MemoryEntryView>();
	for (const entry of scopedOriginal) byKey.set(refKeyOf(entry), entry);

	const defaultLayer: MemoryLayer = options.scope ?? (options.projectAvailable ? "project" : "global");
	const rawParsed = parseUnifiedMemoryDoc(editedMarkdown, defaultLayer);
	const parsed = options.scope
		? rawParsed.map((sec) => ({ ...sec, layer: options.scope as MemoryLayer }))
		: rawParsed;
	const { matched, seen } = preMatchSections(parsed, byKey, scopedOriginal);

	const edits: Array<{ entry: MemoryEntryView; patch: MemoryEditPatch }> = [];
	const creates: MemoryCreateInput[] = [];

	for (let i = 0; i < parsed.length; i++) {
		const sec = parsed[i];
		if (!sec) continue;
		const existing = matched[i] ?? matchExistingEntry(sec, byKey, scopedOriginal, seen);
		if (existing) {
			seen.add(refKeyOf(existing));
			const origTitle = (existing.title ?? "").trim();
			const nextTitle = sec.title || origTitle;
			const origClaim: MemoryClaim = existing.claim ?? existing.reviewAs ?? "fact";
			const nextClaim: MemoryClaim = sec.claimExplicit ? sec.claim : origClaim;
			const origBody = normalizeBody(existing.body);
			if (nextTitle !== origTitle || sec.body !== origBody || nextClaim !== origClaim) {
				edits.push({
					entry: existing,
					patch: { title: nextTitle, body: sec.body, claim: nextClaim },
				});
			}
		} else if (sec.title) {
			const layer: MemoryLayer =
				options.scope ?? (sec.layer === "project" && !options.projectAvailable ? "global" : sec.layer);
			creates.push({
				layer,
				kind: "file",
				type: "project",
				title: sec.title,
				body: sec.body,
				claim: sec.claim,
			});
		}
	}

	const deletes = scopedOriginal.filter((entry) => !seen.has(refKeyOf(entry)));
	return { edits, creates, deletes };
}

/** 无损双向同步：把整篇 MEMORY.md 的增删改写回底层条目存储，保持底层格式不变。 */
export async function syncUnifiedMemoryDoc(
	editedMarkdown: string,
	originalEntries: readonly MemoryEntryView[],
	ops: UnifiedMemorySyncOps,
	options: {
		projectAvailable: boolean;
		scope?: MemoryLayer;
		confirmDelete?: (entries: readonly MemoryEntryView[]) => Promise<boolean>;
	},
): Promise<UnifiedMemorySyncResult> {
	const diff = diffUnifiedMemoryDoc(editedMarkdown, originalEntries, {
		projectAvailable: options.projectAvailable,
		scope: options.scope,
	});
	if (diff.deletes.length > 0 && options.confirmDelete) {
		const ok = await options.confirmDelete(diff.deletes);
		if (!ok) return { edited: 0, created: 0, deleted: 0, cancelled: true };
	}
	for (const item of diff.edits) await ops.edit(item.entry, item.patch);
	for (const item of diff.creates) await ops.create(item);
	for (const item of diff.deletes) await ops.remove(item);
	return {
		edited: diff.edits.length,
		created: diff.creates.length,
		deleted: diff.deletes.length,
		cancelled: false,
	};
}

/** 提取中栏 MEMORY.md 卡片的前两行摘要。 */
export function unifiedMemorySummary(entries: readonly MemoryEntryView[]): string {
	return entries
		.slice(0, 2)
		.map((entry) => {
			const firstBody = (entry.body ?? "")
				.split("\n")
				.map((line) => line.trim())
				.find((line) => line && !line.startsWith("#"));
			return firstBody ? `${entry.title}：${firstBody}` : entry.title;
		})
		.join(" · ");
}
