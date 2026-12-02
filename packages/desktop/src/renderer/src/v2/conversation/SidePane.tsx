import { useEffect, useState } from "react";
import { ResourceSidebar } from "../../components/diff/ResourceSidebar";
import { CloseIcon, PanelRightIcon } from "../../components/icons";
import { useT } from "../../i18n";
import { useUiStore } from "../../stores/ui";
import { askTrashConfirm } from "../product-confirms";
import { SyncPanel, type SyncPanelProps } from "./SyncPanel";

type Tab = "side" | "preview";

/**
 * 会话页右侧栏：「边栏」（本轮过程，SyncPanel）与「预览」同级，顶部细线标签切换。
 * 点对话里的超链接（Markdown / 交付卡 → useUiStore.openResourcePreview）自动切到预览；
 * 预览复用旧界面的资源阅读器 ResourceSidebar（本地文件按类型预览、网页、外部协议），外观由 conversation.css 换成 V2；
 * 关掉预览回到边栏。右上角的开合按钮（PaneToggle）收起整个右侧栏。
 */
/** 右侧栏开合：与左边栏的折叠按钮同一款（同尺寸、同色、悬停同底），图标镜像；开着时在栏顶，收起后在会话顶栏同一位置 */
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

export function SidePane({ onClose, ...sync }: Omit<SyncPanelProps, "onClose"> & { onClose: () => void }) {
	const t = useT();
	const preview = useUiStore((s) => s.resourcePreview);
	const clearPreview = useUiStore((s) => s.clearResourcePreview);
	const [tab, setTab] = useState<Tab>(preview ? "preview" : "side");
	// 新的预览目标到来 → 切到预览；预览被清掉 → 回到边栏
	useEffect(() => setTab(preview ? "preview" : "side"), [preview]);
	const showing: Tab = tab === "preview" && preview ? "preview" : "side";
	return (
		<aside className="v2-pane" data-testid="v2-side-pane" data-tab={showing}>
			<div className="v2-pane-tabs" role="tablist">
				<button
					type="button"
					role="tab"
					aria-selected={showing === "side"}
					className={`v2-pane-tab${showing === "side" ? " is-active" : ""}`}
					onClick={() => setTab("side")}
				>
					{t("message.v2.panel.title")}
				</button>
				{preview && (
					<span className={`v2-pane-tab is-preview${showing === "preview" ? " is-active" : ""}`}>
						<button
							type="button"
							role="tab"
							aria-selected={showing === "preview"}
							onClick={() => setTab("preview")}
						>
							{t("message.v2.panel.preview")}
							<span className="v2-pane-tab-label">{preview.label ?? preview.href}</span>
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
				<PaneToggle open onClick={onClose} />
			</div>
			{showing === "preview" && preview ? (
				<div className="v2-preview" data-testid="v2-preview">
					<ResourceSidebar target={preview} confirmTrash={askTrashConfirm} />
				</div>
			) : (
				<SyncPanel {...sync} />
			)}
		</aside>
	);
}
