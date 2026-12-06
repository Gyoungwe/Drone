import type { MemoryEntryView, MemorySourceQuery } from "@drone/shared";
import { useCallback, useState } from "react";
import { getPi } from "../../api";
import { useMemoryPage } from "../../components/memory/use-memory-page";
import { useKnowledgeStore } from "../../stores/knowledge";
import { useSessionsStore } from "../../stores/sessions";

/** 记忆层的真实数据：项目空间指定的项目或当前会话目录（与旧记忆页同源）下两层记忆，按页内搜索词过滤。 */

export type MemoryPage = ReturnType<typeof useMemoryPage>;

export interface MemoryLayerData {
	cwd: string | null;
	page: MemoryPage;
	/** 本项目一层；没打开项目或日常空间时为 null（只有全局层） */
	project: MemoryEntryView[] | null;
	global: MemoryEntryView[];
	/** 两层合计（标签页计数用，不受搜索影响） */
	total: number;
}

export function matchesQuery(entry: MemoryEntryView, query: string): boolean {
	const q = query.trim().toLowerCase();
	if (!q) return true;
	const sourceText = (entry.sources ?? []).map((s) => `${s.kind} ${s.ref} ${s.label ?? ""}`).join(" ");
	return `${entry.title} ${entry.description} ${entry.body} ${sourceText}`.toLowerCase().includes(q);
}

/** B4a：按来源反查记忆条目（`window.pi.memoryFindBySource`），仅在提交来源过滤时查询。 */
export function useMemorySourceSearch(cwd: string | null) {
	const [activeQuery, setActiveQuery] = useState<MemorySourceQuery | null>(null);
	const [results, setResults] = useState<MemoryEntryView[] | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const search = useCallback(
		async (query: MemorySourceQuery) => {
			const ref = query.ref.trim();
			if (!ref) {
				setActiveQuery(null);
				setResults(null);
				setError(null);
				return;
			}
			const normalized: MemorySourceQuery = query.kind ? { kind: query.kind, ref } : { ref };
			setActiveQuery(normalized);
			setLoading(true);
			setError(null);
			try {
				const matched = await getPi().memoryFindBySource(cwd, normalized);
				setResults(matched);
			} catch (err) {
				setError(err instanceof Error ? err.message : String(err));
				setResults([]);
			} finally {
				setLoading(false);
			}
		},
		[cwd],
	);

	const clear = useCallback(() => {
		setActiveQuery(null);
		setResults(null);
		setError(null);
	}, []);

	return { activeQuery, results, loading, error, search, clear };
}

export function useMemoryLayer(): MemoryLayerData {
	const sessionCwd = useSessionsStore((s) => s.cwd);
	// 项目空间跳进来时看指定项目，否则跟随当前会话目录
	const target = useKnowledgeStore((s) => s.targetCwd);
	const cwd = target ?? sessionCwd;
	const page = useMemoryPage(cwd);
	const entries = page.entries;
	const project = cwd && entries?.projectAvailable ? (entries.project ?? []) : null;
	const global = entries?.global ?? [];
	return { cwd, page, project, global, total: (project?.length ?? 0) + global.length };
}

export function entryKey(entry: MemoryEntryView): string {
	const ref = entry.ref;
	return `${ref.layer}:${ref.kind}:${ref.kind === "file" ? ref.file : String(ref.id)}`;
}
