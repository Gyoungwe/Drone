import { useEffect, useState } from "react";
import { ResourceSidebar } from "../../components/diff/ResourceSidebar";
import { CloseIcon, PanelRightIcon } from "../../components/icons";
import { useT } from "../../i18n";
import { useUiStore } from "../../stores/ui";
import { askTrashConfirm } from "../product-confirms";
import { SyncPanel, type SyncPanelProps } from "./SyncPanel";

export type RightPanelTab = "trace" | "context" | "preview";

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

/** 会话右栏双页签标题栏：「执行轨迹」与「文件与上下文」（有预览目标时附带「预览」页签） */
export function SidePaneTabs({ tab, onTab }: { tab: RightPanelTab; onTab: (next: RightPanelTab) => void }) {
	const t = useT();
	const preview = useUiStore((s) => s.resourcePreview);
	const clearPreview = useUiStore((s) => s.clearResourcePreview);
	const showing: RightPanelTab = tab === "preview" && !preview ? "trace" : tab;
	return (
		<div className="v2-pane-pills" role="tablist">
			<button
				type="button"
				role="tab"
				aria-selected={showing === "trace"}
				className={`v2-pane-pill${showing === "trace" ? " is-active" : ""}`}
				onClick={() => onTab("trace")}
			>
				{t("message.v2.panel.traceTab")}
			</button>
			<button
				type="button"
				role="tab"
				aria-selected={showing === "context"}
				className={`v2-pane-pill${showing === "context" ? " is-active" : ""}`}
				onClick={() => onTab("context")}
			>
				{t("message.v2.panel.contextTab")}
			</button>
			{preview && (
				<span className={`v2-pane-pill-wrap${showing === "preview" ? " is-active" : ""}`}>
					<button
						type="button"
						role="tab"
						aria-selected={showing === "preview"}
						className="v2-pane-pill"
						onClick={() => onTab("preview")}
					>
						<span className="truncate">{preview.label ?? t("message.v2.panel.preview")}</span>
					</button>
					<button
						type="button"
						className="v2-pane-tab-x"
						onClick={clearPreview}
						aria-label={t("message.v2.panel.closePreview")}
						title={t("message.v2.panel.closePreview")}
					>
						<CloseIcon />
					</button>
				</span>
			)}
		</div>
	);
}

/** 会话右栏内容区：按页签切换「执行轨迹」「文件与上下文」「预览」。 */
export function SidePaneContent({ tab, ...sync }: Omit<SyncPanelProps, "view"> & { tab: RightPanelTab }) {
	const preview = useUiStore((s) => s.resourcePreview);
	const showing: RightPanelTab = tab === "preview" && !preview ? "trace" : tab;
	if (showing === "preview" && preview) {
		return (
			<div className="v2-preview" data-testid="v2-preview">
				<ResourceSidebar target={preview} confirmTrash={askTrashConfirm} />
			</div>
		);
	}
	return <SyncPanel {...sync} view={showing === "context" ? "context" : "trace"} />;
}

/** 独立使用的会话右侧栏组件（内置页签状态与关闭按钮）。 */
export function SidePane({
	onClose,
	defaultTab = "trace",
	...sync
}: Omit<SyncPanelProps, "view"> & { onClose: () => void; defaultTab?: RightPanelTab }) {
	const preview = useUiStore((s) => s.resourcePreview);
	const [tab, setTab] = useState<RightPanelTab>(preview ? "preview" : defaultTab);
	useEffect(() => {
		if (preview) setTab("preview");
		else setTab((prev) => (prev === "preview" ? "trace" : prev));
	}, [preview]);
	const showing: RightPanelTab = tab === "preview" && !preview ? "trace" : tab;
	return (
		<aside className="v2-pane" data-testid="v2-side-pane" data-tab={showing}>
			<div className="v2-pane-tabs">
				<SidePaneTabs tab={showing} onTab={setTab} />
				<PaneToggle open onClick={onClose} />
			</div>
			<SidePaneContent {...sync} tab={showing} />
		</aside>
	);
}
