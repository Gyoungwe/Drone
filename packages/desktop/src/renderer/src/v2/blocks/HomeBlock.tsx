import { useEffect, useState } from "react";
import { HomeGreeting } from "../../components/chat/EmptyState";
import { MeadowLine } from "../../components/ui/MeadowLine";
import { useUiStore } from "../../stores/ui";
import { MobileHomeItemsStrip } from "../mobile/MobileHomeItemsStrip";
import { useIsMobileLayout } from "../mobile/use-mobile-layout";
import { WorkbenchShell } from "../shell/WorkbenchShell";
import { ItemsPanel } from "./ItemsPanel";
import { ResearchComposer } from "./ResearchComposer";

/**
 * V2 新任务首页：沿用之前的方案（衬线时钟 + 日期 + 问候 + 介绍，与旧首页同一个 HomeGreeting 模板）
 * → 研究输入框（ResearchComposer，项目 / 主助手 / 权限在输入框底栏）→ 与启动动画同一片静止草坪（MeadowLine）。
 * 去掉每日发现、主页卡片与插件主页区（负责人要求）。输入框可发起会话，故 AppV2 必须同时挂 ConfirmLayer。
 */
export function HomeBlock() {
	const [now, setNow] = useState(() => new Date());
	const isMobile = useIsMobileLayout();

	useEffect(() => {
		useUiStore.getState().setPanelOpen(false);
		const timer = setInterval(() => setNow(new Date()), 1000);
		return () => clearInterval(timer);
	}, []);

	return (
		<WorkbenchShell>
			<section className="v2-home" data-testid="v2-home">
				<div className="v2-home-stack">
					<HomeGreeting now={now} />
					<div className="v2-home-input">
						<ResearchComposer />
						<MeadowLine className="v2-home-meadow" />
						{isMobile ? <MobileHomeItemsStrip /> : <ItemsPanel />}
					</div>
				</div>
			</section>
		</WorkbenchShell>
	);
}
