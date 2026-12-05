import { basenameOf } from "@drone/shared";
import { ResourceSidebar } from "../../components/diff/ResourceSidebar";
import { PanelRightIcon } from "../../components/icons";
import { useT } from "../../i18n";
import { type ResourcePreviewTarget, useUiStore } from "../../stores/ui";
import { askTrashConfirm } from "../product-confirms";
import { SyncPanel, type SyncPanelProps } from "./SyncPanel";

/** 右侧栏开合按钮（保留兼容导出） */
export function PaneToggle({ open, onClick }: { open: boolean; onClick: () => void }) {
	const t = useT();
	const label = open ? t("message.v2.panel.close") : t("message.v2.panel.show");
	return (
		<button
			type="button"
			className="workbench-nav-collapse v2-pane-toggle"
			onClick={onClick}
			title={label}
			aria-label={label}
			aria-expanded={open}
		>
			<PanelRightIcon size={16} />
		</button>
	);
}

/** 打开产物/文件预览时的单行顶栏：左侧「← 返回」，中间严格单行省略号显示产物/文件名 */
export function PreviewPaneHeader({ target, onBack }: { target: ResourcePreviewTarget; onBack: () => void }) {
	const t = useT();
	const title = target.label?.trim() || basenameOf(target.href) || t("message.v2.panel.preview");
	return (
		<div className="v2-preview-head" data-testid="v2-preview-header">
			<button
				type="button"
				className="v2-preview-back"
				onClick={onBack}
				data-testid="v2-preview-back"
				aria-label={t("message.v2.panel.backToSidebar")}
			>
				<span aria-hidden="true">←</span>
				<span>{t("message.v2.panel.back")}</span>
			</button>
			<span className="v2-preview-head-title" title={title} data-testid="v2-preview-title">
				{title}
			</span>
		</div>
	);
}

/** 会话右栏内容区：有预览目标时展示产物/文件预览，否则展示统一单栏（Task + 文件 + 上下文）。 */
export function SidePaneContent(sync: SyncPanelProps) {
	const preview = useUiStore((s) => s.resourcePreview);
	if (preview) {
		return (
			<div className="v2-preview" data-testid="v2-preview">
				<ResourceSidebar target={preview} confirmTrash={askTrashConfirm} hideHeaderTitle />
			</div>
		);
	}
	return <SyncPanel {...sync} />;
}

/** 独立使用的会话右侧栏组件（默认无标题单栏；打开预览时显示单行文件名与返回按钮）。 */
export function SidePane({ onClose, ...sync }: SyncPanelProps & { onClose: () => void }) {
	const preview = useUiStore((s) => s.resourcePreview);
	const clearPreview = useUiStore((s) => s.clearResourcePreview);
	return (
		<aside className="v2-pane" data-testid="v2-side-pane" data-mode={preview ? "preview" : "panel"}>
			{preview ? (
				<div className="v2-pane-tabs">
					<PreviewPaneHeader target={preview} onBack={clearPreview} />
					<PaneToggle open onClick={onClose} />
				</div>
			) : (
				<div className="v2-pane-head-minimal">
					<PaneToggle open onClick={onClose} />
				</div>
			)}
			<SidePaneContent {...sync} />
		</aside>
	);
}
