import { useT } from "../../i18n";
import type { WithheldKind } from "./withheld";

/**
 * 被宿主拦下的回复：不显示后端占位原句，说明「为什么看不到、该去哪里看」。
 * 正文从未到达界面（安全边界在宿主），这里只解释，不提供绕过入口。
 */
export function WithheldNote({ kind }: { kind: WithheldKind }) {
	const t = useT();
	return (
		<div className="v2-withheld" role="note" data-testid="v2-withheld" data-kind={kind}>
			<span className="v2-dot v2-dot-warning" aria-hidden="true" />
			<div className="v2-withheld-body">
				<p className="v2-withheld-title">{t("message.v2.withheld.title")}</p>
				<p className="v2-withheld-detail">{t(`message.v2.withheld.${kind}`)}</p>
			</div>
		</div>
	);
}
