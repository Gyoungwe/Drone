import "./literature-dragonfly.css";
import MarkdownRender from "markstream-react";
import { type FormEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { useT } from "../../i18n";
import { selectTranscript, type UIMessage, useTranscriptStore } from "../../stores/transcript";
import { StreamBar } from "../settings/parts";
import type { OpenLiteraturePaper } from "./LiteratureCanvas";
import { JumpSourceButton } from "./LiteratureOutlineBox";
import type { CompanionAnchor } from "./literature-storage";
import { useTrailFocus } from "./passage-jump";
import type { TrailEntry } from "./use-reading-trail";

export interface LiteratureDragonflyPaneProps {
	paper: OpenLiteraturePaper | null;
	sessionId: string | null;
	sending: boolean;
	anchors: readonly CompanionAnchor[];
	trail: readonly TrailEntry[];
	focus: { id: string; nonce: number } | null;
	onJumpSource: (pageOrRange: string, text: string) => void;
	onSendFollowUp: (text: string) => void;
	onAbort: () => void;
	onOpenInChat: () => void;
	onQuickAsk: (prompt: string) => void;
}

/** 按发送文本把伴读锚点与会话中的用户提问逐条对位（每个锚点只用一次）。 */
export function matchAnchorsToMessages(
	messages: readonly UIMessage[],
	anchors: readonly CompanionAnchor[],
): Map<string, CompanionAnchor> {
	const used = new Set<string>();
	const out = new Map<string, CompanionAnchor>();
	for (const msg of messages) {
		if (msg.kind !== "user") continue;
		const hit = anchors.find((a) => !used.has(a.id) && a.promptText.trim() === msg.text.trim());
		if (!hit) continue;
		used.add(hit.id);
		out.set(msg.id, hit);
	}
	return out;
}

interface AnchorBadge {
	anchor: CompanionAnchor;
	seq: number;
	onJump: () => void;
}

function UserBubble({ text, badge }: { text: string; badge?: AnchorBadge }) {
	const t = useT();
	return (
		<article
			className="v2-lit-df-msg is-user"
			data-testid="lit-dragonfly-msg-user"
			data-trail-id={badge?.anchor.id}
		>
			<span className="v2-lit-df-role">
				{t("literature.side.dragonflyYou")}
				{badge && (
					<span className="v2-lit-df-anchor" data-testid="lit-dragonfly-anchor">
						<span className="v2-lit-outline-seq">#{badge.seq}</span>
						<span className="v2-lit-note-page">{badge.anchor.pageOrRange}</span>
						<JumpSourceButton onClick={badge.onJump} />
					</span>
				)}
			</span>
			{badge?.anchor.sourceText && (
				<blockquote className="v2-lit-note-src">{badge.anchor.sourceText}</blockquote>
			)}
			<p className="v2-lit-df-user-text">{text}</p>
		</article>
	);
}

function DragonflyMessageBubble({ msg, badge }: { msg: UIMessage; badge?: AnchorBadge }) {
	const t = useT();
	if (msg.kind === "user") return <UserBubble text={msg.text} badge={badge} />;
	if (msg.kind === "assistant") {
		if (!msg.text.trim()) return null;
		return (
			<article className="v2-lit-df-msg is-assistant" data-testid="lit-dragonfly-msg-assistant">
				<span className="v2-lit-df-role">{t("literature.side.dragonflyBot")}</span>
				<div className="v2-lit-df-md markdown-body select-text">
					<MarkdownRender content={msg.text} final fade={false} deferNodesUntilVisible={false} />
				</div>
			</article>
		);
	}
	if (msg.kind === "error") {
		const errorText = msg.error.detail || msg.error.titleKey;
		return (
			<article className="v2-lit-df-msg is-error" role="alert" data-testid="lit-dragonfly-msg-error">
				<span className="v2-lit-df-role">{t("literature.side.dragonflyBot")}</span>
				<p className="v2-lit-df-error-text">{errorText}</p>
			</article>
		);
	}
	return null;
}

/** 原「伴读动作」页签精简为蜻蜓面板顶部的快捷提问芯片。 */
function QuickAskChips({
	disabled,
	onQuickAsk,
}: {
	disabled: boolean;
	onQuickAsk: (prompt: string) => void;
}) {
	const t = useT();
	const actions = [
		{ label: t("literature.side.chipDesign"), prompt: t("literature.side.actionDesign") },
		{ label: t("literature.side.chipMethods"), prompt: t("literature.side.actionMethods") },
		{ label: t("literature.side.chipCritique"), prompt: t("literature.side.actionCritique") },
	];
	return (
		<fieldset className="v2-lit-df-chips" aria-label={t("literature.side.actionsHeading")}>
			{actions.map((item) => (
				<button
					key={item.label}
					type="button"
					className="v2-lit-df-chip"
					data-testid="lit-dragonfly-quick"
					title={item.prompt}
					disabled={disabled}
					onClick={() => onQuickAsk(item.prompt)}
				>
					{item.label}
				</button>
			))}
		</fieldset>
	);
}

function DragonflyComposer({
	disabled,
	busy,
	onSend,
	onAbort,
}: {
	disabled: boolean;
	busy: boolean;
	onSend: (text: string) => void;
	onAbort: () => void;
}) {
	const t = useT();
	const inputId = useId();
	const [draft, setDraft] = useState("");
	const formRef = useRef<HTMLFormElement>(null);

	const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const text = draft.trim();
		if (!text || disabled || busy) return;
		setDraft("");
		onSend(text);
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key === "Enter" && !event.shiftKey) {
			event.preventDefault();
			if (event.nativeEvent.isComposing) return;
			formRef.current?.requestSubmit();
		}
	};

	return (
		<form ref={formRef} className="v2-lit-df-composer" onSubmit={handleSubmit}>
			<label htmlFor={inputId} className="v2-lit-sr-only">
				{t("literature.side.dragonflyInputLabel")}
			</label>
			<textarea
				id={inputId}
				className="v2-lit-df-input"
				data-testid="lit-dragonfly-input"
				value={draft}
				disabled={disabled}
				placeholder={t("literature.side.dragonflyInputPlaceholder")}
				onChange={(e) => setDraft(e.target.value)}
				onKeyDown={handleKeyDown}
			/>
			<div className="v2-lit-df-composer-bar">
				{busy ? (
					<button
						type="button"
						className="v2-cap-btn is-small"
						data-testid="lit-dragonfly-stop"
						onClick={onAbort}
					>
						{t("literature.side.dragonflyStop")}
					</button>
				) : (
					<button
						type="submit"
						className="v2-cap-btn is-primary is-small"
						data-testid="lit-dragonfly-send"
						disabled={disabled || !draft.trim()}
					>
						{t("literature.side.dragonflySend")}
					</button>
				)}
			</div>
		</form>
	);
}

/** 文献阅读右栏内联「蜻蜓伴读」面板：停留在本页实时流式对话与追问，不切走主对话页。 */
export function LiteratureDragonflyPane({
	paper,
	sessionId,
	sending,
	anchors,
	trail,
	focus,
	onJumpSource,
	onSendFollowUp,
	onAbort,
	onOpenInChat,
	onQuickAsk,
}: LiteratureDragonflyPaneProps) {
	const t = useT();
	const entry = useTranscriptStore((state) => selectTranscript(state, sessionId));
	const feedRef = useRef<HTMLDivElement>(null);
	const busy = sending || entry.agentActive || entry.streaming !== null;
	const streamText = entry.streaming?.text ?? "";
	const msgCount = entry.messages.length;

	useEffect(() => {
		void msgCount;
		void streamText;
		const el = feedRef.current;
		if (el) el.scrollTop = el.scrollHeight;
	}, [msgCount, streamText]);

	useTrailFocus(feedRef, focus);
	const visibleMessages = entry.messages.filter(
		(msg) => msg.kind === "user" || msg.kind === "assistant" || msg.kind === "error",
	);
	const anchorByMsg = matchAnchorsToMessages(visibleMessages, anchors);
	const seqById = new Map(trail.map((item) => [item.id, item.seq]));
	const badgeFor = (msgId: string): AnchorBadge | undefined => {
		const anchor = anchorByMsg.get(msgId);
		if (!anchor) return undefined;
		const onJump = () => onJumpSource(anchor.pageOrRange, anchor.sourceText);
		return { anchor, seq: seqById.get(anchor.id) ?? 0, onJump };
	};

	return (
		<div className="v2-lit-df-pane" data-testid="lit-side-dragonfly">
			<header className="v2-lit-df-head">
				<span className="v2-lit-df-title">{t("literature.side.dragonflyTitle")}</span>
				{sessionId && (
					<button
						type="button"
						className="v2-lit-link-btn"
						data-testid="lit-dragonfly-open-chat"
						onClick={onOpenInChat}
					>
						{t("literature.side.dragonflyOpenInChat")}
					</button>
				)}
			</header>
			<StreamBar active={busy} />
			<QuickAskChips disabled={!paper || busy} onQuickAsk={onQuickAsk} />
			<div ref={feedRef} className="v2-lit-df-feed">
				{visibleMessages.length === 0 && !streamText && !busy ? (
					<p className="v2-lit-side-empty">
						{paper ? t("literature.side.dragonflyEmpty") : t("literature.side.noDocHint")}
					</p>
				) : (
					<>
						{visibleMessages.map((msg) => (
							<DragonflyMessageBubble key={msg.id} msg={msg} badge={badgeFor(msg.id)} />
						))}
						{streamText && (
							<article className="v2-lit-df-msg is-assistant" data-testid="lit-dragonfly-streaming">
								<span className="v2-lit-df-role">{t("literature.side.dragonflyBot")}</span>
								<div className="v2-lit-df-md markdown-body select-text">
									<MarkdownRender
										content={streamText}
										final={false}
										fade={false}
										deferNodesUntilVisible={false}
									/>
								</div>
							</article>
						)}
						{busy && !streamText && (
							<p className="v2-lit-df-thinking" role="status">
								{t("literature.side.dragonflyThinking")}
							</p>
						)}
					</>
				)}
			</div>
			<DragonflyComposer disabled={!paper} busy={busy} onSend={onSendFollowUp} onAbort={onAbort} />
		</div>
	);
}
