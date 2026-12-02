import { type KeyboardEvent, useEffect, useRef } from "react";
import { useT } from "../../i18n";
import { Button } from "../ui/Button";
import { PromptCard, PromptKbd } from "../ui/PromptCard";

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
		<PromptCard
			tone="danger"
			role="alertdialog"
			ariaModal={false}
			ariaLabel={t("memoryPage.clear.title")}
			title={t("memoryPage.clear.title")}
			className="mt-3"
			onKeyDown={onKeyDown}
			footer={
				<>
					<Button ref={cancelRef} size="sm" variant="secondary" onClick={onCancel}>
						{t("memoryPage.clear.cancel")}
						<PromptKbd>Esc</PromptKbd>
					</Button>
					<Button size="sm" variant="danger" disabled={busy} onClick={onConfirm}>
						{t("memoryPage.clear.confirm")}
					</Button>
				</>
			}
		>
			<p className="text-ink-2">{t("memoryPage.clear.body", { count })}</p>
			<p className="mt-1 font-medium text-err">{t("memoryPage.clear.irreversible")}</p>
			<p className="mt-1 text-[11px] text-ink-faint">{t("memoryPage.clear.noEnter")}</p>
		</PromptCard>
	);
}
