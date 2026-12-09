import type { ImageInput, PendingQueueItem, QueueActionKind, UiError } from "@drone/shared";
import { MAX_PENDING_QUEUE_SIZE, newPromptIds, receiptMatches } from "@drone/shared";
import { useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { confirmTrustBeforeSend, sendTargetCwd } from "../../stores/project-trust";
import { isDraftSessionId, useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { useTranscriptStore } from "../../stores/transcript";
import { useDraftBotStore } from "../../v2/bot-session";
import { subagentTaskText } from "./at-subagents";
import { buildQuoteBlock } from "./quote";
import { buildSendUiError } from "./send-error";

export interface UseComposerSendOptions {
	activeSessionId: string | null;
	text: string;
	images: ImageInput[];
	attachments: string[];
	quotes: string[];
	slashCommand: string | null;
	/** @ 子智能体胶囊：存在时 Enter 走直接派发（正文 = 任务），不发给主模型 */
	subagent: string | null;
	followUpQueue: string[];
	pendingMessages?: PendingQueueItem[];
	/** 压缩进行中（禁发：SDK 拒绝压缩中的 prompt） */
	compacting: boolean;
	/** 当前模型是否支持图片输入（fail-open：未知按支持）；false 且草稿有图时拦截发送 */
	imagesSupported: boolean;
	setText: (updater: string | ((prev: string) => string)) => void;
	setImages: (updater: ImageInput[] | ((prev: ImageInput[]) => ImageInput[])) => void;
	setAttachments: (updater: string[] | ((prev: string[]) => string[])) => void;
	setQuotes: (updater: string[] | ((prev: string[]) => string[])) => void;
	setSlashCommand: (command: string | null) => void;
	setSubagent: (agent: string | null) => void;
}

/**
 * 确保有活跃会话（无会话或 draft 时用其 cwd 真正创建，draft tab 原地转正），返回 sessionId。
 * 输入框发送与示例任务发起共用这一条路径（后者在 Composer 之外，因此放在 hook 外）。
 */
export async function ensureActiveSession(): Promise<string | null> {
	const state = useSessionsStore.getState();
	const current = state.activeSessionId;
	if (current && !isDraftSessionId(current)) return current;
	const draftCwd = current ? state.sessions.find((s) => s.sessionId === current)?.cwd : undefined;
	// draft 态选过的权限模式：转正后应用到新会话（后端新会话一律 default 起步）
	const pendingMode = current ? state.permissionModes[current] : undefined;
	const targetCwd = draftCwd ?? state.cwd;
	if (!targetCwd) return null;
	const draftBotId = useDraftBotStore.getState().draftBotId ?? undefined;
	const created = await useSessionsStore
		.getState()
		.createSession(targetCwd, current ?? undefined, draftBotId);
	if (created) {
		useDraftBotStore.getState().reset();
		// 失败仅 toast（store 内已提示+回滚），不阻塞发送
		if (pendingMode && pendingMode !== "default") {
			await useSessionsStore.getState().setSessionPermissionMode(created, pendingMode);
		}
		return created;
	}
	return null;
}

/**
 * 发送域：会话确保/建链、发送（含斜杠命令分发）、停止、排队取回。
 * sending/error/feedback 状态也在此（与发送动作同生命周期）。
 */
export function useComposerSend(options: UseComposerSendOptions) {
	const t = useT();
	const [sending, setSending] = useState(false);
	const sendingRef = useRef(false);
	const [error, setErrorState] = useState<UiError | null>(null);
	const [feedback, setFeedback] = useState<{ message: string; tone: "info" | "warn" } | null>(null);
	const feedbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	/** 统一信封：发送失败也走 UiError（内联条 + 与消息流错误卡同语言）；传 null 清除 */
	const setError = (message: string | null) => setErrorState(message ? buildSendUiError(message) : null);

	const showFeedback = (message: string, tone: "info" | "warn" = "info") => {
		setFeedback({ message, tone });
		if (feedbackTimer.current) clearTimeout(feedbackTimer.current);
		feedbackTimer.current = setTimeout(() => setFeedback(null), 2500);
	};

	/** 确保有活跃会话（见 ensureActiveSession；保留在返回值里供斜杠菜单与 Composer 使用） */
	const ensureSession = ensureActiveSession;

	/** 执行内置命令（发送以 / 开头文本时的分发；未匹配则透传给 SDK 原生处理模板/skill/扩展命令） */
	const runSlashCommand = async (content: string, sessionId: string): Promise<boolean> => {
		const [name, ...rest] = content.slice(1).split(/\s+/);
		const arg = rest.join(" ").trim();
		const pi = getPi();
		switch (name) {
			case "compact":
				// 失败不在输入框上方报错：对话区压缩分割线（compaction_end error）已完整呈现
				try {
					await pi.compact(sessionId, arg || undefined);
					showFeedback(t("slash.feedback.compacted"));
				} catch {
					// 静默，理由见上
				}
				return true;
			case "name":
				if (arg) {
					await pi.setSessionName(sessionId, arg);
					showFeedback(t("slash.feedback.renamed", { name: arg }));
					return true;
				}
				showFeedback(t("slash.feedback.noName"), "warn");
				return true;
			case "export": {
				const format = arg === "html" ? "html" : arg === "jsonl" ? "jsonl" : "jsonl";
				const contentOut = await pi.exportSession(sessionId, format);
				const path = await pi.saveFileDialog(`pi-session-${Date.now()}.${format}`, contentOut);
				showFeedback(path ? t("slash.feedback.exported", { path }) : t("slash.feedback.exportCancelled"));
				return true;
			}
			case "settings":
				useSettingsStore.getState().openWith();
				return true;
			case "mcp":
				if (!arg || arg === "status") {
					useSettingsStore.getState().openWith("mcp");
					return true;
				}
				return false;
			default:
				// 模板/skill/扩展命令由 SDK 原生处理，原样透传
				return false;
		}
	};

	/**
	 * @ bot 胶囊路径（B2a 切流）：不再走已退役的旧面板 subagent 通道，
	 * 而是向当前会话发送 `/bot ask <id> <prompt>` 指令，由 `@gyoungwe/pi-bots` 真实执行。
	 */
	const dispatchToSubagent = async (agent: string) => {
		const { text, images, attachments, quotes, activeSessionId } = options;
		if (sending || sendingRef.current) return;
		const task = subagentTaskText({ text, attachments, quotes });
		if (!task) {
			showFeedback(t("composer.subagentTaskRequired", { agent }), "warn");
			return;
		}
		if (images.length > 0) {
			showFeedback(t("composer.subagentNoImages"), "warn");
			return;
		}
		const matched = useBotsStore
			.getState()
			.rows.find((row) => row.bot.id === agent || row.bot.name === agent)?.bot;
		const botRef = (matched?.id ?? agent).trim();
		if (!botRef || /\s/u.test(botRef)) {
			setError(t("panel.subagents.dispatchFailed", { error: `Invalid bot target: ${agent}` }));
			return;
		}
		sendingRef.current = true;
		try {
			const trustCwd = sendTargetCwd(activeSessionId);
			if (!(await confirmTrustBeforeSend(trustCwd))) return;
			const sessionId =
				!activeSessionId || isDraftSessionId(activeSessionId) ? await ensureSession() : activeSessionId;
			if (!sessionId) {
				showFeedback(t("composer.subagentNoSession"), "warn");
				return;
			}
			setSending(true);
			setError(null);
			options.setText("");
			options.setSubagent(null);
			options.setAttachments([]);
			options.setQuotes([]);
			try {
				const ids = newPromptIds();
				const receipt = await getPi().prompt(sessionId, `/bot ask ${botRef} ${task}`, [], ids);
				if (!receiptMatches(receipt, ids)) console.warn("[prompt] receipt id mismatch", ids, receipt);
				showFeedback(t("composer.subagentDispatched", { agent }));
			} catch (err) {
				setError(
					t("panel.subagents.dispatchFailed", { error: err instanceof Error ? err.message : String(err) }),
				);
				options.setSubagent(agent);
				options.setAttachments(attachments);
				options.setQuotes(quotes);
				if (text.trim()) options.setText(text);
			} finally {
				setSending(false);
			}
		} finally {
			sendingRef.current = false;
		}
	};

	/**
	 * 发送目标会话：斜杠命令先按内置命令处理（已处理返回 null），未匹配的落回正常发送；
	 * 无会话或 draft 时用其 cwd 真正创建。真正发给模型前先过信任引导：未信任的项目弹信任确认，拒绝就不发。
	 */
	const resolveSendTarget = async (content: string, hasImages: boolean): Promise<string | null> => {
		const current = options.activeSessionId;
		const trustCwd = sendTargetCwd(current);
		if (!content.startsWith("/") || hasImages) {
			if (!(await confirmTrustBeforeSend(trustCwd))) return null;
			return !current || isDraftSessionId(current) ? ensureSession() : current;
		}
		const sessionId = await ensureSession();
		if (!sessionId) {
			showFeedback(t("slash.feedback.noSession"), "warn");
			return null;
		}
		options.setText("");
		options.setSlashCommand(null);
		options.setQuotes([]);
		try {
			if (await runSlashCommand(content, sessionId)) {
				setError(null);
				return null;
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
			return null;
		}
		return (await confirmTrustBeforeSend(trustCwd)) ? sessionId : null;
	};

	const handleSend = async () => {
		const { text, images, attachments, quotes, slashCommand, followUpQueue, compacting, subagent } = options;
		if (subagent) {
			await dispatchToSubagent(subagent);
			return;
		}
		// 引用胶囊逐条转 blockquote 段落；@ 引用胶囊拼回文本。引用置最前（先给上下文），正文在后
		const quoteBlock = buildQuoteBlock(quotes);
		const atText = attachments.map((p) => `@${p}`).join(" ");
		const body = [atText, text.trim()].filter(Boolean).join("\n");
		const content = [quoteBlock, slashCommand ? `/${slashCommand}${body ? ` ${body}` : ""}` : body]
			.filter(Boolean)
			.join("\n\n");
		// 运行中（streaming）不拦截：prompt 走 followUp 排队；仅防双击重发（sending）
		if ((!content && images.length === 0) || sending) return;
		// 压缩中禁发：SDK 拒绝压缩中的 prompt，提前拦截保住草稿
		if (compacting) {
			showFeedback(t("composer.compacting"), "warn");
			return;
		}
		// 图片门控：草稿残留图 + 当前模型不支持（如多模态切纯文本后）→ toast 提醒不发送，保住草稿
		if (images.length > 0 && !options.imagesSupported) {
			pushToast("warning", "composer.imageUnsupported");
			return;
		}
		// 3 条排队上限（斜杠命令 streaming 中也可立即执行，不占这 3 条名额）
		const pendingCount = (options.pendingMessages ?? followUpQueue).length;
		if (pendingCount >= MAX_PENDING_QUEUE_SIZE && !content.startsWith("/")) {
			showFeedback(t("composer.queueFull"), "warn");
			return;
		}

		const sessionId = await resolveSendTarget(content, images.length > 0);
		if (!sessionId) return;

		options.setText("");
		options.setSlashCommand(null);
		options.setQuotes([]);
		setSending(true);
		setError(null);
		const sentImages = images;
		const sentAttachments = attachments;
		const sentQuotes = quotes;
		options.setImages([]);
		options.setAttachments([]);
		options.setQuotes([]);
		const ids = newPromptIds();
		const wasActive = useTranscriptStore.getState().bySession[sessionId]?.agentActive === true;
		const shouldOptimistic = !content.startsWith("/") && !wasActive;
		if (shouldOptimistic) {
			useTranscriptStore
				.getState()
				.appendOptimisticUserMessage(sessionId, ids.clientMessageId, content, sentImages);
		}
		try {
			// IPC 契约：带 id 时走 [sessionId, text, images, ids] 四元组（images 可为空数组）。
			// P14 Optimistic：发送前生成 messageId / assistantMessageId，随请求发出，回执须原样带回
			const receipt = await getPi().prompt(sessionId, content, sentImages, ids);
			if (!receiptMatches(receipt, ids)) console.warn("[prompt] receipt id mismatch", ids, receipt);
		} catch (err) {
			if (shouldOptimistic) {
				useTranscriptStore.getState().rollbackOptimisticUserMessage(sessionId, ids.clientMessageId, true);
			}
			setError(err instanceof Error ? err.message : String(err));
			options.setImages(sentImages);
			options.setAttachments(sentAttachments);
			options.setQuotes(sentQuotes);
			// 草稿恢复：发送失败不丢输入（重试按钮/编辑重发都基于它）
			if (text.trim()) options.setText(text);
		} finally {
			setSending(false);
		}
	};

	/** 停止：先清排队（steer + followUp 整组回填草稿，不丢已打的字；队列状态由后端广播对齐），再中止 */
	const handleStop = async () => {
		const { activeSessionId, setText } = options;
		if (!activeSessionId || isDraftSessionId(activeSessionId)) return;
		try {
			const cleared = await getPi().clearQueue(activeSessionId);
			const combined = [...cleared.steering, ...cleared.followUp];
			if (combined.length > 0) {
				const restored = combined.join("\n");
				setText((prev) => (prev ? `${prev}\n${restored}` : restored));
			}
		} catch (err) {
			showFeedback(
				t("composer.queueActionFailed", { reason: err instanceof Error ? err.message : String(err) }),
				"warn",
			);
		}
		await getPi().abort(activeSessionId);
	};

	/** 取回排队消息：清队列（SDK 侧 queue_update 随后对齐），整组内容放回输入框继续编辑 */
	const handleRestoreQueue = async (focus: () => void) => {
		const { activeSessionId, setText } = options;
		if (!activeSessionId || isDraftSessionId(activeSessionId)) return;
		const cleared = await getPi().clearQueue(activeSessionId);
		const combined = [...cleared.steering, ...cleared.followUp];
		if (combined.length > 0) {
			const restored = combined.join("\n");
			setText((prev) => (prev ? `${prev}\n${restored}` : restored));
		}
		requestAnimationFrame(focus);
	};

	/** 逐条队列操作（严格由后端广播对齐，客户端不本地抢写队列顺序或状态） */
	const handleQueueAction = async (itemId: string, action: QueueActionKind, focus?: () => void) => {
		const { activeSessionId, setText } = options;
		if (!activeSessionId || isDraftSessionId(activeSessionId)) return;
		try {
			const res = await getPi().queueAction({ sessionId: activeSessionId, itemId, action });
			if (!res.ok) {
				showFeedback(t("composer.queueActionFailed", { reason: res.reason ?? "" }), "warn");
				return;
			}
			if (action === "takeBack" && res.takenBackText) {
				const taken = res.takenBackText;
				setText((prev) => (prev ? `${prev}\n${taken}` : taken));
				if (focus) requestAnimationFrame(focus);
			}
		} catch (err) {
			showFeedback(
				t("composer.queueActionFailed", { reason: err instanceof Error ? err.message : String(err) }),
				"warn",
			);
		}
	};

	// 卸载时清反馈计时器，防 setState on unmounted
	useEffect(() => {
		return () => {
			if (feedbackTimer.current) clearTimeout(feedbackTimer.current);
		};
	}, []);

	return {
		sending,
		error,
		setError,
		feedback,
		showFeedback,
		ensureSession,
		runSlashCommand,
		handleSend,
		handleStop,
		handleRestoreQueue,
		handleQueueAction,
	};
}
