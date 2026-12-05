import type {
	LiteratureTargetLanguage,
	LiteratureTranslateMode,
	LiteratureTranslateResult,
} from "@drone/shared";
import {
	type Dispatch,
	type MutableRefObject,
	type SetStateAction,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import { getPi } from "../../api";
import type { ActiveSelection } from "../knowledge/use-reader-highlights";
import { useTranslationModelStore } from "./translation-model-store";

const CACHE_LIMIT = 64;

export interface InlineTranslationState {
	text: string;
	mode: LiteratureTranslateMode;
	pageOrRange: string;
	top: number;
	left: number;
	containerWidth?: number;
	loading: boolean;
	error: string | null;
	result: LiteratureTranslateResult | null;
	fromCache: boolean;
}

class TranslationLruCache {
	private readonly map = new Map<string, LiteratureTranslateResult>();

	get(key: string): LiteratureTranslateResult | undefined {
		const hit = this.map.get(key);
		if (!hit) return undefined;
		this.map.delete(key);
		this.map.set(key, hit);
		return hit;
	}

	set(key: string, value: LiteratureTranslateResult): void {
		if (this.map.has(key)) this.map.delete(key);
		this.map.set(key, value);
		if (this.map.size > CACHE_LIMIT) {
			const oldest = this.map.keys().next().value;
			if (oldest !== undefined) this.map.delete(oldest);
		}
	}

	clear(): void {
		this.map.clear();
	}
}

const sharedTranslationCache = new TranslationLruCache();

export function clearInlineTranslationCache(): void {
	sharedTranslationCache.clear();
}

function buildCacheKey(
	text: string,
	mode: LiteratureTranslateMode,
	modelKey: string,
	targetLanguage: LiteratureTargetLanguage,
): string {
	return `${mode}|${modelKey || "auto"}|${targetLanguage}|${text}`;
}

/** 无界面翻译请求（共享 LRU 缓存），供文献页右栏阅读足迹直接调用。 */
export async function requestLiteratureTranslation(input: {
	text: string;
	mode: LiteratureTranslateMode;
	modelRef: string;
	title?: string;
	targetLanguage?: LiteratureTargetLanguage;
	bypassCache?: boolean;
}): Promise<LiteratureTranslateResult> {
	const { text, mode, modelRef, title, targetLanguage = "zh", bypassCache = false } = input;
	const cacheKey = buildCacheKey(text, mode, modelRef, targetLanguage);
	const cached = bypassCache ? undefined : sharedTranslationCache.get(cacheKey);
	if (cached) return cached;
	const pi = getPi();
	if (typeof pi.translateLiteratureSelection !== "function")
		throw new Error("Translation API is unavailable");
	const result = await pi.translateLiteratureSelection({
		text,
		mode,
		...(title ? { title } : {}),
		targetLanguage,
	});
	sharedTranslationCache.set(cacheKey, result);
	return result;
}

export interface InlineTranslationResultPayload {
	sourceText: string;
	pageOrRange: string;
	mode: LiteratureTranslateMode;
	result: LiteratureTranslateResult;
}

function dispatchTranslationRequest(params: {
	selection: ActiveSelection;
	mode: LiteratureTranslateMode;
	bypassCache: boolean;
	modelRef: string;
	title?: string;
	targetLanguage: LiteratureTargetLanguage;
	abortRef: MutableRefObject<AbortController | null>;
	seqRef: MutableRefObject<number>;
	setActive: Dispatch<SetStateAction<InlineTranslationState | null>>;
	onResultRef: MutableRefObject<((payload: InlineTranslationResultPayload) => void) | undefined>;
}): void {
	const {
		selection,
		mode,
		bypassCache,
		modelRef,
		title,
		targetLanguage,
		abortRef,
		seqRef,
		setActive,
		onResultRef,
	} = params;
	const trimmed = selection.text.trim();
	if (!trimmed) return;

	abortRef.current?.abort();
	abortRef.current = null;
	const seq = ++seqRef.current;
	const cacheKey = buildCacheKey(trimmed, mode, modelRef, targetLanguage);
	const cached = bypassCache ? undefined : sharedTranslationCache.get(cacheKey);
	const base = {
		text: trimmed,
		mode,
		pageOrRange: selection.pageOrRange,
		top: selection.top,
		left: selection.left,
		containerWidth: selection.containerWidth,
	};
	if (cached) {
		setActive({ ...base, loading: false, error: null, result: cached, fromCache: true });
		onResultRef.current?.({ sourceText: trimmed, pageOrRange: selection.pageOrRange, mode, result: cached });
		return;
	}

	const controller = new AbortController();
	abortRef.current = controller;
	setActive({ ...base, loading: true, error: null, result: null, fromCache: false });

	const pi = getPi();
	if (typeof pi.translateLiteratureSelection !== "function") {
		setActive((prev) =>
			prev && seqRef.current === seq
				? { ...prev, loading: false, error: "Translation API is unavailable" }
				: prev,
		);
		return;
	}

	void pi
		.translateLiteratureSelection({ text: trimmed, mode, ...(title ? { title } : {}), targetLanguage })
		.then((result) => {
			if (controller.signal.aborted || seqRef.current !== seq) return;
			sharedTranslationCache.set(cacheKey, result);
			setActive((prev) =>
				prev && seqRef.current === seq
					? { ...prev, loading: false, error: null, result, fromCache: false }
					: prev,
			);
			onResultRef.current?.({ sourceText: trimmed, pageOrRange: selection.pageOrRange, mode, result });
		})
		.catch((error: unknown) => {
			if (controller.signal.aborted || seqRef.current !== seq) return;
			const msg = error instanceof Error ? error.message : String(error);
			setActive((prev) => (prev && seqRef.current === seq ? { ...prev, loading: false, error: msg } : prev));
		});
}

/**
 * Inline selection translation / academic explanation hook:
 * - 64-entry LRU cache keyed by (mode, model, language, text)
 * - AbortController + monotonic sequence guard cancels superseded requests cleanly
 * - Escape key dismisses the active popover
 */
export function useInlineTranslation(opts: {
	title?: string;
	targetLanguage?: LiteratureTargetLanguage;
	onResult?: (payload: InlineTranslationResultPayload) => void;
}) {
	const { title, targetLanguage = "zh", onResult } = opts;
	const modelRef = useTranslationModelStore((s) => s.modelRef);
	const [active, setActive] = useState<InlineTranslationState | null>(null);
	const abortRef = useRef<AbortController | null>(null);
	const seqRef = useRef(0);
	const onResultRef = useRef(onResult);
	onResultRef.current = onResult;

	const close = useCallback(() => {
		seqRef.current += 1;
		abortRef.current?.abort();
		abortRef.current = null;
		setActive(null);
	}, []);

	useEffect(() => () => abortRef.current?.abort(), []);

	useEffect(() => {
		if (!active) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") close();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [active, close]);

	const translate = useCallback(
		(selection: ActiveSelection, mode: LiteratureTranslateMode, bypassCache = false) => {
			dispatchTranslationRequest({
				selection,
				mode,
				bypassCache,
				modelRef,
				title,
				targetLanguage,
				abortRef,
				seqRef,
				setActive,
				onResultRef,
			});
		},
		[modelRef, targetLanguage, title],
	);

	const retry = useCallback(() => {
		if (!active) return;
		translate(
			{
				text: active.text,
				pageOrRange: active.pageOrRange,
				top: active.top,
				left: active.left,
				containerWidth: active.containerWidth,
			},
			active.mode,
			true,
		);
	}, [active, translate]);

	return { active, translate, retry, close };
}
