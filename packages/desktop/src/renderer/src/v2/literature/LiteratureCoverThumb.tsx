import { useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { loadPdfDocumentFromData } from "../../lib/pdf-engine";
import { removeStorageItem } from "../../lib/storage";
import { categoryLabel, derivePublicationMasthead, type LiteratureCategory } from "./literature-categories";
import { useLitCopy } from "./literature-copy";
import type { BookshelfItem } from "./literature-storage";

const LEGACY_LOCALSTORAGE_KEY = "drone:v2:lit:cover-cache";
const IDB_NAME = "drone-lit-cover-cache";
const IDB_STORE = "covers";
const MAX_STORED_COVERS = 48;
const MAX_MEMORY_COVERS = 48;
const MAX_CONCURRENT_COVERS = 2;
const TARGET_THUMB_WIDTH = 420;

const memoryCoverCache = new Map<string, string>();
const inflightCoverLoads = new Map<string, Promise<string | null>>();
const coverQueueState = { active: 0, waiters: [] as Array<() => void> };
const idbState: { dbPromise: Promise<IDBDatabase | null> | null; legacyCleared: boolean } = {
	dbPromise: null,
	legacyCleared: false,
};

function clearLegacyLocalStorageOnce(): void {
	if (idbState.legacyCleared) return;
	idbState.legacyCleared = true;
	removeStorageItem(LEGACY_LOCALSTORAGE_KEY);
}

function openCoverDb(): Promise<IDBDatabase | null> {
	clearLegacyLocalStorageOnce();
	if (typeof indexedDB === "undefined") return Promise.resolve(null);
	if (idbState.dbPromise) return idbState.dbPromise;
	idbState.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
		const fail = () => {
			idbState.dbPromise = null;
			resolve(null);
		};
		try {
			const req = indexedDB.open(IDB_NAME, 1);
			req.onupgradeneeded = () => {
				const db = req.result;
				if (!db.objectStoreNames.contains(IDB_STORE)) {
					db.createObjectStore(IDB_STORE, { keyPath: "path" });
				}
			};
			req.onsuccess = () => {
				const db = req.result;
				db.onclose = () => {
					idbState.dbPromise = null;
				};
				db.onversionchange = () => {
					db.close();
					idbState.dbPromise = null;
				};
				resolve(db);
			};
			req.onerror = fail;
			req.onblocked = fail;
		} catch {
			fail();
		}
	});
	return idbState.dbPromise;
}

function setMemoryCover(path: string, dataUrl: string): void {
	if (memoryCoverCache.size >= MAX_MEMORY_COVERS) {
		const oldest = memoryCoverCache.keys().next().value;
		if (oldest !== undefined) memoryCoverCache.delete(oldest);
	}
	memoryCoverCache.set(path, dataUrl);
}

async function readCoverFromIdb(path: string): Promise<string | null> {
	const db = await openCoverDb();
	if (!db) return null;
	return new Promise<string | null>((resolve) => {
		let settled = false;
		const finish = (value: string | null) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};
		try {
			const tx = db.transaction(IDB_STORE, "readonly");
			tx.onabort = () => finish(null);
			tx.onerror = () => finish(null);
			const req = tx.objectStore(IDB_STORE).get(path);
			req.onsuccess = () => {
				const rec = req.result as { dataUrl?: unknown } | undefined;
				const url =
					typeof rec?.dataUrl === "string" && rec.dataUrl.startsWith("data:image/") ? rec.dataUrl : null;
				if (url) setMemoryCover(path, url);
				finish(url);
			};
			req.onerror = () => finish(null);
		} catch {
			finish(null);
		}
	});
}

async function writeCoverToIdb(path: string, dataUrl: string): Promise<void> {
	setMemoryCover(path, dataUrl);
	const db = await openCoverDb();
	if (!db) return;
	try {
		const tx = db.transaction(IDB_STORE, "readwrite");
		const store = tx.objectStore(IDB_STORE);
		store.put({ path, dataUrl, at: Date.now() });
		const allReq = store.getAll();
		allReq.onsuccess = () => {
			const rows = (allReq.result as Array<{ path: string; at?: number }>) ?? [];
			if (rows.length <= MAX_STORED_COVERS) return;
			rows.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
			for (const stale of rows.slice(0, rows.length - MAX_STORED_COVERS)) store.delete(stale.path);
		};
	} catch {
		// ignore quota / transaction errors
	}
}

async function withCoverConcurrencyLimit<T>(work: () => Promise<T>): Promise<T> {
	if (coverQueueState.active >= MAX_CONCURRENT_COVERS) {
		await new Promise<void>((resolve) => coverQueueState.waiters.push(resolve));
	}
	coverQueueState.active += 1;
	try {
		return await work();
	} finally {
		coverQueueState.active -= 1;
		coverQueueState.waiters.shift()?.();
	}
}

/** 离屏渲染 PDF 第 1 页真实首页缩略图（含期刊刊头、标题、作者与首页配图），转轻量 JPEG 存入 IndexedDB。 */
async function renderPdfFirstPageThumb(path: string, cwd?: string): Promise<string | null> {
	const mem = memoryCoverCache.get(path);
	if (mem) return mem;
	const existing = inflightCoverLoads.get(path);
	if (existing) return existing;

	const job = withCoverConcurrencyLimit(async (): Promise<string | null> => {
		const persisted = await readCoverFromIdb(path);
		if (persisted) return persisted;
		let loadingTask: ReturnType<typeof loadPdfDocumentFromData> | null = null;
		let pdf: Awaited<ReturnType<typeof loadPdfDocumentFromData>["promise"]> | null = null;
		const canvas = document.createElement("canvas");
		try {
			const pi = getPi();
			if (typeof pi?.previewFile !== "function") return null;
			const res = await pi.previewFile(path, cwd, false);
			if (!res?.data) return null;
			loadingTask = loadPdfDocumentFromData(res.data);
			pdf = await loadingTask.promise;
			const page = await pdf.getPage(1);
			try {
				const base = page.getViewport({ scale: 1 });
				const scale = Math.min(1.5, Math.max(0.35, TARGET_THUMB_WIDTH / Math.max(1, base.width)));
				const viewport = page.getViewport({ scale });
				canvas.width = Math.max(1, Math.floor(viewport.width));
				canvas.height = Math.max(1, Math.floor(viewport.height));
				const ctx = canvas.getContext("2d");
				if (!ctx) return null;
				ctx.fillStyle = "#ffffff";
				ctx.fillRect(0, 0, canvas.width, canvas.height);
				await page.render({ canvas, canvasContext: ctx, viewport }).promise;
				const dataUrl = canvas.toDataURL("image/jpeg", 0.86);
				if (dataUrl.startsWith("data:image/")) {
					void writeCoverToIdb(path, dataUrl);
					return dataUrl;
				}
				return null;
			} finally {
				page.cleanup();
			}
		} catch {
			return null;
		} finally {
			canvas.width = 0;
			canvas.height = 0;
			if (pdf) await pdf.cleanup().catch(() => undefined);
			if (loadingTask) await loadingTask.destroy().catch(() => undefined);
		}
	});

	const tracked = job.finally(() => {
		if (inflightCoverLoads.get(path) === tracked) inflightCoverLoads.delete(path);
	});
	inflightCoverLoads.set(path, tracked);
	return tracked;
}

export function clearCoverThumbCacheForTest(): void {
	memoryCoverCache.clear();
	inflightCoverLoads.clear();
	idbState.dbPromise = null;
	idbState.legacyCleared = false;
}

export interface LiteratureCoverThumbProps {
	item: BookshelfItem;
	category: LiteratureCategory;
	progressPct: number | null;
}

/** 1 : 1.38 学术纸张比例书封：PDF 异步渲染第 1 页真实首页截图，MD 呈现出版物级极简排版封面。 */
export function LiteratureCoverThumb({ item, category, progressPct }: LiteratureCoverThumbProps) {
	const copy = useLitCopy();
	const isPdf = item.ext === "PDF" || /\.pdf$/iu.test(item.path);
	const rootRef = useRef<HTMLDivElement>(null);
	const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
	const [thumbUrl, setThumbUrl] = useState<string | null>(() =>
		isPdf ? (memoryCoverCache.get(item.path) ?? null) : null,
	);

	useEffect(() => {
		setThumbUrl(isPdf ? (memoryCoverCache.get(item.path) ?? null) : null);
	}, [isPdf, item.path]);

	useEffect(() => {
		if (!isPdf || thumbUrl || visible) return;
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
	}, [isPdf, thumbUrl, visible]);

	useEffect(() => {
		if (!isPdf || !visible || thumbUrl) return;
		let cancelled = false;
		void renderPdfFirstPageThumb(item.path, item.cwd).then((url) => {
			if (!cancelled && url) setThumbUrl(url);
		});
		return () => {
			cancelled = true;
		};
	}, [isPdf, item.cwd, item.path, thumbUrl, visible]);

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
				<img src={thumbUrl} alt="" className="v2-lit-cover-img" data-testid="lit-shelf-cover-img" />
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
