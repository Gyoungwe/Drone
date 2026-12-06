import type { MemoryCreateInput, MemoryEditPatch, MemoryEntryView } from "@drone/shared";
import {
	cleanMemoryMarkdownForPreview,
	type MemoryClaim,
	type MemoryLayer,
	type ParsedMemorySection,
	parseUnifiedMemoryDoc,
	refKeyOf,
	serializeScopedMemoryDoc,
	serializeUnifiedMemoryDoc,
	type UnifiedMemoryInput,
} from "./unified-memory-parse";

export {
	cleanMemoryMarkdownForPreview,
	type MemoryLayer,
	type ParsedMemorySection,
	parseUnifiedMemoryDoc,
	refKeyOf,
	serializeScopedMemoryDoc,
	serializeUnifiedMemoryDoc,
	type UnifiedMemoryInput,
};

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
