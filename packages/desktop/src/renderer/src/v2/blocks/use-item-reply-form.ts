import { type KeyboardEvent, useEffect, useRef, useState } from "react";

export interface UseItemReplyFormOptions {
	itemId: string;
	busy: boolean;
	readonly?: boolean;
	onAnswer: (itemId: string, answer: string) => Promise<boolean>;
	onBeforeSubmit?: () => void;
}

/** 桌面与移动端共用的研究事项回复表单 Hook（含 IME 组合键守卫与防连点锁）。 */
export function useItemReplyForm(opts: UseItemReplyFormOptions) {
	const { itemId, busy, readonly = false, onAnswer, onBeforeSubmit } = opts;
	const [text, setText] = useState("");
	const [localBusy, setLocalBusy] = useState(false);
	const submittingRef = useRef(false);
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const effectiveBusy = busy || localBusy;

	const submitAnswer = async (answer: string): Promise<boolean> => {
		const trimmed = answer.trim();
		if (!trimmed || readonly || effectiveBusy || submittingRef.current) return false;
		submittingRef.current = true;
		setLocalBusy(true);
		onBeforeSubmit?.();
		try {
			return await onAnswer(itemId, trimmed);
		} finally {
			submittingRef.current = false;
			if (mountedRef.current) setLocalBusy(false);
		}
	};

	const submitText = async (): Promise<boolean> => {
		const ok = await submitAnswer(text);
		if (ok && mountedRef.current) setText("");
		return ok;
	};

	const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
			event.preventDefault();
			void submitText();
		}
	};

	return {
		text,
		setText,
		effectiveBusy,
		submitAnswer,
		submitText,
		onKeyDown,
	};
}
