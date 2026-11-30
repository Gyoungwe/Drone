import { type KeyboardEvent, useEffect, useRef } from "react";
import { useT } from "../../i18n";

/**
 * 清空本项目记忆前的确认：写明条数与不能撤销。按回车不等于确认（沿用 bot 定义确认窗的做法）：
 * 回车在确认框里一律拦下，焦点先落在「取消」，只有点「清空」按钮才清。Esc 取消。
 */
export function MemoryClearConfirm({
	count,
	busy,
	onConfirm,
	onCancel,
}: {
	count: number;
	busy: boolean;
	onConfirm: () => void;
	onCancel: () => void;
}) {
	const t = useT();
	const cancelRef = useRef<HTMLButtonElement>(null);
	useEffect(() => cancelRef.current?.focus(), []);
	const onKeyDown = (event: KeyboardEvent) => {
		if (event.key === "Enter") {
			event.preventDefault();
			event.stopPropagation();
		} else if (event.key === "Escape") onCancel();
	};
	return (
		<div
			role="alertdialog"
			aria-modal="false"
			aria-label={t("memoryPage.clear.title")}
			className="mt-3 rounded-xl border border-err/40 bg-err/5 p-3 text-[12px]"
			onKeyDown={onKeyDown}
		>
			<p className="text-[13px] font-medium text-ink">{t("memoryPage.clear.title")}</p>
			<p className="mt-1 text-ink-2">{t("memoryPage.clear.body", { count })}</p>
			<p className="mt-1 font-medium text-err">{t("memoryPage.clear.irreversible")}</p>
			<p className="mt-1 text-[11px] text-ink-faint">{t("memoryPage.clear.noEnter")}</p>
			<div className="mt-2 flex justify-end gap-2">
				<button
					ref={cancelRef}
					type="button"
					className="rounded-lg px-3 py-2 text-ink-dim hover:bg-hover"
					onClick={onCancel}
				>
					{t("memoryPage.clear.cancel")}
				</button>
				<button
					type="button"
					className="rounded-full bg-err px-3 py-2 font-medium text-white disabled:opacity-40"
					disabled={busy}
					onClick={onConfirm}
				>
					{t("memoryPage.clear.confirm")}
				</button>
			</div>
		</div>
	);
}
