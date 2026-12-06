import { type ReactNode, useEffect, useRef } from "react";
import { useDialogLayer } from "./dialog-stack";
import "./editorial-modal.css";
import "./editorial-sheet.css";

/**
 * EditorialSheet：大浮层变体（供 SettingsSheet 等全屏/大窗设置面使用）。
 * 基于原生 <dialog closedby="any" | "none"> + showModal() + Top Layer + ::backdrop；
 * 保留在当前 React DOM 树内（不 portal），从而既进入浏览器 Top Layer 又继承 `.v2-canvas.is-mobile` 样式。
 */
export interface EditorialSheetProps {
	open: boolean;
	onClose?: () => void;
	ariaLabel?: string;
	ariaLabelledBy?: string;
	closeOnBackdropClick?: boolean;
	className?: string;
	testId?: string;
	children: ReactNode;
}

function OpenSheet({
	onClose,
	ariaLabel,
	ariaLabelledBy,
	closeOnBackdropClick = true,
	className,
	testId,
	children,
}: Omit<EditorialSheetProps, "open">) {
	const dialogRef = useRef<HTMLDialogElement | null>(null);
	const closedRef = useRef(false);
	const requestClose = onClose
		? () => {
				if (closedRef.current) return;
				closedRef.current = true;
				onClose();
			}
		: undefined;
	useDialogLayer(requestClose);

	useEffect(() => {
		const el = dialogRef.current;
		if (!el) return;
		const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		if (!el.open) {
			if (typeof el.showModal === "function") el.showModal();
			else el.setAttribute("open", "");
		}
		el.focus();
		return () => {
			if (el.open && typeof el.close === "function") el.close();
			else el.removeAttribute("open");
			if (previous?.isConnected) previous.focus();
		};
	}, []);

	const closedby = !requestClose ? "none" : closeOnBackdropClick ? "any" : "closerequest";

	return (
		<dialog
			ref={dialogRef}
			tabIndex={-1}
			closedby={closedby}
			aria-label={ariaLabel}
			aria-labelledby={ariaLabelledBy}
			data-testid={testId}
			className={`em-sheet${className ? ` ${className}` : ""}`}
			onCancel={(event) => {
				if (!requestClose) {
					event.preventDefault();
					return;
				}
				event.preventDefault();
				requestClose();
			}}
			onClose={() => {
				if (requestClose) requestClose();
			}}
		>
			{children}
		</dialog>
	);
}

export function EditorialSheet({ open, ...props }: EditorialSheetProps) {
	return open ? <OpenSheet {...props} /> : null;
}
