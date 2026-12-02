import { EmptyState } from "../../components/chat/EmptyState";

/**
 * 主页积木：负责人确认直接复用旧界面主页（时钟 + 问候 + 居中输入框 + 项目选择），
 * 不要每日发现、主页卡片与插件主页区（如研究插件的「研究工作台」）。旧主页改动两边同步生效。输入框可发起会话，故 AppV2 必须同时挂 ConfirmLayer。
 */
export function HomeBlock() {
	return (
		<section className="v2-home" data-testid="v2-home">
			<EmptyState discovery={false} cards={false} pluginSections={false} />
		</section>
	);
}
