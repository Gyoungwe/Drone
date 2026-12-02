import { KnowledgeUiRoot } from "../components/knowledge/KnowledgeUiRoot";
import { SettingsDialog } from "../components/settings/SettingsDialog";
import { Toaster } from "../components/Toaster";
import { ExampleTaskDialog } from "../components/tasks/ExampleTaskDialog";
import { ContextMenuHost } from "../components/ui/ContextMenu";
import { useAppBootstrap } from "../hooks/use-app-bootstrap";
import { useSessionsStore } from "../stores/sessions";
import { ConfirmLayer } from "./blocks/ConfirmLayer";
import { HomeBlock } from "./blocks/HomeBlock";
import "./v2.css";

/**
 * V2 外壳：全窗口画布 + 顶部拖动条 + 主页积木 + 确认层。积木放 blocks/ 逐步加。
 * 启动链路与旧界面共用（useAppBootstrap，含开屏就绪信号）；
 * 设置 / 示例任务 / 知识库弹层 / 右键菜单 / 提示条是主页卡片会打开的全局宿主。
 */
export function AppV2() {
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	useAppBootstrap(activeSessionId);
	return (
		<div className="v2-canvas" data-testid="app-v2">
			<div className="v2-drag-bar" />
			<main className="v2-stage">
				<HomeBlock />
				<ConfirmLayer sessionId={activeSessionId} />
			</main>
			<SettingsDialog />
			<ExampleTaskDialog />
			<KnowledgeUiRoot />
			<ContextMenuHost />
			<Toaster />
		</div>
	);
}
