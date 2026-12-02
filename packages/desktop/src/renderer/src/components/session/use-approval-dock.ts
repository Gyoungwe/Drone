import type { PermissionAnswer, PermissionRequest } from "@drone/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getPi } from "../../api";
import { APPROVAL_FOCUS_EVENT, useApprovalRun, useSubagentsStore } from "../../stores/subagents";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { dialogStack } from "../ui/dialog-stack";
import { approvalShortcut, keyTargetsDock, parseBotConfirmRequest } from "./bot-confirm";

/** 退出动画时长，与 globals.css 的 approval-exit 同步 */
export const APPROVAL_EXIT_MS = 150;

/** 「查看该运行」聚焦：滚到卡片并短暂高亮 */
function useApprovalFocusFlash() {
	const cardRef = useRef<HTMLDivElement>(null);
	const [flash, setFlash] = useState(false);
	useEffect(() => {
		let timer: ReturnType<typeof setTimeout> | null = null;
		const onFocus = () => {
			cardRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
			setFlash(true);
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => setFlash(false), 1600);
		};
		window.addEventListener(APPROVAL_FOCUS_EVENT, onFocus);
		return () => {
			window.removeEventListener(APPROVAL_FOCUS_EVENT, onFocus);
			if (timer) clearTimeout(timer);
		};
	}, []);
	return { cardRef, flash };
}

/** request 消失后保留 APPROVAL_EXIT_MS 播退出动画；队列下一个请求直接替换 */
function useShownRequest(request: PermissionRequest | null) {
	const [shown, setShown] = useState<PermissionRequest | null>(null);
	const [leaving, setLeaving] = useState(false);
	useEffect(() => {
		if (request) {
			setShown(request);
			setLeaving(false);
			return;
		}
		if (!shown) return;
		setLeaving(true);
		const timer = setTimeout(() => {
			setShown(null);
			setLeaving(false);
		}, APPROVAL_EXIT_MS);
		return () => clearTimeout(timer);
	}, [request, shown]);
	return { shown, leaving };
}

/**
 * 权限审批坞的状态与应答链（新旧外壳共用，只差外观）：
 * 应答立即发给 backend，await IPC 成功才移除请求（失败保留请求并给出错误供重试）；
 * 键盘快捷键见 approvalShortcut，弹层打开时不响应；bot 定义确认不响应回车。
 */
export function useApprovalDock(sessionId: string | null) {
	const pending = useTranscriptStore((s) =>
		sessionId ? s.bySession[sessionId]?.pendingPermissions : undefined,
	);
	const resolvePermission = useTranscriptStore((s) => s.resolvePermission);
	const request = pending?.[0] ?? null;
	const queueCount = (pending?.length ?? 1) - 1;
	const { shown, leaving } = useShownRequest(request);
	const [error, setError] = useState<string | null>(null);
	const [sending, setSending] = useState(false);
	// 来源归因：子智能体（面板派发）的工具确认经父会话 gate 挂起 → 来源胶囊 + 「查看该运行」
	const sourceRun = useApprovalRun(sessionId, shown?.id ?? null);
	const focusRun = useSubagentsStore((s) => s.focusRun);
	const openPanel = useUiStore((s) => s.openPanel);
	const { cardRef, flash } = useApprovalFocusFlash();

	const respond = useCallback(
		async (answer: PermissionAnswer) => {
			if (!shown || leaving || !sessionId || sending) return;
			setSending(true);
			setError(null);
			try {
				await getPi().respondPermission(shown.id, answer);
				resolvePermission(sessionId, shown.id);
			} catch (err) {
				setError(err instanceof Error ? err.message : String(err));
			} finally {
				setSending(false);
			}
		},
		[shown, leaving, sessionId, sending, resolvePermission],
	);

	const botConfirm = useMemo(() => (shown ? parseBotConfirmRequest(shown) : null), [shown]);
	useEffect(() => {
		if (!shown || leaving || !sessionId) return;
		const onKeyDown = (e: KeyboardEvent) => {
			if (dialogStack.size() > 0 || !keyTargetsDock(e.key, e.target, cardRef.current)) return;
			const answer = approvalShortcut(e.key, shown, !!botConfirm);
			if (!answer) return;
			e.preventDefault();
			void respond(answer);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [shown, leaving, sessionId, respond, botConfirm, cardRef]);

	const viewRun = sourceRun
		? () => {
				openPanel("subagents");
				focusRun(sourceRun.runId);
			}
		: undefined;

	return {
		shown,
		leaving,
		error,
		sending,
		respond,
		botConfirm,
		sourceRun,
		queueCount,
		cardRef,
		flash,
		viewRun,
	};
}
