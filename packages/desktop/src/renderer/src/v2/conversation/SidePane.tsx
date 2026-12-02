import { useEffect, useState } from "react";
import { ResourceSidebar } from "../../components/diff/ResourceSidebar";
import { CloseIcon } from "../../components/icons";
import { useT } from "../../i18n";
import { useUiStore } from "../../stores/ui";
import { SyncPanel, type SyncPanelProps } from "./SyncPanel";

type Tab = "side" | "preview";

/**
 * 会话页右侧栏：「边栏」（本轮过程，SyncPanel）与「预览」同级，顶部细线标签切换。
 * 点对话里的超链接（Markdown / 交付卡 → useUiStore.openResourcePreview）自动切到预览；
 * 预览复用旧界面的资源阅读器 ResourceSidebar（本地文件按类型预览、网页、外部协议），外观由 conversation.css 换成 V2；
 * 关掉预览回到边栏。× 收起整个右侧栏。
 */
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
				<button
					type="button"
					className="v2-icon-btn v2-pane-close"
					onClick={onClose}
					aria-label={t("message.v2.panel.close")}
				>
					<CloseIcon />
				</button>
			</div>
			{showing === "preview" && preview ? (
				<div className="v2-preview" data-testid="v2-preview">
					<ResourceSidebar target={preview} />
				</div>
			) : (
				<SyncPanel {...sync} />
			)}
		</aside>
	);
}
