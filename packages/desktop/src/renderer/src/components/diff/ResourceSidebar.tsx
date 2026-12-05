import "./resource-reader.css";
import {
	filePreviewDirectory,
	formatBytes,
	isLocalResourceTarget,
	type ResourcePreviewResult,
	resourceFormat,
	resourceHeadingId,
	splitResourceLink,
} from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import type { ResourcePreviewTarget } from "../../stores/ui";
import { useUiStore } from "../../stores/ui";
import { CloseIcon } from "../icons";
import { PreviewHost } from "../preview/PreviewHost";
import { hasSourceTab, pdfPageFromFragment } from "../preview/preview-registry";
import { contextMenuHandler } from "../ui/ContextMenu";
import { buildFileMenu, type ConfirmTrash } from "../ui/file-menu";

function isWeb(href: string): boolean {
	return /^https?:\/\//i.test(href);
}

function isExternalProtocol(href: string): boolean {
	return !isLocalResourceTarget(href);
}

function dataUrl(result: ResourcePreviewResult): string | null {
	return result.data ? `data:${result.mimeType};base64,${result.data}` : null;
}

export function ResourceSidebar({
	target,
	confirmTrash,
	hideHeaderTitle = false,
}: {
	target: ResourcePreviewTarget;
	/** 删除确认（V2 传产品弹窗）；缺省系统框 */
	confirmTrash?: ConfirmTrash;
	/** V2 预览顶栏已单行展示文件名时隐藏内部重复标题，仅保留紧凑操作按钮 */
	hideHeaderTitle?: boolean;
}) {
	const t = useT();
	const setPanelOpen = useUiStore((s) => s.setPanelOpen);
	const showDiff = useUiStore((s) => s.showDiffSidebar);
	const openPreview = useUiStore((s) => s.openResourcePreview);
	const openLiteratureReader = useUiStore((s) => s.openLiteratureReader);
	const [mode, setMode] = useState<"preview" | "source">("preview");
	const [zoom, setZoom] = useState(1);
	const [imageError, setImageError] = useState(false);
	const [navigationError, setNavigationError] = useState("");
	const [result, setResult] = useState<ResourcePreviewResult | null>(null);
	const [error, setError] = useState<string | null>(null);
	const web = isWeb(target.href);
	const externalProtocol = isExternalProtocol(target.href);

	useEffect(() => {
		setResult(null);
		setError(null);
		setMode("preview");
		setZoom(1);
		setImageError(false);
		setNavigationError("");
		if (web || externalProtocol) return;
		let cancelled = false;
		void getPi()
			.previewFile(target.href, target.cwd, target.confineToCwd)
			.then((next) => {
				if (!cancelled) setResult(next);
			})
			.catch((err) => {
				if (!cancelled) setError(err instanceof Error ? err.message : String(err));
			});
		return () => {
			cancelled = true;
		};
	}, [target.href, target.cwd, target.confineToCwd, web, externalProtocol]);

	useEffect(() => {
		if (!result || !target.fragment || mode !== "preview") return;
		document.getElementById(resourceHeadingId(target.fragment))?.scrollIntoView({ block: "start" });
	}, [result, target.fragment, mode]);

	const openExternal = () =>
		void getPi()
			.openResourceExternal(target.href, target.cwd, target.confineToCwd)
			.catch((e) => setNavigationError(String(e.message || e)));
	const navigate = (href: string, label?: string) => {
		if (!href || (!isLocalResourceTarget(href) && !/^(?:https?|mailto|obsidian|zotero):/i.test(href))) {
			setNavigationError(t("resource.viewer.unsupportedLink"));
			return;
		}
		const destination = isLocalResourceTarget(href) ? splitResourceLink(href) : { href };
		// 受限的预览里点开的链接仍限在原来的工作目录内（相对链接按工作目录解析，不出这个目录）。
		openPreview(
			target.confineToCwd
				? { ...destination, label, cwd: target.cwd, confineToCwd: true }
				: { ...destination, label, cwd: result ? filePreviewDirectory(result.path) : target.cwd },
		);
	};
	const title = target.label || result?.name || target.href;
	const src = result ? dataUrl(result) : null;
	const format = resourceFormat(result?.name || "");
	const initialPage = pdfPageFromFragment(target.fragment);
	const canDeepRead = Boolean(
		result && !web && !externalProtocol && /\.(pdf|md|markdown)$/i.test(result.path),
	);

	return (
		<>
			<div className={`diff-side-head border-b border-border${hideHeaderTitle ? " is-compact-actions" : ""}`}>
				<button type="button" className="resource-back" onClick={showDiff}>
					{t("resource.backToChanges")}
				</button>
				{!hideHeaderTitle && (
					/* biome-ignore lint/a11y/noStaticElementInteractions: right-click menu duplicates toolbar actions */
					<span
						className="resource-title"
						title={title}
						onContextMenu={
							result
								? contextMenuHandler(() =>
										buildFileMenu({ path: result.path, cwd: target.cwd }, t, confirmTrash),
									)
								: undefined
						}
					>
						{title}
					</span>
				)}
				{canDeepRead && result && (
					<button
						type="button"
						className="resource-open"
						title={t("resource.openInLiteratureHint")}
						data-testid="resource-open-literature"
						onClick={() =>
							openLiteratureReader({
								path: result.path,
								title,
								page: initialPage,
								cwd: target.cwd,
							})
						}
					>
						{t("resource.openInLiterature")}
					</button>
				)}
				<button type="button" className="resource-open" onClick={openExternal}>
					{t("resource.openExternal")}
				</button>
				<button
					type="button"
					className="diff-side-close"
					onClick={() => setPanelOpen(false)}
					aria-label={t("common.close")}
				>
					<CloseIcon />
				</button>
			</div>
			<div className="resource-address" title={target.href}>
				{target.href}
			</div>
			{result && (
				<div className="resource-reader-toolbar">
					<span className="resource-format">
						{result.kind === "text"
							? format.label
							: result.previewKind && result.previewKind !== "binary" && result.kind === "binary"
								? (result.name.split(".").pop() || result.previewKind).toUpperCase()
								: result.kind.toUpperCase()}
					</span>
					{hasSourceTab(result) && (
						<>
							<button type="button" aria-pressed={mode === "preview"} onClick={() => setMode("preview")}>
								{t("resource.viewer.preview")}
							</button>
							<button type="button" aria-pressed={mode === "source"} onClick={() => setMode("source")}>
								{t("resource.viewer.source")}
							</button>
						</>
					)}
					{result.kind === "image" && mode === "preview" && (
						<>
							<button
								type="button"
								aria-label={t("resource.viewer.zoomOut")}
								onClick={() => setZoom((z) => Math.max(0.5, z - 0.25))}
							>
								−
							</button>
							<button type="button" onClick={() => setZoom(1)}>
								{Math.round(zoom * 100)}%
							</button>
							<button
								type="button"
								aria-label={t("resource.viewer.zoomIn")}
								onClick={() => setZoom((z) => Math.min(3, z + 0.25))}
							>
								＋
							</button>
						</>
					)}
				</div>
			)}
			{navigationError && (
				<p role="alert" className="resource-notice">
					{navigationError}
				</p>
			)}
			{result?.truncated && (
				<p className="resource-notice" role="status">
					{result.kind === "text" ? t("resource.viewer.textTruncated") : t("resource.viewer.mediaTruncated")}
				</p>
			)}
			<div className="resource-body" aria-busy={!web && !externalProtocol && !result && !error}>
				{web ? (
					<iframe className="resource-frame" src={target.href} title={title} referrerPolicy="no-referrer" />
				) : externalProtocol ? (
					<div className="resource-empty" role="alert">
						<div>{t("resource.externalProtocol")}</div>
						<button type="button" className="resource-primary" onClick={openExternal}>
							{t("resource.openExternal")}
						</button>
					</div>
				) : error ? (
					<div className="resource-empty">
						<div>{t("resource.previewFailed")}</div>
						<div className="resource-error">{error}</div>
						<button type="button" className="resource-primary" onClick={openExternal}>
							{t("resource.openExternal")}
						</button>
					</div>
				) : !result ? (
					<div className="resource-empty" role="status" aria-live="polite">
						{t("resource.loading")}
					</div>
				) : (
					<PreviewHost
						result={result}
						src={src}
						initialPage={initialPage}
						mode={mode}
						zoom={zoom}
						imageError={imageError}
						onImageError={() => setImageError(true)}
						onNavigate={navigate}
						source={{ href: target.href, cwd: target.cwd }}
					/>
				)}
			</div>
			{result && (
				<div className="resource-meta">
					<span>{result.name}</span>
					<span>
						{formatBytes(result.size)}
						{result.compression && t("resource.viewer.compressed")}
					</span>
					{result.encoding && <span>{result.encoding}</span>}
					{result.compression && <span>{t("resource.viewer.gzipExcerpt")}</span>}
					<span>{result.mimeType}</span>
					{result.truncated && <span>{t("resource.truncated")}</span>}
				</div>
			)}
		</>
	);
}
