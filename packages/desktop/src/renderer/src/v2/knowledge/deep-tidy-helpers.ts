import type { DecisionModelSettings } from "@drone/shared";
import type { KbDocument } from "./types";

export type DeepTidyEngine = "jev-cluster" | "full-read";
export type DeepTidyScope = "all" | "subdir";
export type DeepTidyGoalKey = "merge-fragments" | "extract-overview" | "unify-terms";
export type ActiveDecisionEngineKind = "laya-local" | "jev-cloud" | "none";

export interface DecisionEngineInfo {
	kind: ActiveDecisionEngineKind;
	ready: boolean;
	chipLabel: string;
	shortName: string;
	modelId?: string;
}

/** 根据决策模型设置解析当前实际生效的引擎（本地 Laya / 远程 Jev / 回退当前会话主模型）。 */
export function resolveDecisionEngineInfo(
	settings: DecisionModelSettings | null,
	isEn: boolean,
): DecisionEngineInfo {
	if (settings?.enabled && settings.engine === "laya-local") {
		const laya = settings.localLaya;
		const ready =
			!laya ||
			(laya.installed && laya.runtimeReady) ||
			laya.state === "ready-idle" ||
			laya.state === "running";
		if (ready) {
			const modelId = laya?.modelId ?? settings.resolvedModel ?? "laya-local";
			return {
				kind: "laya-local",
				ready: true,
				chipLabel: isEn ? "Local Decision Model (Laya)" : "本地决策模型（Laya）",
				shortName: isEn ? "Local Laya" : "本地决策模型（Laya）",
				modelId,
			};
		}
	}
	if (settings?.enabled && settings.engine !== "laya-local" && settings.apiKeySet) {
		const modelLabel = settings.resolvedModel ?? settings.selectedModel ?? "jev-latest";
		return {
			kind: "jev-cloud",
			ready: true,
			chipLabel: `Jev ${modelLabel}`,
			shortName: "Jev",
			modelId: modelLabel,
		};
	}
	return {
		kind: "none",
		ready: false,
		chipLabel: isEn ? "Current Session Model" : "当前会话主模型",
		shortName: isEn ? "Current Session Model" : "当前会话主模型",
	};
}

export interface VaultScaleEstimate {
	docCount: number;
	totalChars: number;
	estimatedTokens: number;
	subdirs: string[];
}

export interface TopicClusterPreview {
	topic: string;
	docs: { id: string; title: string }[];
	duplicateRisk: boolean;
}

const TOKEN_RATIO_CHARS = 2.4;

/** 估算当前绑定知识库的笔记篇数、字符数与大致模型 Token 消耗规模。 */
export function estimateVaultScale(docs: readonly KbDocument[]): VaultScaleEstimate {
	let totalChars = 0;
	const dirSet = new Set<string>();
	for (const doc of docs) {
		const sectionChars = (doc.readerSections ?? []).reduce(
			(sum, s) => sum + s.heading.length + s.text.length,
			0,
		);
		// 未展开正文时按每篇典型科研笔记约 2400 字符做保守估算
		const bodyChars = sectionChars > 0 ? sectionChars : Math.max(doc.excerpt.length * 4, 2400);
		totalChars += doc.title.length + bodyChars;
		const slash = doc.id.indexOf("/");
		if (slash > 0) dirSet.add(doc.id.slice(0, slash));
	}
	return {
		docCount: docs.length,
		totalChars,
		estimatedTokens: Math.round(totalChars / TOKEN_RATIO_CHARS),
		subdirs: [...dirSet].sort(),
	};
}

function tokenizeTitle(text: string): string[] {
	return text
		.toLowerCase()
		.replaceAll(/\.(?:md|pdf|html?|csv|h5ad)$/gu, "")
		.split(/[\s/_—–·|:：,，()（）[\]]+/u)
		.filter((w) => w.length >= 2);
}

/** 基于标题与目录的轻量主题分簇预检，识别同主题碎片与重名/近似笔记。 */
export function buildClusterPreview(docs: readonly KbDocument[]): TopicClusterPreview[] {
	const buckets = new Map<string, { id: string; title: string }[]>();
	for (const doc of docs) {
		const dir = doc.id.includes("/") ? doc.id.slice(0, doc.id.indexOf("/")) : "";
		const tokens = tokenizeTitle(doc.title);
		const key = dir || tokens[0] || "未分类主题";
		const list = buckets.get(key) ?? [];
		list.push({ id: doc.id, title: doc.title });
		buckets.set(key, list);
	}
	return [...buckets.entries()]
		.map(([topic, items]) => {
			const normalized = items.map((d) => tokenizeTitle(d.title).slice(0, 2).join(" "));
			const duplicateRisk = new Set(normalized).size < normalized.length || items.length >= 3;
			return { topic, docs: items, duplicateRisk };
		})
		.sort((a, b) => b.docs.length - a.docs.length)
		.slice(0, 6);
}

function formatClusterPrompt(opts: {
	scopeText: string;
	estimate: VaultScaleEstimate;
	clusterSummary: string;
	activeGoals: string;
	engineInfo: DecisionEngineInfo;
	isEn: boolean;
}): string {
	const engineMeta =
		opts.engineInfo.modelId && !opts.engineInfo.chipLabel.includes(opts.engineInfo.modelId)
			? `${opts.engineInfo.chipLabel} (${opts.engineInfo.modelId})`
			: opts.engineInfo.chipLabel;
	return [
		opts.isEn
			? `# Deep Vault Content Consolidation (${opts.engineInfo.shortName} Pre-clustering + Deep Read)`
			: `# 知识库深度内容整理（${opts.engineInfo.shortName} 先行聚类 + 精读重组）`,
		`- Scope: ${opts.scopeText}`,
		`- Scale: ${opts.estimate.docCount} notes (~${opts.estimate.estimatedTokens.toLocaleString()} tokens)`,
		`- Decision Engine: ${engineMeta}`,
		"",
		opts.isEn ? "## Pre-clustered Topics" : "## 预检主题分簇",
		opts.clusterSummary,
		"",
		opts.isEn ? "## Goals" : "## 整理目标",
		opts.activeGoals,
		"",
		opts.isEn
			? "Step 1: Verify topic clusters and flag near-duplicate notes first. Step 2: Deep-read full note bodies cluster by cluster and produce a reviewable Diff proposal before modifying any original note."
			: "请按两阶段执行：1）先基于上述分簇核对重复与近似笔记，给出合并映射表；2）按主题簇逐篇精读正文，输出可逐项审核的 Diff 整理草案（修改原文件前必须先呈交审核）。",
	].join("\n");
}

/** 生成派发给知识库助手 / 主会话的深度内容整理 SOP 任务书。 */
export function buildDeepTidyPrompt(opts: {
	engine: DeepTidyEngine;
	scope: DeepTidyScope;
	subdir: string;
	goals: ReadonlySet<DeepTidyGoalKey>;
	estimate: VaultScaleEstimate;
	clusters: readonly TopicClusterPreview[];
	decisionEngine?: DecisionEngineInfo;
	jevModel?: string;
	isEn: boolean;
}): string {
	const goalLabels: Record<DeepTidyGoalKey, string> = opts.isEn
		? {
				"merge-fragments": "Merge fragmented notes on the same topic into cohesive chapters",
				"extract-overview": "Extract executive overview headers and reading index",
				"unify-terms": "Unify terminology and wiki-links while preserving original citations",
			}
		: {
				"merge-fragments": "合并同主题碎片笔记为结构化章节",
				"extract-overview": "为各主题提炼综述头与导航索引",
				"unify-terms": "统一关键术语与双向链接，同时完整保留原文引用",
			};
	const activeGoals = [...opts.goals].map((k) => `- ${goalLabels[k]}`).join("\n");
	const scopeText =
		opts.scope === "subdir" && opts.subdir.trim()
			? opts.isEn
				? `Subdirectory: ${opts.subdir.trim()}`
				: `指定子目录：${opts.subdir.trim()}`
			: opts.isEn
				? "Entire bound vault"
				: "当前已绑定的整个知识库";
	const clusterSummary =
		opts.clusters.length > 0
			? opts.clusters.map((c) => `- [${c.topic}] (${c.docs.length} 篇)`).join("\n")
			: "- (待扫描)";

	if (opts.engine === "jev-cluster") {
		const engineInfo =
			opts.decisionEngine ??
			(opts.jevModel
				? {
						kind: "jev-cloud" as const,
						ready: true,
						chipLabel: `Jev ${opts.jevModel}`,
						shortName: "Jev",
						modelId: opts.jevModel,
					}
				: resolveDecisionEngineInfo(null, opts.isEn));
		return formatClusterPrompt({
			scopeText,
			estimate: opts.estimate,
			clusterSummary,
			activeGoals,
			engineInfo,
			isEn: opts.isEn,
		});
	}

	return [
		opts.isEn ? "# Full-Vault Deep Content Consolidation" : "# 知识库全库精读深度重组",
		`- Scope: ${scopeText}`,
		`- Scale: ${opts.estimate.docCount} notes (~${opts.estimate.estimatedTokens.toLocaleString()} tokens)`,
		"",
		opts.isEn ? "## Goals" : "## 整理目标",
		activeGoals,
		"",
		opts.isEn
			? "Deep-read all notes within scope, synthesize fragmented discussions into structured sections, preserve every original citation/link, and present a Diff review draft before writing."
			: "请逐篇精读范围内的知识库正文，识别重复与零散内容并重组为结构化章节，完整保留原文引用与来源链接，先产出 Diff 审核稿待我确认后再写回。",
	].join("\n");
}
