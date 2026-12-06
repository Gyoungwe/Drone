import { getDocument } from "pdfjs-dist";
import { useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { categoryLabel, derivePublicationMasthead, type LiteratureCategory } from "./literature-categories";
import { useLitCopy } from "./literature-copy";
import type { BookshelfItem } from "./literature-storage";
import { decodeLitPdfData, ensureLitPdfWorker } from "./use-lit-pdf-reader";

const COVER_CACHE_KEY = "drone:v2:lit:cover-cache";
const MAX_STORED_COVERS = 14;
const TARGET_THUMB_WIDTH = 300;

const memoryCoverCache = new Map<string, string>();
const inflightCoverLoads = new Map<string, Promise<string | null>>();

function readStoredCover(path: string): string | null {
	const mem = memoryCoverCache.get(path);
	if (mem) return mem;
	try {
		if (typeof localStorage === "undefined") return null;
		const raw = localStorage.getItem(COVER_CACHE_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as Record<string, string>;
		const hit = parsed?.[path];
		if (typeof hit === "string" && hit.startsWith("data:image/")) {
			memoryCoverCache.set(path, hit);
			return hit;
		}
	} catch {
		// ignore malformed cache
	}
	return null;
}

function writeStoredCover(path: string, dataUrl: string): void {
	memoryCoverCache.set(path, dataUrl);
	try {
		if (typeof localStorage === "undefined") return;
		const raw = localStorage.getItem(COVER_CACHE_KEY);
		const parsed: Record<string, string> = raw ? (JSON.parse(raw) as Record<string, string>) : {};
		const entries = Object.entries(parsed).filter(([k]) => k !== path);
		entries.push([path, dataUrl]);
		const trimmed = Object.fromEntries(entries.slice(-MAX_STORED_COVERS));
		localStorage.setItem(COVER_CACHE_KEY, JSON.stringify(trimmed));
	} catch {
		// ignore quota errors
	}
}

/** 离屏渲染 PDF 第 1 页真实首页缩略图（含期刊刊头、标题、作者与首页配图），转轻量 JPEG 缓存。 */
async function renderPdfFirstPageThumb(path: string, cwd?: string): Promise<string | null> {
	const cached = readStoredCover(path);
	if (cached) return cached;
	const existing = inflightCoverLoads.get(path);
	if (existing) return existing;

	const job = (async (): Promise<string | null> => {
		try {
			const pi = getPi();
			if (typeof pi?.previewFile !== "function") return null;
			const res = await pi.previewFile(path, cwd, false);
			if (!res?.data) return null;
			ensureLitPdfWorker();
			const loadingTask = getDocument({ data: decodeLitPdfData(res.data) });
			const pdf = await loadingTask.promise;
			try {
				const page = await pdf.getPage(1);
				const base = page.getViewport({ scale: 1 });
				const scale = Math.min(1.5, Math.max(0.35, TARGET_THUMB_WIDTH / Math.max(1, base.width)));
				const viewport = page.getViewport({ scale });
				const canvas = document.createElement("canvas");
				canvas.width = Math.max(1, Math.floor(viewport.width));
				canvas.height = Math.max(1, Math.floor(viewport.height));
				const ctx = canvas.getContext("2d");
				if (!ctx) return null;
				ctx.fillStyle = "#ffffff";
				ctx.fillRect(0, 0, canvas.width, canvas.height);
				const task = page.render({ canvas, canvasContext: ctx, viewport });
				await task.promise;
				const dataUrl = canvas.toDataURL("image/jpeg", 0.78);
				if (dataUrl.startsWith("data:image/")) {
					writeStoredCover(path, dataUrl);
					return dataUrl;
				}
				return null;
			} finally {
				await pdf.cleanup().catch(() => undefined);
				await loadingTask.destroy().catch(() => undefined);
			}
		} catch {
			return null;
		} finally {
			inflightCoverLoads.delete(path);
		}
	})();

	inflightCoverLoads.set(path, job);
	return job;
}

export function clearCoverThumbCacheForTest(): void {
	memoryCoverCache.clear();
	inflightCoverLoads.clear();
}

export interface LiteratureCoverThumbProps {
	item: BookshelfItem;
	category: LiteratureCategory;
	progressPct: number | null;
}

/** 1 : 1.38 学术纸张比例书封：PDF 异步渲染第 1 页真实首页截图，MD 呈现出版物级极简排版封面。 */
export function LiteratureCoverThumb({ item, category, progressPct }: LiteratureCoverThumbProps) {
	const copy = useLitCopy();
	const rootRef = useRef<HTMLDivElement>(null);
	const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
	const [thumbUrl, setThumbUrl] = useState<string | null>(() =>
		item.ext === "PDF" ? readStoredCover(item.path) : null,
	);

	useEffect(() => {
		if (item.ext !== "PDF" || thumbUrl || visible) return;
		const el = rootRef.current;
		if (!el || typeof IntersectionObserver === "undefined") {
			setVisible(true);
			return;
		}
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) {
					setVisible(true);
					observer.disconnect();
				}
			},
			{ rootMargin: "120px" },
		);
		observer.observe(el);
		return () => observer.disconnect();
	}, [item.ext, thumbUrl, visible]);

	useEffect(() => {
		if (item.ext !== "PDF" || !visible || thumbUrl) return;
		let cancelled = false;
		void renderPdfFirstPageThumb(item.path, item.cwd).then((url) => {
			if (!cancelled && url) setThumbUrl(url);
		});
		return () => {
			cancelled = true;
		};
	}, [item.cwd, item.ext, item.path, thumbUrl, visible]);

	const masthead = derivePublicationMasthead(item, category);
	const catText = categoryLabel(category, copy);

	return (
		<div
			ref={rootRef}
			className={`v2-lit-cover is-cat-${category}${thumbUrl ? " has-thumb" : ""}`}
			data-testid="lit-shelf-cover"
			data-category={category}
		>
			<div className="v2-lit-cover-band" aria-hidden="true" />
			<div className="v2-lit-cover-spine" aria-hidden="true" />
			{thumbUrl ? (
				<img
					src={thumbUrl}
					alt=""
					className="v2-lit-cover-img"
					loading="lazy"
					data-testid="lit-shelf-cover-img"
				/>
			) : (
				<div className="v2-lit-cover-editorial" aria-hidden="true">
					<div className="v2-lit-cover-masthead">
						<span>{masthead}</span>
						<span>{item.ext}</span>
					</div>
					<div className="v2-lit-cover-rule" />
					<p className="v2-lit-cover-title">{item.title}</p>
					<div className="v2-lit-cover-lines">
						<span />
						<span />
						<span />
					</div>
					<div className="v2-lit-cover-footer">
						<span>{catText}</span>
						{item.totalPages ? <span>{item.totalPages} pp.</span> : null}
					</div>
				</div>
			)}
			{progressPct !== null && (
				<div className="v2-lit-cover-progress" aria-hidden="true">
					<div className="v2-lit-cover-progress-fill" style={{ inlineSize: `${progressPct}%` }} />
				</div>
			)}
		</div>
	);
}
