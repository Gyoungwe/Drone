import type { PermissionAnswer, PermissionRequest } from "@drone/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { APPROVAL_FOCUS_EVENT, useApprovalRun, useSubagentsStore } from "../../stores/subagents";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { SubagentAvatar } from "../chat/SubagentAvatar";
import { Composer } from "../composer/Composer";
import { ApprovalActions } from "./ApprovalActions";
import { BotConfirmPreview } from "./BotConfirmPreview";
import { approvalShortcut, parseBotConfirmRequest } from "./bot-confirm";

/** 退出动画时长，与 globals.css 的 approval-exit 同步 */
const EXIT_MS = 150;

/**
 * 底部交换槽：权限审批面板与 Composer 同位互换（审批中 agent 阻塞，发消息无意义）。
 * 应答立即发给 backend（agent 尽快解锁），面板留 EXIT_MS 播退出动画；
 * 队列中下一个请求以 key 切换重放进入动画。
 */
export function ApprovalDock({
	sessionId,
	hideComposer,
}: {
	sessionId: string | null;
	hideComposer: boolean;
}) {
	const t = useT();
	const pending = useTranscriptStore((s) =>
		sessionId ? s.bySession[sessionId]?.pendingPermissions : undefined,
	);
	const resolvePermission = useTranscriptStore((s) => s.resolvePermission);
	const request = pending?.[0] ?? null;
	const queueCount = (pending?.length ?? 1) - 1;

	// shown：正在显示（含退出动画中）的请求；request 消失后保留 EXIT_MS 播退出
	const [shown, setShown] = useState<PermissionRequest | null>(null);
	const [leaving, setLeaving] = useState(false);
	// 应答 IPC 失败：请求保留在 pending（agent 仍在等待），展示错误供重试（D3）
	const [error, setError] = useState<string | null>(null);
	const [sending, setSending] = useState(false);
	// 来源归因：子智能体（面板派发）的工具确认经父会话 gate 挂起 → 来源胶囊 + 「查看该运行」
	const sourceRun = useApprovalRun(sessionId, shown?.id ?? null);
	const focusRun = useSubagentsStore((s) => s.focusRun);
	const openPanel = useUiStore((s) => s.openPanel);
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
		}, EXIT_MS);
		return () => clearTimeout(timer);
	}, [request, shown]);

	// 应答链：await IPC 成功才移除 UI（失败保留请求，agent 不丢审批）；按钮与快捷键共用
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

	// 键盘快捷键（见 approvalShortcut）；bot 定义确认不响应回车，只能点按钮
	const botConfirm = useMemo(() => (shown ? parseBotConfirmRequest(shown) : null), [shown]);
	useEffect(() => {
		if (!shown || leaving || !sessionId) return;
		const onKeyDown = (e: KeyboardEvent) => {
			const answer = approvalShortcut(e.key, shown, !!botConfirm);
			if (!answer) return;
			e.preventDefault();
			void respond(answer);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [shown, leaving, sessionId, respond, botConfirm]);

	if (!shown) {
		return hideComposer ? null : (
			// relative z-20：× 删除键 -top-1.5 伸出容器顶 → 落入消息区，须盖过 MessageList 的 z-10
			<div className="approval-composer-enter relative z-20">
				<Composer />
			</div>
		);
	}

	return (
		// z-20 同上：审批卡在下方时缩略图 × 同样会伸出容器顶
		<div className="relative z-20 shrink-0 px-4 pb-2">
			<div className="mx-auto max-w-[760px]">
				<div
					key={shown.id}
					ref={cardRef}
					className={`rounded-xl border-[0.5px] border-border border-l-2 border-l-amber-400 bg-surface px-3 py-2 shadow-soft ${
						leaving ? "approval-exit" : "approval-enter"
					}${flash ? " sa-run-focus" : ""}`}
					role="dialog"
					aria-modal
				>
					<div className="flex items-center gap-2">
						<span className="text-warn" aria-hidden="true">
							⚠
						</span>
						<h3 className="min-w-0 flex-1 truncate font-mono text-[13px] font-medium text-ink">
							{shown.title}
						</h3>
						{sourceRun && (
							<span
								className="flex shrink-0 items-center gap-1 rounded-full border border-warn/40 bg-warn/5 px-2 py-0.5 text-xs text-warn"
								data-testid="approval-subagent-source"
							>
								<SubagentAvatar name={sourceRun.agent} source={sourceRun.source} size="sm" state="waiting" />
								{t("permission.fromSubagent", { agent: sourceRun.agent })}
							</span>
						)}
						{queueCount > 0 && (
							<span className="shrink-0 text-[11px] text-ink-faint">
								{t("permission.queued", { count: queueCount })}
							</span>
						)}
					</div>
					<p className="mt-2 max-h-24 scroll-fade overflow-y-auto rounded-lg bg-hover p-2 font-mono text-[11px] leading-relaxed break-all whitespace-pre-wrap text-ink-2 select-text">
						{shown.message}
					</p>
					{botConfirm && sessionId && <BotConfirmPreview sessionId={sessionId} {...botConfirm} />}
					{error && (
						<p className="mt-2 rounded-lg bg-err/10 px-3 py-2 text-[12px] break-all text-err">{error}</p>
					)}
					<ApprovalActions
						request={shown}
						botConfirm={!!botConfirm}
						onRespond={(answer) => void respond(answer)}
						onViewRun={
							sourceRun &&
							(() => {
								openPanel("subagents");
								focusRun(sourceRun.runId);
							})
						}
					/>
				</div>
			</div>
		</div>
	);
}
