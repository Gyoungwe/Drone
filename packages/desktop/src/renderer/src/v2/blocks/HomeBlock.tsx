import { useEffect, useState } from "react";
import { formatClock, formatDateLine, greetingSlot } from "../../components/chat/EmptyState";
import { Composer } from "../../components/composer/Composer";
import { ProjectBranchPicker } from "../../components/projects/ProjectBranchPicker";
import { HorizonProgressLine } from "../../components/ui/HorizonProgressLine";
import { WordmarkLockup } from "../../components/ui/WordmarkLockup";
import { useI18nStore, useT } from "../../i18n";
import { useSessionsStore } from "../../stores/sessions";
import { useUiStore } from "../../stores/ui";

/**
 * V2 新任务首页（docs/design/visual-language.md Part III）：
 * 品牌锁字 compact（等宽日期微标 + 状态点 / Drone 字标 / 对称细线副标题）→ 衬线时钟与问候 →
 * 居中输入框 → 极淡静态 1px 草坪线收尾 → 项目选择。去掉每日发现、主页卡片与插件主页区（负责人要求）。
 * 输入框可发起会话，故 AppV2 必须同时挂 ConfirmLayer。
 */
export function HomeBlock() {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const modelsReady = useSessionsStore((s) => s.models.length > 0);
	const [now, setNow] = useState(() => new Date());

	useEffect(() => {
		useUiStore.getState().setPanelOpen(false);
		const timer = setInterval(() => setNow(new Date()), 1000);
		return () => clearInterval(timer);
	}, []);

	return (
		<section className="v2-home" data-testid="v2-home">
			<div className="v2-home-stack">
				<WordmarkLockup
					size="compact"
					eyebrow={formatDateLine(now, language)}
					subtitle={t("home.v2Subtitle")}
					status={modelsReady ? "done" : "idle"}
				/>
				<div className="v2-home-greeting" data-testid="home-greeting">
					<time
						dateTime={now.toISOString()}
						className="v2-home-clock font-serif-sc"
						data-testid="home-live-clock"
					>
						{formatClock(now)}
					</time>
					<h2 className="v2-home-hello font-serif-sc">
						{t(`home.greeting.${greetingSlot(now.getHours())}`)}
					</h2>
				</div>
				<div className="v2-home-input">
					<Composer centered />
					<HorizonProgressLine className="v2-home-meadow" />
					<ProjectBranchPicker />
				</div>
			</div>
		</section>
	);
}
