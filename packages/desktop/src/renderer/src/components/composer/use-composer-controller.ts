import type { ImageInput, SubagentPanelAgent } from "@drone/shared";
import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { onDesktopCommand } from "../../hooks/use-desktop-commands";
import { useSessionReadOnly } from "../../hooks/use-session-state";
import { useT } from "../../i18n";
import { COMPOSER_FOCUS_EVENT } from "../../stores/drafts";
import { isDraftSessionId, useSessionsStore } from "../../stores/sessions";
import { useSubagentsStore } from "../../stores/subagents";
import { selectTranscript, useTranscriptStore } from "../../stores/transcript";
import { useUiStore } from "../../stores/ui";
import { atAgentAvailability, restoreSubagentText } from "./at-subagents";
import { composerRunActive } from "./composer-run";
import { caretAtStart } from "./slash-pill";
import { useAtCompletion } from "./use-at-completion";
import { useChipLayout } from "./use-chip-layout";
import { useComposerDraft } from "./use-composer-draft";
import { useComposerFiles } from "./use-composer-files";
import { useComposerSend } from "./use-composer-send";
import { useSlashMenu } from "./use-slash-menu";

const EMPTY_AGENTS: readonly SubagentPanelAgent[] = [];

/** 当前会话 / 模型事实：只读、项目、信任版本、有无模型、当前模型能否收图（fail-open：只拦 imageInput === false） */
function useComposerModel() {
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const models = useSessionsStore((s) => s.models);
	const currentModel = useSessionsStore((s) => s.currentModel);
	const activeModel = useSessionsStore(
		(s) => s.sessions.find((x) => x.sessionId === s.activeSessionId)?.model,
	);
	const effectiveModel = activeModel ?? currentModel;
	const info = effectiveModel
		? models.find((m) => m.provider === effectiveModel.provider && m.id === effectiveModel.modelId)
		: undefined;
	return {
		activeSessionId,
		readOnly: useSessionReadOnly(),
		cwd: useSessionsStore((s) => s.cwd),
		/** 信任决策应答后递增：draft 斜杠菜单按新决策重拉命令 */
		trustVersion: useSessionsStore((s) => s.trustVersion),
		noModel: models.length === 0,
		imagesSupported: info?.imageInput !== false,
	};
}

/** @ 子智能体候选（S9）：只对真实、非只读会话提供，数据 = 面板同一份快照（store TTL 缓存） */
function useSubagentChoices(activeSessionId: string | null, readOnly: boolean) {
	const sessionKnown = useSessionsStore((s) => s.sessions.some((x) => x.sessionId === s.activeSessionId));
	const dispatchable = sessionKnown && !readOnly && !isDraftSessionId(activeSessionId);
	const agents = useSubagentsStore((s) =>
		activeSessionId ? (s.agentsBySession[activeSessionId]?.snapshot?.agents ?? EMPTY_AGENTS) : EMPTY_AGENTS,
	);
	const loadAgents = useSubagentsStore((s) => s.loadAgents);
	const ensureAgents = useCallback(() => {
		if (activeSessionId && dispatchable) void loadAgents(activeSessionId);
	}, [activeSessionId, dispatchable, loadAgents]);
	return { dispatchable, agents, ensureAgents };
}

/** 外部事件：撤回回填后聚焦；⌘↵ 在输入框外发送（P5）；点输入框外收起命令 / 文件面板（文本保留） */
function useComposerEffects(options: {
	textareaRef: RefObject<HTMLTextAreaElement | null>;
	boxRef: RefObject<HTMLElement | null>;
	handleSend: () => Promise<void>;
	slash: Slash;
	at: At;
}) {
	const { textareaRef, boxRef, handleSend } = options;
	const menusOpen = options.slash.slashOpen || options.at.atOpen;
	const { setSlashDismissed } = options.slash;
	const { setAtDismissed } = options.at;
	const dismissMenus = useCallback(() => {
		setSlashDismissed(true);
		setAtDismissed(true);
	}, [setSlashDismissed, setAtDismissed]);
	useEffect(() => {
		const onFocusRequest = () => textareaRef.current?.focus();
		window.addEventListener(COMPOSER_FOCUS_EVENT, onFocusRequest);
		return () => window.removeEventListener(COMPOSER_FOCUS_EVENT, onFocusRequest);
	}, [textareaRef]);
	const sendRef = useRef(handleSend);
	sendRef.current = handleSend;
	useEffect(() => onDesktopCommand("send", () => void sendRef.current()), []);
	useEffect(() => {
		if (!menusOpen) return;
		const onPointerDown = (e: PointerEvent) => {
			if (boxRef.current && !boxRef.current.contains(e.target as Node)) dismissMenus();
		};
		window.addEventListener("pointerdown", onPointerDown);
		return () => window.removeEventListener("pointerdown", onPointerDown);
	}, [menusOpen, dismissMenus, boxRef]);
}

type Draft = ReturnType<typeof useComposerDraft>;
type Slash = ReturnType<typeof useSlashMenu>;
type At = ReturnType<typeof useAtCompletion>;

/** 键盘分发：菜单优先；Esc / 退格整枚撤销胶囊（由近及远：@ 文件 → @ 子智能体 / slash → 引用）；Enter 发送 */
function keyHandler(ctx: {
	draft: Draft;
	slash: Slash;
	at: At;
	hasChips: boolean;
	isStreaming: boolean;
	handleSend: () => Promise<void>;
	handleStop: () => Promise<void>;
	restoreSubagentChip: (e?: React.KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
	const { draft, slash, at } = ctx;
	return (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
		if (at.handleKeyDown(e) || slash.handleKeyDown(e)) return;
		if (e.key === "Escape" && draft.slashCommand) return slash.restoreSlashPill(e);
		if (e.key === "Escape" && draft.subagent) return ctx.restoreSubagentChip(e);
		if (e.key === "Escape" && ctx.isStreaming) {
			e.preventDefault();
			void ctx.handleStop();
			return;
		}
		const emptyErase = draft.text === "" && (e.key === "Backspace" || e.key === "Delete");
		const eraseBeforeText =
			e.key === "Backspace" &&
			ctx.hasChips &&
			caretAtStart(e.currentTarget.selectionStart, e.currentTarget.selectionEnd);
		if (emptyErase || eraseBeforeText) {
			if (draft.attachments.length > 0) {
				e.preventDefault();
				return at.handleAttachmentRemove(draft.attachments.length - 1);
			}
			if (draft.subagent) return ctx.restoreSubagentChip(e);
			if (draft.slashCommand) return slash.restoreSlashPill(e);
			// 引用胶囊在上方独立一行，不与正文相邻：只在空文本时退格撤销
			if (emptyErase && draft.quotes.length > 0) {
				e.preventDefault();
				return draft.setQuotes((prev) => prev.slice(0, -1));
			}
		}
		if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
			e.preventDefault();
			void ctx.handleSend();
		}
	};
}

/** 子智能体胶囊整枚撤销（Esc / 空文本 Backspace / ×）：`@name ` 拼回文本开头等待继续编辑；菜单不立刻重弹 */
function subagentChipRestorer(draft: Draft, at: At, textareaRef: RefObject<HTMLTextAreaElement | null>) {
	return (e?: React.KeyboardEvent<HTMLTextAreaElement>) => {
		e?.preventDefault();
		const agent = draft.subagent;
		if (!agent) return;
		draft.setSubagent(null);
		// 光标落在拼回的 `@name ` 之后（原任务正文之前）
		const caret = restoreSubagentText(agent, draft.text).length - draft.text.length;
		draft.setText((prev) => restoreSubagentText(agent, prev));
		at.setAtDismissed(true);
		requestAnimationFrame(() => {
			const el = textareaRef.current;
			if (!el) return;
			el.focus();
			const pos = Math.min(Math.max(caret, 0) || el.value.length, el.value.length);
			el.setSelectionRange(pos, pos);
		});
	};
}

/** 输入框的命令菜单与 @ 补全（S9：@ 开头可选子智能体，项目级定义转面板表单预填） */
function useComposerMenus(ctx: {
	model: ReturnType<typeof useComposerModel>;
	draft: Draft;
	send: ReturnType<typeof useComposerSend>;
	textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
	const t = useT();
	const { model, draft, send, textareaRef } = ctx;
	const choices = useSubagentChoices(model.activeSessionId, model.readOnly);
	const slash = useSlashMenu({
		activeSessionId: model.activeSessionId,
		cwd: model.cwd,
		trustVersion: model.trustVersion,
		text: draft.text,
		slashCommand: draft.slashCommand,
		subagent: draft.subagent,
		setText: draft.setText,
		setSlashCommand: draft.setSlashCommand,
		textareaRef,
		ensureSession: send.ensureSession,
		runSlashCommand: send.runSlashCommand,
		handleSend: send.handleSend,
		showFeedback: send.showFeedback,
		setError: send.setError,
	});
	const at = useAtCompletion({
		cwd: model.cwd,
		text: draft.text,
		attachments: draft.attachments,
		slashOpen: slash.slashOpen,
		slashCommand: draft.slashCommand,
		subagent: draft.subagent,
		dispatchable: choices.dispatchable,
		agents: choices.agents,
		ensureAgents: choices.ensureAgents,
		setText: draft.setText,
		setAttachments: draft.setAttachments,
		onPickSubagent: (agent) => {
			if (atAgentAvailability(agent) === "needs_panel") {
				useSubagentsStore.getState().setDraftAgent(agent.name);
				useUiStore.getState().openPanel("subagents");
				send.showFeedback(t("composer.subagentNeedsPanel", { agent: agent.name }));
				return;
			}
			draft.setSubagent(agent.name);
		},
		textareaRef,
	});
	const subagentSource = draft.subagent
		? choices.agents.find((a) => a.name === draft.subagent)?.source
		: undefined;
	return { slash, at, subagentSource };
}

/** 占位文案：只读 / 压缩中 / 运行中（排队）/ 子智能体任务 / 命令参数 / 常态 */
function composerPlaceholder(
	t: ReturnType<typeof useT>,
	s: { readOnly: boolean; compacting: boolean; isStreaming: boolean; draft: Draft },
) {
	if (s.draft.subagent) return t("composer.subagentTaskPlaceholder", { agent: s.draft.subagent });
	if (s.draft.slashCommand)
		return s.draft.slashCommand.startsWith("skill:")
			? t("slash.skillArgPlaceholder")
			: t("slash.argPlaceholder");
	if (s.readOnly) return t("composer.placeholderReadOnly");
	if (s.compacting) return t("composer.placeholderCompacting");
	return s.isStreaming ? t("composer.placeholderQueued") : t("composer.placeholder");
}

/** 发送链与运行态：发送 / 停止 / 排队（useComposerSend）+ 当前会话是否在跑（生成中显示停止、输入转排队） */
function useComposerRun(model: ReturnType<typeof useComposerModel>, draft: Draft) {
	const transcript = useTranscriptStore((s) => selectTranscript(s, model.activeSessionId));
	const send = useComposerSend({
		...draft,
		activeSessionId: model.activeSessionId,
		followUpQueue: transcript.followUpQueue,
		compacting: transcript.compacting,
		imagesSupported: model.imagesSupported,
	});
	const isStreaming = composerRunActive({
		sending: send.sending,
		agentActive: transcript.agentActive,
		phase: transcript.phase,
	});
	return { transcript, send, isStreaming };
}

/** 草稿里有没有可发送的内容（运行中停止钮仍保留，发送钮用于 follow-up 排队） */
function draftHasContent(draft: Draft): boolean {
	return (
		Boolean(draft.text.trim()) ||
		draft.images.length > 0 ||
		Boolean(draft.slashCommand) ||
		Boolean(draft.subagent) ||
		draft.attachments.length > 0 ||
		draft.quotes.length > 0
	);
}

/** 文本变化重置菜单折叠态并探测 @ / slash token；光标移动（点击 / 方向键）只重探 slash（@ 菜单仅输入驱动） */
function textHandlers(draft: Draft, slash: Slash, at: At) {
	return {
		handleTextChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => {
			slash.setSlashDismissed(false);
			at.setAtDismissed(false);
			draft.setText(e.target.value);
			const cursor = e.target.selectionStart ?? e.target.value.length;
			slash.updateToken(e.target.value, cursor);
			at.updateToken(e.target.value, cursor);
		},
		handleSelect: (e: React.SyntheticEvent<HTMLTextAreaElement>) => {
			const el = e.currentTarget;
			slash.updateToken(el.value, el.selectionStart ?? el.value.length);
		},
	};
}

/**
 * 输入框控制器（新旧外壳共用，只差外观）：草稿、发送 / 停止 / 排队、斜杠命令、@ 补全与子智能体派发、
 * 胶囊排布、图片与拖入文件、键盘分发。外观组件只负责把返回值装进自己的标记。
 */
export function useComposerController() {
	const t = useT();
	const model = useComposerModel();
	const draft = useComposerDraft(model.activeSessionId);
	const { transcript, send, isStreaming } = useComposerRun(model, draft);
	const [previewImage, setPreviewImage] = useState<ImageInput | null>(null);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const boxRef = useRef<HTMLElement>(null);
	const { slash, at, subagentSource } = useComposerMenus({ model, draft, send, textareaRef });
	const layout = useChipLayout({ textareaRef, ...draft });
	const files = useComposerFiles({
		...model,
		setImages: draft.setImages,
		setAttachments: draft.setAttachments,
		showFeedback: send.showFeedback,
	});
	const restoreSubagentChip = subagentChipRestorer(draft, at, textareaRef);
	useComposerEffects({ textareaRef, boxRef, handleSend: send.handleSend, slash, at });
	return {
		...model,
		draft,
		send,
		slash,
		at,
		layout,
		files,
		transcript,
		isStreaming,
		hasContent: draftHasContent(draft),
		subagentSource,
		textareaRef,
		boxRef,
		previewImage,
		setPreviewImage,
		restoreSubagentChip,
		placeholder: composerPlaceholder(t, {
			readOnly: model.readOnly,
			compacting: transcript.compacting,
			isStreaming,
			draft,
		}),
		...textHandlers(draft, slash, at),
		handleKeyDown: keyHandler({
			draft,
			slash,
			at,
			hasChips: layout.hasChips,
			isStreaming,
			handleSend: send.handleSend,
			handleStop: send.handleStop,
			restoreSubagentChip,
		}),
	};
}

export type ComposerController = ReturnType<typeof useComposerController>;
