import type { TrustOption, TrustRequest } from "@drone/shared";
import { useT } from "../../i18n";
import { EditorialModal, type EditorialModalAction } from "../ui/EditorialModal";

/**
 * 项目信任确认（EditorialModal 模板）：添加项目 / 创建会话前确认是否加载项目本地资源（.pi/ 扩展、skills 等）。
 * 必须作答：没有 ×、Esc 与点遮罩无效；底部左侧显示还有几个项目在排队。
 */
export function TrustDialog({
	requests,
	onRespond,
}: {
	requests: TrustRequest[];
	onRespond: (requestId: string, optionIndex: number) => void;
}) {
	const t = useT();
	const request = requests[0];
	if (!request) return null;

	// 「不信任」在左、「信任」在右（主按钮）
	const actions: EditorialModalAction[] = [...request.options.keys()]
		.sort(
			(a, b) => (request.options[a]?.key === "trust" ? 1 : 0) - (request.options[b]?.key === "trust" ? 1 : 0),
		)
		.map((index) => {
			const option = request.options[index] as TrustOption;
			return {
				label: option.key === "trust" ? t("trust.trust") : t("trust.deny"),
				variant: option.key === "trust" ? "primary" : "secondary",
				onClick: () => onRespond(request.id, index),
			};
		});

	return (
		<EditorialModal
			open
			title={t("trust.title")}
			tone="warn"
			badgeText={t("trust.eyebrow")}
			size="sm"
			role="alertdialog"
			testId="trust-dialog"
			closeOnBackdropClick={false}
			footerHint={requests.length > 1 ? t("trust.queued", { count: requests.length - 1 }) : ""}
			actions={actions}
		>
			<p className="em-path">{request.cwd}</p>
			<p>{t("trust.message")}</p>
		</EditorialModal>
	);
}
