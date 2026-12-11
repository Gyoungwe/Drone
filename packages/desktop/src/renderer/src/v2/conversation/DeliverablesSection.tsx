import { basenameOf, type DeliveredFile, fileTypeOf, localResourceHref } from "@drone/shared";
import { useState } from "react";
import { getPi } from "../../api";
import { contextMenuHandler } from "../../components/ui/ContextMenu";
import { buildFileMenu, type ConfirmTrash } from "../../components/ui/file-menu";
import { useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useUiStore } from "../../stores/ui";
import { CountBadge, Segmented, V2Button } from "../primitives";

export type ArtifactLayoutMode = "grid" | "list";

function extOf(path: string): string {
	const kind = fileTypeOf(path).previewKind;
	if (kind === "pdf") return "PDF";
	if (kind === "svg") return "SVG";
	if (kind === "markdown") return "MD";
	if (kind === "table") return basenameOf(path).toLowerCase().endsWith(".csv") ? "CSV" : "TSV";
	if (kind === "image") return "IMG";
	return basenameOf(path).split(".").pop()?.slice(0, 4).toUpperCase() || "FILE";
}

function extTone(ext: string): string {
	const lower = ext.toLowerCase();
	if (lower === "pdf") return "is-pdf";
	if (lower === "csv" || lower === "tsv") return "is-csv";
	if (lower === "svg") return "is-svg";
	return "is-default";
}

function ArtifactGridCard({
	file,
	cwd,
	onPreview,
	confirmTrash,
}: {
	file: DeliveredFile;
	cwd: string | undefined;
	onPreview: () => void;
	confirmTrash?: ConfirmTrash;
}) {
	const t = useT();
	const ext = extOf(file.path);
	const href = localResourceHref(file.path) ?? file.path;
	const name = file.title || basenameOf(file.path);
	const meta = file.description ?? basenameOf(file.path);
	return (
		<article
			className="v2-art-card"
			onContextMenu={contextMenuHandler(() => buildFileMenu({ path: href, cwd }, t, confirmTrash))}
		>
			<span className={`v2-art-ext ${extTone(ext)}`} aria-hidden="true">
				{ext}
			</span>
			<div className="v2-art-info">
				<span className="v2-art-name" title={file.path}>
					{name}
				</span>
				<span className="v2-art-meta">{meta}</span>
			</div>
			<V2Button size="xs" onClick={onPreview}>
				{t("message.v2.deliverables.preview")}
			</V2Button>
		</article>
	);
}

function ArtifactListRow({
	file,
	cwd,
	onPreview,
	onOpen,
	confirmTrash,
}: {
	file: DeliveredFile;
	cwd: string | undefined;
	onPreview: () => void;
	onOpen: () => void;
	confirmTrash?: ConfirmTrash;
}) {
	const t = useT();
	const ext = extOf(file.path);
	const href = localResourceHref(file.path) ?? file.path;
	const name = file.title || basenameOf(file.path);
	const meta = file.description ?? basenameOf(file.path);
	return (
		<article
			className="v2-art-row"
			onContextMenu={contextMenuHandler(() => buildFileMenu({ path: href, cwd }, t, confirmTrash))}
		>
			<div className="v2-art-row-main">
				<span className={`v2-art-ext is-sm ${extTone(ext)}`} aria-hidden="true">
					{ext}
				</span>
				<span className="v2-art-name is-row" title={file.path}>
					{name}
				</span>
				<span className="v2-art-meta">{meta}</span>
			</div>
			<div className="v2-art-row-actions">
				<V2Button size="xs" onClick={onPreview}>
					{t("message.v2.deliverables.preview")}
				</V2Button>
				<V2Button size="xs" onClick={onOpen}>
					{t("message.v2.deliverables.open")}
				</V2Button>
			</div>
		</article>
	);
}

/** 本轮交付产物区：支持卡片 / 清单视图切换，提供预览、系统打开、全部打开（在访达中显示）。 */
export function DeliverablesSection({
	files,
	sessionId,
	cwd: explicitCwd,
	confirmTrash,
	defaultLayout = "grid",
}: {
	files: DeliveredFile[];
	sessionId: string | null;
	cwd?: string | null;
	confirmTrash?: ConfirmTrash;
	defaultLayout?: ArtifactLayoutMode;
}) {
	const t = useT();
	const [layout, setLayout] = useState<ArtifactLayoutMode>(defaultLayout);
	const storeCwd = useSessionsStore(
		(s) =>
			s.sessions.find((session) => session.sessionId === sessionId)?.cwd ??
			(s.activeSessionId === sessionId ? s.cwd : undefined),
	);
	const cwd = explicitCwd ?? storeCwd;
	const openPreview = useUiStore((s) => s.openResourcePreview);
	if (!files.length) return null;

	const preview = (file: DeliveredFile) => {
		const href = localResourceHref(file.path) ?? file.path;
		openPreview({ href, label: file.title, cwd: cwd ?? undefined });
	};
	const openExternal = (file: DeliveredFile) => {
		void getPi().fileAction("openDefault", file.path, cwd ?? null, null);
	};
	const openAll = () => {
		const first = files[0];
		if (first) void getPi().fileAction("reveal", first.path, cwd ?? null, null);
	};

	return (
		<section className="v2-art" aria-label={t("message.v2.deliverables.title")} data-testid="v2-deliverables">
			<div className="v2-art-head">
				<div className="v2-art-title">
					<span>{t("message.v2.deliverables.title")}</span>
					<CountBadge count={t("message.v2.deliverables.count", { count: files.length })} />
				</div>
				<div className="v2-art-tools">
					<Segmented<ArtifactLayoutMode>
						size="sm"
						label={t("message.v2.deliverables.layoutLabel")}
						value={layout}
						options={[
							{ value: "grid", label: t("message.v2.deliverables.grid") },
							{ value: "list", label: t("message.v2.deliverables.list") },
						]}
						onChange={setLayout}
					/>
					<V2Button size="xs" onClick={openAll}>
						{t("message.v2.deliverables.openAll")}
					</V2Button>
				</div>
			</div>
			{layout === "grid" ? (
				<div className="v2-art-grid" data-layout="grid">
					{files.map((file) => (
						<ArtifactGridCard
							key={file.path}
							file={file}
							cwd={cwd ?? undefined}
							onPreview={() => preview(file)}
							confirmTrash={confirmTrash}
						/>
					))}
				</div>
			) : (
				<div className="v2-art-list" data-layout="list">
					{files.map((file) => (
						<ArtifactListRow
							key={file.path}
							file={file}
							cwd={cwd ?? undefined}
							onPreview={() => preview(file)}
							onOpen={() => openExternal(file)}
							confirmTrash={confirmTrash}
						/>
					))}
				</div>
			)}
		</section>
	);
}
