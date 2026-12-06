import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ParallelBlock } from "./pdf-layout-blocks";
import { useTranslationModelStore } from "./translation-model-store";
import { requestLiteratureTranslation } from "./use-inline-translation";

const parallelCache = new Map<string, string>();
const putParallelCache = (k: string, v: string) => {
	if (parallelCache.size >= 400) parallelCache.delete(parallelCache.keys().next().value as string);
	parallelCache.set(k, v);
};

export interface ParallelTranslationState {
	translations: Record<string, string>;
	errors: Record<string, string>;
	loadingIds: Record<string, boolean>;
	retranslate: () => void;
}

function runTranslationWorkers(opts: {
	pending: readonly ParallelBlock[];
	paperPath: string;
	paperTitle: string;
	modelRef: string;
	bypassCache: boolean;
	isCancelled: () => boolean;
	onResult: (id: string, translation: string) => void;
	onError: (id: string, msg: string) => void;
	onDone: (id: string) => void;
}) {
	let cursor = 0;
	const worker = async () => {
		while (!opts.isCancelled() && cursor < opts.pending.length) {
			const block = opts.pending[cursor++];
			if (!block) break;
			try {
				const res = await requestLiteratureTranslation({
					text: block.sourceText,
					mode: "translate",
					modelRef: opts.modelRef,
					title: opts.paperTitle,
					bypassCache: opts.bypassCache,
				});
				if (opts.isCancelled()) return;
				putParallelCache(`${opts.paperPath}|${opts.modelRef}|${block.sourceText}`, res.translation);
				opts.onResult(block.id, res.translation);
			} catch (err: unknown) {
				if (!opts.isCancelled()) opts.onError(block.id, err instanceof Error ? err.message : String(err));
			} finally {
				if (!opts.isCancelled()) opts.onDone(block.id);
			}
		}
	};
	void Promise.all([worker(), worker()]);
}

export function useParallelBlockTranslations(
	paperPath: string,
	paperTitle: string,
	blocks: readonly ParallelBlock[],
): ParallelTranslationState {
	const modelRef = useTranslationModelStore((s) => s.modelRef);
	const [translations, setTranslations] = useState<Record<string, string>>({});
	const [errors, setErrors] = useState<Record<string, string>>({});
	const [loadingIds, setLoadingIds] = useState<Record<string, boolean>>({});
	const [nonce, setNonce] = useState(0);
	const bypassNextRef = useRef(false);

	const translatable = useMemo(
		() => blocks.filter((b) => b.role !== "figure" && b.sourceText.trim().length > 0),
		[blocks],
	);
	const retranslate = useCallback(() => {
		for (const block of translatable) parallelCache.delete(`${paperPath}|${modelRef}|${block.sourceText}`);
		bypassNextRef.current = true;
		setTranslations({});
		setErrors({});
		setNonce((n) => n + 1);
	}, [modelRef, paperPath, translatable]);

	useEffect(() => {
		void nonce;
		let cancelled = false;
		const bypassCache = bypassNextRef.current;
		bypassNextRef.current = false;
		const initial: Record<string, string> = {};
		const pending: ParallelBlock[] = [];
		for (const block of translatable) {
			const cached = parallelCache.get(`${paperPath}|${modelRef}|${block.sourceText}`);
			if (cached) initial[block.id] = cached;
			else pending.push(block);
		}
		setTranslations(initial);
		setErrors({});
		if (pending.length === 0) {
			setLoadingIds({});
			return;
		}
		setLoadingIds(Object.fromEntries(pending.map((b) => [b.id, true])));
		runTranslationWorkers({
			pending,
			paperPath,
			paperTitle,
			modelRef,
			bypassCache,
			isCancelled: () => cancelled,
			onResult: (id, translation) => setTranslations((prev) => ({ ...prev, [id]: translation })),
			onError: (id, msg) => setErrors((prev) => ({ ...prev, [id]: msg })),
			onDone: (id) =>
				setLoadingIds((prev) => {
					const { [id]: _, ...rest } = prev;
					return rest;
				}),
		});
		return () => {
			cancelled = true;
		};
	}, [modelRef, nonce, paperPath, paperTitle, translatable]);

	return { translations, errors, loadingIds, retranslate };
}

export function useParallelScrollSync() {
	const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
	const leftRef = useRef<HTMLDivElement>(null);
	const rightRef = useRef<HTMLDivElement>(null);
	const rightBlockRefs = useRef<Map<number, HTMLDivElement>>(new Map());
	const syncingRef = useRef<"left" | "right" | null>(null);
	const suppressRightUntil = useRef(0);
	const onHover = useCallback((index: number, source: "left" | "right") => {
		setHoveredIndex(index);
		if (source === "left") {
			suppressRightUntil.current = Date.now() + 450;
			rightBlockRefs.current.get(index)?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
		}
	}, []);
	const onLeave = useCallback((index: number) => setHoveredIndex((cur) => (cur === index ? null : cur)), []);
	const syncScroll = useCallback((source: "left" | "right") => {
		if (source === "right" && Date.now() < suppressRightUntil.current) return;
		if (syncingRef.current && syncingRef.current !== source) return;
		const [from, to] =
			source === "left" ? [leftRef.current, rightRef.current] : [rightRef.current, leftRef.current];
		if (!from || !to) return;
		const [maxFrom, maxTo] = [from.scrollHeight - from.clientHeight, to.scrollHeight - to.clientHeight];
		if (maxFrom <= 0 || maxTo <= 0) return;
		syncingRef.current = source;
		to.scrollTop = (from.scrollTop / maxFrom) * maxTo;
		requestAnimationFrame(() => {
			if (syncingRef.current === source) syncingRef.current = null;
		});
	}, []);
	return { hoveredIndex, leftRef, rightRef, rightBlockRefs, onHover, onLeave, syncScroll };
}
