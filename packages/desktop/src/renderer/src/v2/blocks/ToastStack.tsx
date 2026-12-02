import { CloseIcon } from "../../components/icons";
import { type MessageKey, useT } from "../../i18n";
import { useToastsStore } from "../../stores/toasts";
import { PopupText } from "./PopupText";

/**
 * V2 消息提示条（右上角，自动消失；store 层 4.5s）：状态点 + 标题 + 说明（轻量 Markdown），
 * 与确认弹窗、权限卡同一套面板与字体。只承接不用当场处理的通知。
 */
export function ToastStack() {
	const t = useT();
	const toasts = useToastsStore((s) => s.toasts);
	const dismiss = useToastsStore((s) => s.dismiss);
	if (toasts.length === 0) return null;
	return (
		<div className="v2-toasts" aria-live="polite" aria-relevant="additions">
			{toasts.map((toast) => (
				<div
					key={toast.id}
					className="v2-pop v2-toast"
					role={toast.severity === "error" ? "alert" : "status"}
					data-testid="v2-toast"
				>
					<span className={`v2-dot v2-dot-${toast.severity}`} aria-hidden="true" />
					<div className="v2-toast-body">
						<p className="v2-toast-title">{t(toast.titleKey as MessageKey)}</p>
						{toast.detail && <PopupText text={toast.detail} className="v2-toast-detail" />}
					</div>
					<button
						type="button"
						className="v2-toast-x"
						aria-label={t("common.close")}
						onClick={() => dismiss(toast.id)}
					>
						<CloseIcon />
					</button>
				</div>
			))}
		</div>
	);
}
