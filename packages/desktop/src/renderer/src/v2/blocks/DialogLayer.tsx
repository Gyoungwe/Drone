import { type ReactNode, useEffect, useRef, useState } from "react";
import { ContextMenuView, useContextMenuStore } from "../../components/ui/ContextMenu";
import { EditorialModal } from "../../components/ui/EditorialModal";
import { useT } from "../../i18n";
import { useConfirmStore } from "../confirm-store";
import { PopupText } from "./PopupText";

/**
 * V2 确认 / 输入弹窗：EditorialModal 模板（取消 + 确认，危险操作用红字按钮并标「不可逆」）。
 * 包成 form，回车即确认；Esc / 点遮罩 / × = 取消。
 */
function V2Dialog({
	title,
	body,
	children,
	confirmLabel,
	danger,
	onCancel,
	onConfirm,
}: {
	title: string;
	body?: string;
	children?: ReactNode;
	confirmLabel: string;
	danger?: boolean;
	onCancel: () => void;
	onConfirm: () => void;
}) {
	const t = useT();
	return (
		<EditorialModal
			open
			title={title}
			tone={danger ? "err" : "default"}
			badgeText={danger ? t("workbench.modal.irreversible") : undefined}
			size="sm"
			role="alertdialog"
			testId="v2-dialog"
			onClose={onCancel}
			onSubmit={onConfirm}
			actions={[
				{ label: t("common.cancel"), variant: "secondary", onClick: onCancel },
				{
					label: confirmLabel,
					variant: danger ? "destructive" : "primary",
					type: "submit",
					autoFocus: !children,
					onClick: onConfirm,
				},
			]}
		>
			{body && <PopupText text={body} />}
			{children}
		</EditorialModal>
	);
}

function ConfirmHost() {
	const pending = useConfirmStore((s) => s.pending);
	const settle = useConfirmStore((s) => s.settle);
	if (!pending) return null;
	return (
		<V2Dialog
			title={pending.title}
			body={pending.body}
			confirmLabel={pending.confirmLabel}
			danger={pending.danger}
			onCancel={() => settle(false)}
			onConfirm={() => settle(true)}
		/>
	);
}

type PromptRequest = NonNullable<ReturnType<typeof useContextMenuStore.getState>["prompt"]>;

function PromptDialog({ prompt, closePrompt }: { prompt: PromptRequest; closePrompt: () => void }) {
	const [value, setValue] = useState(prompt.initial);
	const inputRef = useRef<HTMLInputElement>(null);
	useEffect(() => {
		inputRef.current?.focus();
		inputRef.current?.select();
	}, []);
	return (
		<V2Dialog
			title={prompt.title}
			confirmLabel={prompt.confirmLabel}
			onCancel={closePrompt}
			onConfirm={() => {
				closePrompt();
				prompt.onSubmit(value);
			}}
		>
			<input
				ref={inputRef}
				className="v2-dialog-input"
				aria-label={prompt.title}
				value={value}
				onChange={(e) => setValue(e.target.value)}
			/>
		</V2Dialog>
	);
}

function PromptHost() {
	const prompt = useContextMenuStore((s) => s.prompt);
	const closePrompt = useContextMenuStore((s) => s.closePrompt);
	return prompt ? (
		<PromptDialog key={prompt.title + prompt.initial} prompt={prompt} closePrompt={closePrompt} />
	) : null;
}

/** V2 弹层宿主（取代旧 ContextMenuHost）：右键菜单 + 文本输入弹窗 + 确认弹窗。 */
export function DialogLayer() {
	const menu = useContextMenuStore((s) => s.menu);
	const close = useContextMenuStore((s) => s.close);
	return (
		<>
			{menu && (
				<ContextMenuView
					x={menu.x}
					y={menu.y}
					anchorTop={menu.anchorTop}
					groups={menu.groups}
					onClose={close}
				/>
			)}
			<PromptHost />
			<ConfirmHost />
		</>
	);
}
