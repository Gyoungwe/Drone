import "./literature-dragonfly.css";
import MarkdownRender from "markstream-react";
import { type FormEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { useT } from "../../i18n";
import { selectTranscript, type UIMessage, useTranscriptStore } from "../../stores/transcript";
import { StreamBar } from "../settings/parts";
import type { OpenLiteraturePaper } from "./LiteratureCanvas";

export interface LiteratureDragonflyPaneProps {
	paper: OpenLiteraturePaper | null;
	sessionId: string | null;
	sending: boolean;
	onSendFollowUp: (text: string) => void;
	onAbort: () => void;
	onOpenInChat: () => void;
	onQuickAsk: (prompt: string) => void;
}

function DragonflyMessageBubble({ msg }: { msg: UIMessage }) {
	const t = useT();
	if (msg.kind === "user") {
		return (
			<article className="v2-lit-df-msg is-user" data-testid="lit-dragonfly-msg-user">
				<span className="v2-lit-df-role">{t("literature.side.dragonflyYou")}</span>
				<p className="v2-lit-df-user-text">{msg.text}</p>
			</article>
		);
	}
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

function DragonflyEmptyBody({
	paper,
	onQuickAsk,
}: {
	paper: OpenLiteraturePaper | null;
	onQuickAsk: (prompt: string) => void;
}) {
	const t = useT();
	if (!paper) return <p className="v2-lit-side-empty">{t("literature.side.noDocHint")}</p>;
	const actions = [
		t("literature.side.actionDesign"),
		t("literature.side.actionMethods"),
		t("literature.side.actionCritique"),
	];
	return (
		<div className="v2-lit-df-empty">
			<p className="v2-lit-side-empty">{t("literature.side.dragonflyEmpty")}</p>
			<div className="v2-lit-action-list">
				{actions.map((prompt) => (
					<button key={prompt} type="button" className="v2-lit-action-btn" onClick={() => onQuickAsk(prompt)}>
						{prompt}
					</button>
				))}
			</div>
		</div>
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

	const visibleMessages = entry.messages.filter(
		(msg) => msg.kind === "user" || msg.kind === "assistant" || msg.kind === "error",
	);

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
			<div ref={feedRef} className="v2-lit-df-feed">
				{visibleMessages.length === 0 && !streamText && !busy ? (
					<DragonflyEmptyBody paper={paper} onQuickAsk={onQuickAsk} />
				) : (
					<>
						{visibleMessages.map((msg) => (
							<DragonflyMessageBubble key={msg.id} msg={msg} />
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
