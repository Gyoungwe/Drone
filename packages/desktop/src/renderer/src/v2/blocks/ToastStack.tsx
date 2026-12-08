import { useEffect, useRef } from "react";
import { CloseIcon } from "../../components/icons";
import { hideManualPopover, showManualPopover } from "../../components/ui/popover-layer";
import { type MessageKey, useI18nStore, useT } from "../../i18n";
import { localizeRuntimeMessage } from "../../i18n/localize-runtime-message";
import { type AppToast, useToastsStore } from "../../stores/toasts";
import { formatExtensionNotice } from "../extension-notice";
import { PopupText } from "./PopupText";

/** 标题 + 说明：扩展通知（插件原文）整理成「分类标题 · 来源 · 要点 · 明细」，其余照常渲染并双语本地化 */
function ToastBody({ toast }: { toast: AppToast }) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const notice =
		toast.titleKey === "toast.extensionNotification" && toast.detail
			? formatExtensionNotice(toast.detail, language)
			: undefined;
	const titleKey = notice ? notice.titleKey : (toast.titleKey as MessageKey);
	const body = notice
		? notice.hintKey
			? `${t(notice.hintKey)}\n${notice.body}`
			: notice.body
		: toast.detail
			? localizeRuntimeMessage(toast.detail, language)
			: undefined;
	return (
		<div className="v2-toast-body">
			<p className="v2-toast-title">
				{t(titleKey)}
				{notice?.source && (
					<span className="v2-toast-source" title={notice.sourcePath}>
						{t("workbench.v2Popup.fromSource", { source: notice.source })}
					</span>
				)}
			</p>
			{body && <PopupText text={body} className="v2-toast-detail" />}
		</div>
	);
}

/**
 * V2 消息提示条（右上角，自动消失；store 层 4.5s）：状态点 + 标题 + 说明（轻量 Markdown），
 * 与确认弹窗、权限卡同一套面板与字体。只承接不用当场处理的通知。扩展通知按 extension-notice 整理后再显示。
 */
export function ToastStack() {
	const t = useT();
	const toasts = useToastsStore((s) => s.toasts);
	const dismiss = useToastsStore((s) => s.dismiss);
	const ref = useRef<HTMLDivElement>(null);
	const prevLatestIdRef = useRef<string | null>(null);
	const latestId = toasts.at(-1)?.id ?? null;

	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		if (toasts.length === 0) {
			prevLatestIdRef.current = null;
			hideManualPopover(el);
			return;
		}
		const isNewToast = prevLatestIdRef.current !== null && prevLatestIdRef.current !== latestId;
		prevLatestIdRef.current = latestId;
		showManualPopover(el, isNewToast);
	}, [toasts.length, latestId]);

	useEffect(() => {
		const el = ref.current;
		return () => hideManualPopover(el);
	}, []);

	return (
		<div ref={ref} popover="manual" className="v2-toasts" aria-live="polite" aria-relevant="additions">
			{toasts.map((toast) => (
				<div
					key={toast.id}
					className="v2-pop v2-toast"
					role={toast.severity === "error" ? "alert" : "status"}
					data-testid="v2-toast"
				>
					<span className={`v2-dot v2-dot-${toast.severity}`} aria-hidden="true" />
					<ToastBody toast={toast} />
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
