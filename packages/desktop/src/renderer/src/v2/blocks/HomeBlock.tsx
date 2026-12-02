import { useEffect, useState } from "react";
import { HomeGreeting } from "../../components/chat/EmptyState";
import { Composer } from "../../components/composer/Composer";
import { ProjectBranchPicker } from "../../components/projects/ProjectBranchPicker";
import { MeadowLine } from "../../components/ui/MeadowLine";
import { useUiStore } from "../../stores/ui";

/**
 * V2 新任务首页：沿用之前的方案（衬线时钟 + 日期 + 问候 + 介绍，与旧首页同一个 HomeGreeting 模板）
 * → 居中输入框 → 与启动动画同一片静止草坪（MeadowLine）→ 项目选择。
 * 去掉每日发现、主页卡片与插件主页区（负责人要求）。输入框可发起会话，故 AppV2 必须同时挂 ConfirmLayer。
 */
export function HomeBlock() {
	const [now, setNow] = useState(() => new Date());

	useEffect(() => {
		useUiStore.getState().setPanelOpen(false);
		const timer = setInterval(() => setNow(new Date()), 1000);
		return () => clearInterval(timer);
	}, []);

	return (
		<section className="v2-home" data-testid="v2-home">
			<div className="v2-home-stack">
				<HomeGreeting now={now} />
				<div className="v2-home-input">
					<Composer centered />
					<MeadowLine className="v2-home-meadow" />
					<ProjectBranchPicker />
				</div>
			</div>
		</section>
	);
}
