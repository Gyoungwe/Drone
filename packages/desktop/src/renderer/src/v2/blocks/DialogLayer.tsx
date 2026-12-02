import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/Button";
import { ContextMenuView, useContextMenuStore } from "../../components/ui/ContextMenu";
import { useDialogLayer } from "../../components/ui/dialog-stack";
import { useT } from "../../i18n";
import { useConfirmStore } from "../confirm-store";
import { PopupText } from "./PopupText";

/**
 * V2 弹窗外观：标题 + 说明 + 可选输入 + 取消/确认。居中、带遮罩；Esc / 点遮罩 = 取消。
 * 与提示条、权限卡、右键菜单共用 popups.css 的同一套面板样式。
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
	useDialogLayer(onCancel);
	return (
		<div className="v2-dialog-scrim" data-testid="v2-dialog-scrim" onPointerDown={onCancel}>
			<form
				className="v2-pop v2-dialog"
				role="alertdialog"
				aria-modal="true"
				aria-label={title}
				onPointerDown={(e) => e.stopPropagation()}
				onSubmit={(e) => {
					e.preventDefault();
					onConfirm();
				}}
			>
				<h2 className="v2-dialog-title">{title}</h2>
				{body && <PopupText text={body} className="v2-dialog-body" />}
				{children}
				<div className="v2-dialog-actions">
					<Button variant="secondary" onClick={onCancel}>
						{t("common.cancel")}
					</Button>
					<Button type="submit" variant={danger ? "danger" : "primary"} autoFocus={!children}>
						{confirmLabel}
					</Button>
				</div>
			</form>
		</div>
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
			{menu && <ContextMenuView x={menu.x} y={menu.y} groups={menu.groups} onClose={close} />}
			<PromptHost />
			<ConfirmHost />
		</>
	);
}
