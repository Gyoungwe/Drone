import type { SubagentLifecycleState } from "@drone/shared";
import {
	type FormEvent,
	type KeyboardEvent,
	type RefObject,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { useT } from "../../i18n";
import { formatErrorMessage } from "../../lib/format";
import { CountBadge, InlineBanner, Segmented, V2Button } from "../primitives";
import { SUBAGENT_FOLLOWUP_QUEUE_LIMIT } from "./subagent-lifecycle-view";

export type SubagentSendMode = "steer" | "followUp";

function ReadonlySubagentBanner({
	lifecycleState,
	onBack,
}: {
	lifecycleState: SubagentLifecycleState;
	onBack: () => void;
}) {
	const t = useT();
	const isStoppedNoReport = lifecycleState === "stopped_without_report";
	return (
		<div className="v2-subsession-readonly" data-testid="subagent-readonly-banner">
			<InlineBanner
				tone={isStoppedNoReport ? "warn" : "info"}
				actions={
					<V2Button variant="ghost" size="xs" onClick={onBack}>
						{t("subagentActivity.backToParent")}
					</V2Button>
				}
			>
				{isStoppedNoReport
					? t("subagentActivity.readonlyStoppedNoReport")
					: t("subagentActivity.readonlyArchive")}
			</InlineBanner>
		</div>
	);
}

function ComposerTopBar({
	mode,
	pendingFollowUpCount,
	onModeChange,
}: {
	mode: SubagentSendMode;
	pendingFollowUpCount: number;
	onModeChange: (next: SubagentSendMode) => void;
}) {
	const t = useT();
	return (
		<div className="v2-subsession-composer-bar">
			<Segmented
				value={mode}
				onChange={onModeChange}
				label={t("subagentActivity.deliveryMode")}
				options={[
					{ value: "steer", label: t("subagentActivity.modeSteer") },
					{ value: "followUp", label: t("subagentActivity.modeFollowUp") },
				]}
			/>
			<div className="v2-subsession-queue-meta" data-testid="subagent-queue-counter">
				<span>{t("subagentActivity.queueLabel")}</span>
				<CountBadge
					count={`${pendingFollowUpCount}/${SUBAGENT_FOLLOWUP_QUEUE_LIMIT}`}
					tone={pendingFollowUpCount >= SUBAGENT_FOLLOWUP_QUEUE_LIMIT ? "warn" : "default"}
				/>
			</div>
		</div>
	);
}

function ComposerInputRow({
	inputId,
	inputRef,
	botName,
	mode,
	text,
	sending,
	canSubmit,
	onTextChange,
	onKeyDown,
}: {
	inputId: string;
	inputRef: RefObject<HTMLTextAreaElement | null>;
	botName: string;
	mode: SubagentSendMode;
	text: string;
	sending: boolean;
	canSubmit: boolean;
	onTextChange: (next: string) => void;
	onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
}) {
	const t = useT();
	const placeholder =
		mode === "steer"
			? t("subagentActivity.placeholderSteer", { bot: botName })
			: t("subagentActivity.placeholderFollowUp", { bot: botName });
	const submitLabel = sending
		? t("subagentActivity.sending")
		: mode === "steer"
			? t("subagentActivity.sendSteer")
			: t("subagentActivity.sendFollowUp");
	return (
		<div className="v2-subsession-composer-row">
			<label htmlFor={inputId} className="sr-only">
				{t("subagentActivity.composerLabel", { bot: botName })}
			</label>
			<textarea
				ref={inputRef}
				id={inputId}
				className="v2-subsession-input"
				data-testid="subagent-composer-input"
				value={text}
				disabled={sending}
				placeholder={placeholder}
				onChange={(e) => onTextChange(e.target.value)}
				onKeyDown={onKeyDown}
			/>
			<V2Button
				type="submit"
				variant="primary"
				size="sm"
				className="v2-subsession-send-btn"
				data-testid="subagent-composer-submit"
				disabled={!canSubmit}
			>
				{submitLabel}
			</V2Button>
		</div>
	);
}

function handleComposerEnter(event: KeyboardEvent<HTMLTextAreaElement>, form: HTMLFormElement | null): void {
	if (event.key !== "Enter" || event.shiftKey) return;
	event.preventDefault();
	if (event.nativeEvent.isComposing) return;
	form?.requestSubmit();
}

export function SubagentSessionComposer({
	botName,
	resumable,
	lifecycleState,
	pendingQueueCount,
	disabled = false,
	restoredDraft,
	onSend,
	onBack,
}: {
	botName: string;
	resumable: boolean;
	lifecycleState: SubagentLifecycleState;
	pendingQueueCount: number;
	disabled?: boolean;
	restoredDraft?: { seq: number; text: string } | null;
	onSend: (text: string, mode: SubagentSendMode) => Promise<void>;
	onBack: () => void;
}) {
	const t = useT();
	const inputId = useId();
	const formRef = useRef<HTMLFormElement>(null);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const [mode, setMode] = useState<SubagentSendMode>("steer");
	const [text, setText] = useState("");
	const [sending, setSending] = useState(false);
	const [sendError, setSendError] = useState<string | null>(null);
	const lastRestoredSeq = useRef(0);

	useEffect(() => {
		if (!restoredDraft || restoredDraft.seq === lastRestoredSeq.current) return;
		lastRestoredSeq.current = restoredDraft.seq;
		setText((prev) => (prev.trim() ? `${restoredDraft.text}\n${prev}` : restoredDraft.text));
		setSendError(null);
		inputRef.current?.focus();
	}, [restoredDraft]);

	if (!resumable) return <ReadonlySubagentBanner lifecycleState={lifecycleState} onBack={onBack} />;

	const queueFull = pendingQueueCount >= SUBAGENT_FOLLOWUP_QUEUE_LIMIT;
	const locked = disabled || sending;
	const canSubmit = !locked && !queueFull && text.trim().length > 0;

	const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const trimmed = text.trim();
		if (!trimmed || locked || queueFull) return;
		setSending(true);
		setSendError(null);
		try {
			await onSend(trimmed, mode);
			setText("");
			inputRef.current?.focus();
		} catch (error) {
			setSendError(formatErrorMessage(error));
		} finally {
			setSending(false);
		}
	};

	return (
		<form
			ref={formRef}
			className="v2-subsession-composer"
			data-testid="subagent-session-composer"
			onSubmit={(e) => void handleSubmit(e)}
		>
			<ComposerTopBar mode={mode} pendingFollowUpCount={pendingQueueCount} onModeChange={setMode} />
			{queueFull && (
				<InlineBanner tone="warn" testId="subagent-queue-full-banner">
					{t("subagentActivity.queueFullHint", { max: SUBAGENT_FOLLOWUP_QUEUE_LIMIT })}
				</InlineBanner>
			)}
			{sendError && (
				<InlineBanner tone="err" testId="subagent-send-error">
					{sendError}
				</InlineBanner>
			)}
			<ComposerInputRow
				inputId={inputId}
				inputRef={inputRef}
				botName={botName}
				mode={mode}
				text={text}
				sending={locked}
				canSubmit={canSubmit}
				onTextChange={(next) => {
					setText(next);
					if (sendError) setSendError(null);
				}}
				onKeyDown={(e) => handleComposerEnter(e, formRef.current)}
			/>
		</form>
	);
}
