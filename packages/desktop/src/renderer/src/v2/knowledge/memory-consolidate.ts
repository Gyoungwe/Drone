import type { MemoryCreateInput, MemoryEntryRef, MemoryEntryView } from "@drone/shared";

export type MemoryLayerScope = MemoryEntryView["layer"];

export type MemoryThemeKey = "preference" | "bioinfo" | "literature" | "constraint";

export interface MemoryThemeGroup {
	key: MemoryThemeKey;
	label: string;
	entries: MemoryEntryView[];
}

export interface ConsolidationCandidate {
	id: string;
	layer: MemoryLayerScope;
	theme: MemoryThemeKey;
	themeLabel: string;
	reason: "duplicate" | "fragment";
	title: string;
	description: string;
	body: string;
	sourceEntries: MemoryEntryView[];
}

export interface ConsolidationPlan {
	beforeCount: number;
	afterCount: number;
	candidates: ConsolidationCandidate[];
}

export interface ConsolidationSnapshot {
	savedAt: number;
	cwd: string | null;
	createdRefs: MemoryEntryRef[];
	deletedInputs: MemoryCreateInput[];
}

const SNAPSHOT_KEY = "drone.v2.memoryConsolidateSnapshot.v1";

const BIOINFO_RE =
	/\b(?:rna[- ]?seq|deseq2|edger|scanpy|seurat|anndata|h5ad|bam|fastq|vcf|conda|docker|bash|python|rscript|pipeline|workflow|qc|tpm|fpkm)\b|生信|转录组|测序|命令|脚本|流程|质控|单细胞|参数/iu;
const LITERATURE_RE =
	/\b(?:paper|doi|pubmed|citation|literature|review|study|cohort|figure|evidence|reference)\b|文献|论文|综述|结论|实验|引用|证据|期刊/iu;
const PREFERENCE_RE =
	/\b(?:prefer|preference|style|format|tone|language|default|habit|convention)\b|偏好|规范|习惯|默认|风格|格式|语气|中文|英文/iu;

export function memoryThemeLabel(key: MemoryThemeKey, isEn: boolean): string {
	const zh: Record<MemoryThemeKey, string> = {
		preference: "偏好规范",
		bioinfo: "生信流程与命令",
		literature: "文献结论",
		constraint: "项目约束",
	};
	const en: Record<MemoryThemeKey, string> = {
		preference: "Preferences & Style",
		bioinfo: "Bioinfo & Commands",
		literature: "Literature Findings",
		constraint: "Project Constraints",
	};
	return isEn ? en[key] : zh[key];
}

export function classifyMemoryTheme(entry: MemoryEntryView): MemoryThemeKey {
	const corpus = `${entry.title} ${entry.description} ${entry.body} ${entry.type ?? ""}`;
	if (BIOINFO_RE.test(corpus)) return "bioinfo";
	if (LITERATURE_RE.test(corpus) || entry.type === "reference") return "literature";
	if (PREFERENCE_RE.test(corpus) || entry.type === "user" || entry.type === "feedback") return "preference";
	return "constraint";
}

const THEME_ORDER: readonly MemoryThemeKey[] = ["preference", "bioinfo", "literature", "constraint"];

/** 按类别聚合记忆条目，供「主题分组」视图折叠展示。 */
export function groupMemoriesByTheme(entries: readonly MemoryEntryView[], isEn: boolean): MemoryThemeGroup[] {
	const buckets = new Map<MemoryThemeKey, MemoryEntryView[]>();
	for (const entry of entries) {
		const key = classifyMemoryTheme(entry);
		const list = buckets.get(key) ?? [];
		list.push(entry);
		buckets.set(key, list);
	}
	return THEME_ORDER.flatMap((key) => {
		const list = buckets.get(key);
		return list && list.length > 0 ? [{ key, label: memoryThemeLabel(key, isEn), entries: list }] : [];
	});
}

function normalizeText(text: string): string {
	return text
		.toLowerCase()
		.replaceAll(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

function similarity(a: string, b: string): number {
	const sa = new Set(normalizeText(a).split(/\s+/u).filter(Boolean));
	const sb = new Set(normalizeText(b).split(/\s+/u).filter(Boolean));
	if (sa.size === 0 || sb.size === 0) return 0;
	let common = 0;
	for (const token of sa) if (sb.has(token)) common += 1;
	return common / Math.max(sa.size, sb.size);
}

const MAX_MERGED_BODY_CHARS = 18_000;

function buildMergedBody(entries: readonly MemoryEntryView[]): string {
	const seen = new Set<string>();
	const lines: string[] = [];
	let length = 0;
	for (const entry of entries) {
		const raw = (entry.body || entry.description || entry.title).trim();
		const norm = normalizeText(raw);
		if (!raw || seen.has(norm)) continue;
		seen.add(norm);
		const label = entry.title.trim();
		const line = label && !raw.startsWith(label) ? `- **${label}**：${raw}` : `- ${raw}`;
		if (length + line.length + 1 > MAX_MERGED_BODY_CHARS) break;
		lines.push(line);
		length += line.length + 1;
	}
	return lines.join("\n");
}

/** 扫描零碎/重复记忆，生成「整理前 N 条 → 归并后 M 条结构化要点」的合并计划。 */
export function buildConsolidationPlan(
	entries: readonly MemoryEntryView[],
	isEn: boolean,
): ConsolidationPlan {
	const byBucket = new Map<string, MemoryEntryView[]>();
	for (const entry of entries) {
		const theme = classifyMemoryTheme(entry);
		const key = `${entry.layer}:${theme}`;
		const list = byBucket.get(key) ?? [];
		list.push(entry);
		byBucket.set(key, list);
	}

	const candidates: ConsolidationCandidate[] = [];
	for (const [bucketKey, list] of byBucket.entries()) {
		if (list.length < 2) continue;
		const [layer, theme] = bucketKey.split(":") as [MemoryLayerScope, MemoryThemeKey];
		const themeLabel = memoryThemeLabel(theme, isEn);

		// 判断是否存在近似重复或零散短句（长度 < 160 字）
		let hasDup = false;
		for (let i = 0; i < list.length && !hasDup; i += 1) {
			for (let j = i + 1; j < list.length; j += 1) {
				const a = list[i];
				const b = list[j];
				if (a && b && similarity(`${a.title} ${a.body}`, `${b.title} ${b.body}`) >= 0.45) {
					hasDup = true;
					break;
				}
			}
		}
		const fragments = list.filter((e) => (e.body || e.description).length < 180);
		const sourceEntries = hasDup ? list : fragments.length >= 2 ? fragments : [];
		if (sourceEntries.length < 2) continue;

		const scopeLabel = layer === "project" ? (isEn ? "Project" : "本项目") : isEn ? "Global" : "全局";
		candidates.push({
			id: `consolidate-${bucketKey}`,
			layer,
			theme,
			themeLabel,
			reason: hasDup ? "duplicate" : "fragment",
			title: isEn ? `${scopeLabel} · ${themeLabel} Summary` : `${scopeLabel}·${themeLabel}要点汇总`,
			description: isEn
				? `Consolidated from ${sourceEntries.length} fragmented notes`
				: `由 ${sourceEntries.length} 条零碎记忆归并整理`,
			body: buildMergedBody(sourceEntries),
			sourceEntries,
		});
	}

	const savedCount = candidates.reduce((acc, c) => acc + (c.sourceEntries.length - 1), 0);
	return {
		beforeCount: entries.length,
		afterCount: Math.max(0, entries.length - savedCount),
		candidates,
	};
}

export function loadConsolidationSnapshot(expectedCwd?: string | null): ConsolidationSnapshot | null {
	try {
		const raw = globalThis.localStorage?.getItem(SNAPSHOT_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Partial<ConsolidationSnapshot> | null;
		if (
			!parsed ||
			typeof parsed !== "object" ||
			!Array.isArray(parsed.deletedInputs) ||
			!Array.isArray(parsed.createdRefs)
		) {
			return null;
		}
		if (expectedCwd !== undefined && (parsed.cwd ?? null) !== (expectedCwd ?? null)) return null;
		return parsed as ConsolidationSnapshot;
	} catch {
		return null;
	}
}

export function saveConsolidationSnapshot(snapshot: ConsolidationSnapshot | null): void {
	try {
		if (!snapshot) globalThis.localStorage?.removeItem(SNAPSHOT_KEY);
		else globalThis.localStorage?.setItem(SNAPSHOT_KEY, JSON.stringify(snapshot));
	} catch {
		// localStorage 不可用时静默跳过
	}
}
