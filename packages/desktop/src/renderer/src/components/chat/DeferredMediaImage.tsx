import type { ImageInput } from "@drone/shared";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { imageSrc } from "./ImagePreview";

type VisibilityCallback = (visible: boolean) => void;

const observerState: { observer: IntersectionObserver | null } = { observer: null };
const visibilityListeners = new Map<Element, VisibilityCallback>();

function ensureMediaObserver(): IntersectionObserver | null {
	if (observerState.observer) return observerState.observer;
	if (typeof IntersectionObserver === "undefined") return null;
	observerState.observer = new IntersectionObserver(
		(entries) => {
			for (const entry of entries) {
				const cb = visibilityListeners.get(entry.target);
				if (cb) cb(entry.isIntersecting);
			}
		},
		{ rootMargin: "300px 0px", threshold: 0 },
	);
	return observerState.observer;
}

function observeMediaVisibility(element: Element, callback: VisibilityCallback): () => void {
	const observer = ensureMediaObserver();
	if (!observer) {
		callback(true);
		return () => undefined;
	}
	visibilityListeners.set(element, callback);
	observer.observe(element);
	return () => {
		visibilityListeners.delete(element);
		observerState.observer?.unobserve(element);
		if (visibilityListeners.size === 0) {
			observerState.observer?.disconnect();
			observerState.observer = null;
		}
	};
}

/** 仅测试用：重置共享媒体 IntersectionObserver */
export function resetSharedMediaObserverForTest(): void {
	visibilityListeners.clear();
	observerState.observer?.disconnect();
	observerState.observer = null;
}

export interface DeferredMediaImageProps {
	image: ImageInput;
	alt: string;
	className?: string;
	placeholderClassName?: string;
}

/**
 * 展示型大图按需解码组件：
 * - 共享单实例 IntersectionObserver（rootMargin 300px）：进入视口附近才挂载 <img> 并 `decoding="async"` 解码；
 * - 离屏远端时退回等宽高比占位骨架（使用后端解析的 `width`/`height` 保持 `aspect-ratio`），防止回滚抖动（CLS = 0）。
 */
export function DeferredMediaImage({
	image,
	alt,
	className = "",
	placeholderClassName = "",
}: DeferredMediaImageProps) {
	const hostRef = useRef<HTMLSpanElement>(null);
	const [nearViewport, setNearViewport] = useState(() => typeof IntersectionObserver === "undefined");
	const [loaded, setLoaded] = useState(false);

	useEffect(() => {
		const el = hostRef.current;
		if (!el) return;
		return observeMediaVisibility(el, (visible) => {
			setNearViewport(visible);
			if (!visible) setLoaded(false);
		});
	}, []);

	const hasDimensions =
		typeof image.width === "number" &&
		image.width > 0 &&
		typeof image.height === "number" &&
		image.height > 0;
	const hasExplicitWidthClass = /(?:^|\s)w-/.test(className);
	const boxStyle: CSSProperties | undefined = hasDimensions
		? { aspectRatio: `${image.width} / ${image.height}` }
		: undefined;
	const placeholderStyle: CSSProperties | undefined =
		!hasExplicitWidthClass && hasDimensions
			? { width: `${image.width}px`, aspectRatio: `${image.width} / ${image.height}` }
			: undefined;
	const fallbackPlaceholderSize = !hasExplicitWidthClass && !hasDimensions ? " h-24 w-36" : "";
	const src = imageSrc(image);

	return (
		<span
			ref={hostRef}
			style={boxStyle}
			data-testid="deferred-media-frame"
			data-media-visible={nearViewport ? "true" : "false"}
			className={`relative block overflow-hidden bg-hover/60 ${placeholderClassName}`}
		>
			{nearViewport ? (
				<img
					src={src}
					alt={alt}
					width={hasDimensions ? image.width : undefined}
					height={hasDimensions ? image.height : undefined}
					loading="lazy"
					decoding="async"
					onLoad={() => setLoaded(true)}
					className={`${className} transition-opacity duration-150 ${loaded ? "opacity-100" : "opacity-90"}`}
				/>
			) : (
				<span
					aria-hidden="true"
					data-testid="deferred-media-placeholder"
					style={placeholderStyle}
					className={`block ${className}${fallbackPlaceholderSize}`}
				/>
			)}
		</span>
	);
}
