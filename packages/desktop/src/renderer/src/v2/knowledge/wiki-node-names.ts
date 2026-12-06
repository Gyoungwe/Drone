import { type ResourceBriefInput, resourceBriefKey } from "@drone/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { getPi } from "../../api";
import { useBriefStore } from "../skills/brief-store";
import type { WikiNode } from "./types";

const STORAGE_KEY = "drone.v2.wikiNodeZhNames.v1";
const CJK_RE = /[\u3400-\u9fff]/u;
const EXT_RE = /\.(?:html?|markdown|md|pdf|txt|docx?|csv|tsv|h5ad|json|ya?ml)$/iu;
const LEAD_FLUFF_RE = /^(?:用于|提供|关于|这是|介绍|实现|支持)/u;
const TRAIL_PUNCT_RE = /[。，；：、.!?,;:]+$/u;

interface CachedNodeName {
	zh: string;
	sig: string;
}

type NodeNameCache = Record<string, CachedNodeName>;

function readCache(): NodeNameCache {
	try {
		const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
		if (!raw) return {};
		const parsed = JSON.parse(raw) as unknown;
		return parsed && typeof parsed === "object" ? (parsed as NodeNameCache) : {};
	} catch {
		return {};
	}
}

function writeCache(cache: NodeNameCache): void {
	try {
		globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(cache));
	} catch {
		// localStorage 不可用时静默降级
	}
}

/** 本地人性化标题清洗：剥离外层 [[...]]、目录路径与常见扩展名，连字符转空格并适度截断。 */
export function sanitizeWikiNodeTitle(slug: string, maxLen = 24): string {
	let text = slug.trim();
	if (text.startsWith("[[") && text.endsWith("]]")) text = text.slice(2, -2).trim();
	const pipe = text.indexOf("|");
	if (pipe >= 0) text = text.slice(pipe + 1).trim() || text.slice(0, pipe).trim();
	const lastSlash = Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"));
	if (lastSlash >= 0 && lastSlash < text.length - 1) text = text.slice(lastSlash + 1);
	text = text.replace(EXT_RE, "");
	text = text.replaceAll(/[-_]+/gu, " ").replaceAll(/\s+/gu, " ").trim();
	if (!text) return slug.trim() || "未命名节点";
	return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1).trimEnd()}…`;
}

/** 将轻量模型返回的中文简介裁剪为 ≤12 字的图谱节点短名。 */
export function formatConciseZhName(raw: string, maxLen = 12): string {
	const firstClause = raw
		.trim()
		.split(/[。；;\n]/u)[0]
		?.trim();
	let cleaned = (firstClause ?? raw.trim()).replace(TRAIL_PUNCT_RE, "").trim();
	if (cleaned.length > maxLen) {
		cleaned = cleaned.replace(LEAD_FLUFF_RE, "").trim();
	}
	if (!cleaned) return "";
	return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

export function nodeSignature(node: Pick<WikiNode, "slug" | "kind" | "summary">): string {
	return `${node.slug}\u0000${node.kind}\u0000${node.summary.slice(0, 120)}`;
}

/** 构造复用于轻量简介模型（useBriefStore / generateResourceBriefs）的节点请求项。 */
export function wikiNodeBriefInput(node: WikiNode): ResourceBriefInput {
	const clean = sanitizeWikiNodeTitle(node.slug, 64);
	const desc = [
		`请为知识图谱节点生成一个不超过12字的精炼中文名称（只输出短名，不要句号）。`,
		`原名: ${clean}`,
		node.kind ? `类别: ${node.kind}` : "",
		node.summary ? `摘要: ${node.summary.slice(0, 300)}` : "",
	]
		.filter(Boolean)
		.join(" | ");
	return {
		kind: "tool",
		id: `wiki-node/${node.id}`,
		name: clean,
		description: desc.slice(0, 1800),
	};
}

function needsModelZhName(node: WikiNode): boolean {
	const cleaned = sanitizeWikiNodeTitle(node.slug, 48);
	// 已经是简洁中文名则无需再浪费模型请求
	return !(CJK_RE.test(cleaned) && cleaned.length <= 12);
}

/**
 * 为图谱节点解析展示名称：
 * 1) 优先取轻量模型生成并缓存的 ≤12 字精炼中文名；
 * 2) 尚未返回或无轻量模型时，立即可用地回退到 sanitizeWikiNodeTitle，绝不裸露 [[xxx.html]]。
 */
export function useWikiNodeNames(nodes: readonly WikiNode[]): ReadonlyMap<string, string> {
	const [cache, setCache] = useState<NodeNameCache>(() => readCache());
	const briefs = useBriefStore((s) => s.briefs);
	const requestedRef = useRef<Set<string>>(new Set());

	const pendingInputs = useMemo(() => {
		const list: ResourceBriefInput[] = [];
		for (const node of nodes) {
			if (!needsModelZhName(node)) continue;
			const sig = nodeSignature(node);
			const hit = cache[node.id];
			if (hit && hit.sig === sig && hit.zh) continue;
			const input = wikiNodeBriefInput(node);
			const key = resourceBriefKey(input);
			if (briefs[key]?.fresh) continue;
			list.push(input);
		}
		return list;
	}, [nodes, cache, briefs]);

	useEffect(() => {
		if (pendingInputs.length === 0) return;
		const pi = getPi() as Partial<ReturnType<typeof getPi>> | undefined;
		if (typeof pi?.getResourceBriefs !== "function") return;
		const fresh = pendingInputs.filter((input) => !requestedRef.current.has(resourceBriefKey(input)));
		if (fresh.length === 0) return;
		for (const input of fresh) requestedRef.current.add(resourceBriefKey(input));
		void useBriefStore
			.getState()
			.load(fresh)
			.catch(() => undefined);
	}, [pendingInputs]);

	useEffect(() => {
		let changed = false;
		const next: NodeNameCache = { ...cache };
		for (const node of nodes) {
			const input = wikiNodeBriefInput(node);
			const brief = briefs[resourceBriefKey(input)];
			if (!brief?.fresh || !brief.zh) continue;
			const zh = formatConciseZhName(brief.zh, 12);
			if (!zh) continue;
			const sig = nodeSignature(node);
			if (next[node.id]?.zh !== zh || next[node.id]?.sig !== sig) {
				next[node.id] = { zh, sig };
				changed = true;
			}
		}
		if (changed) {
			setCache(next);
			writeCache(next);
		}
	}, [nodes, briefs, cache]);

	return useMemo(() => {
		const map = new Map<string, string>();
		for (const node of nodes) {
			const sig = nodeSignature(node);
			const input = wikiNodeBriefInput(node);
			const brief = briefs[resourceBriefKey(input)];
			const fromBrief = brief?.fresh && brief.zh ? formatConciseZhName(brief.zh, 12) : "";
			const fromCache = cache[node.id]?.sig === sig ? cache[node.id]?.zh : "";
			map.set(node.id, fromBrief || fromCache || sanitizeWikiNodeTitle(node.slug, 22));
		}
		return map;
	}, [nodes, briefs, cache]);
}
