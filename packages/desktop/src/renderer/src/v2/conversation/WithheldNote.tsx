import { useEffect } from "react";
import { useT } from "../../i18n";
import { useProjectTrustStore } from "../../stores/project-trust";
import { useSessionsStore } from "../../stores/sessions";
import type { WithheldKind } from "./withheld";

/** 当前会话所在项目（草稿取选中的目录） */
function useSessionCwd(): string | null {
	return useSessionsStore((s) => s.sessions.find((x) => x.sessionId === s.activeSessionId)?.cwd ?? s.cwd);
}

/**
 * 「信任这个项目」入口：只在项目确实未受信任时出现（只读查询，不弹窗）；
 * 点了走宿主的信任确认，用户在信任窗里点「信任」才会改。
 */
function TrustProjectAction() {
	const t = useT();
	const cwd = useSessionCwd();
	const state = useProjectTrustStore((s) => (cwd ? s.states[cwd] : undefined));
	useEffect(() => {
		if (cwd) void useProjectTrustStore.getState().refresh(cwd);
	}, [cwd]);
	if (!cwd || !state || state.trusted) return null;
	return (
		<button
			type="button"
			className="v2-link-btn is-strong"
			onClick={() => void useProjectTrustStore.getState().review(cwd)}
			data-testid="v2-withheld-trust"
		>
			{t("message.v2.withheld.trustAction")}
		</button>
	);
}

/**
 * 被宿主拦下的回复：不显示后端占位原句，说明「为什么看不到、该去哪里看」。
 * 正文从未到达界面（安全边界在宿主），这里不提供绕过入口；交付核验没过时，若项目未受信任，
 * 给一个「信任这个项目」的补救入口（走同一个信任确认）。
 */
export function WithheldNote({ kind }: { kind: WithheldKind }) {
	const t = useT();
	return (
		<div className="v2-withheld" role="note" data-testid="v2-withheld" data-kind={kind}>
			<span className="v2-dot v2-dot-warning" aria-hidden="true" />
			<div className="v2-withheld-body">
				<p className="v2-withheld-title">{t("message.v2.withheld.title")}</p>
				<p className="v2-withheld-detail">{t(`message.v2.withheld.${kind}`)}</p>
				{kind === "delivery" && <TrustProjectAction />}
			</div>
		</div>
	);
}
