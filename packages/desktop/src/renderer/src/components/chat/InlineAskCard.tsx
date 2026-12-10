import {
	type AskQuestion,
	type AskRequest,
	type AskResponse,
	answerSummary,
	buildInlineResponse,
	emptyDrafts,
	type InlineDrafts,
	missingRequired,
	pickByNumber,
} from "@drone/shared";
import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { useTranscriptStore } from "../../stores/transcript";
import { V2Button } from "../../v2/primitives";
import { PromptCard, PromptKbd } from "../ui/PromptCard";

/** 等待时长（每秒刷新）。 */
function useWaited(since: number): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, []);
	return Math.max(0, now - since);
}

/** 仅当选项文案/描述真实溢出时写入原生 title tooltip，未截断时不显示冗余提示。 */
function syncOverflowTitles(container: HTMLElement): void {
	for (const el of container.querySelectorAll<HTMLElement>("[data-overflow-title]")) {
		const fullText = el.dataset.overflowTitle;
		if (!fullText) continue;
		const isOverflowing = el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight;
		if (isOverflowing) el.setAttribute("title", fullText);
		else el.removeAttribute("title");
	}
}

function InlineAskOptions({
	question,
	values,
	recommended,
	recommendedLabel,
	onPick,
}: {
	question: AskQuestion;
	values: string[];
	recommended: string | undefined;
	recommendedLabel: string;
	onPick: (nextValues: string[]) => void;
}) {
	if (question.type === "text") return null;
	return (
		<div className="inline-ask-options">
			{question.options.map((option, i) => {
				const on = values.includes(option.value);
				const nextValues =
					question.type === "multi"
						? on
							? values.filter((v) => v !== option.value)
							: [...values, option.value]
						: [option.value];
				return (
					<button
						key={option.value}
						type="button"
						aria-pressed={on}
						className="inline-ask-option min-w-0"
						onMouseEnter={(e) => syncOverflowTitles(e.currentTarget)}
						onFocus={(e) => syncOverflowTitles(e.currentTarget)}
						onClick={() => onPick(nextValues)}
					>
						<kbd className="shrink-0">{i + 1}</kbd>
						<span data-overflow-title={option.label} className="inline-ask-option-label min-w-0 truncate">
							{option.label}
						</span>
						{(option.recommended || option.value === recommended) && (
							<span className="inline-ask-rec shrink-0">{recommendedLabel}</span>
						)}
						{option.description && (
							<span
								data-overflow-title={option.description}
								className="inline-ask-option-desc min-w-0 max-w-[48%] truncate"
							>
								{option.description}
							</span>
						)}
					</button>
				);
			})}
		</div>
	);
}

function InlineAskFooter({
	page,
	last,
	required,
	busy,
	onPrev,
	onSkip,
	onNext,
}: {
	page: number;
	last: boolean;
	required: boolean;
	busy: boolean;
	onPrev: () => void;
	onSkip: () => void;
	onNext: () => void;
}) {
	const t = useT();
	return (
		<>
			{page > 0 && (
				<V2Button size="sm" variant="ghost" className="mr-auto" onClick={onPrev}>
					{t("ask.inline.prev")}
				</V2Button>
			)}
			{!required && (
				<V2Button size="sm" variant="secondary" onClick={onSkip}>
					{t("ask.inline.skip")}
				</V2Button>
			)}
			<V2Button size="sm" variant="primary" disabled={busy} onClick={onNext}>
				{last ? t("ask.inline.submit") : t("ask.inline.next")}
				<PromptKbd inverted>Enter</PromptKbd>
			</V2Button>
		</>
	);
}

function useDigitShortcut(
	question: AskQuestion | undefined,
	busy: boolean,
	onPickDigit: (question: AskQuestion, digit: number) => void,
) {
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (!question || busy) return;
			const target = e.target as HTMLElement | null;
			if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable))
				return;
			if (e.metaKey || e.ctrlKey || e.altKey) return;
			const digit = Number(e.key);
			if (digit >= 1 && digit <= 9 && question.type !== "text") {
				e.preventDefault();
				onPickDigit(question, digit);
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [question, busy, onPickDigit]);
}

/**
 * 对话流内联问询卡（P9）：多题分页、数字键选项、推荐项标记、自行输入、跳过、缺答提示、等待计时。
 * 回答后在流里留一行「你回复了「…」」。
 */
export function InlineAskCard({
	request,
	receivedAt,
	onRespond,
}: {
	request: AskRequest;
	receivedAt: number;
	onRespond: (requestId: string, response: AskResponse) => Promise<void>;
}) {
	const t = useT();
	const [drafts, setDrafts] = useState<InlineDrafts>(() => emptyDrafts(request));
	const [page, setPage] = useState(0);
	const [missing, setMissing] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const ref = useRef<HTMLDivElement>(null);
	const waited = useWaited(receivedAt);
	const question = request.questions[page];
	const draft = question ? drafts[question.id] : undefined;
	const last = page >= request.questions.length - 1;

	const update = (patch: Partial<InlineDrafts[string]>) => {
		if (!question) return;
		setDrafts((d) => ({
			...d,
			[question.id]: { ...(d[question.id] ?? { values: [], custom: "", skipped: false }), ...patch },
		}));
		setMissing((m) => m.filter((id) => id !== question.id));
	};

	const submit = async () => {
		const lacking = missingRequired(request, drafts);
		if (lacking.length) {
			setMissing(lacking.map((q) => q.id));
			setPage(request.questions.findIndex((q) => q.id === lacking[0]?.id));
			return;
		}
		const response = buildInlineResponse(request, drafts);
		setBusy(true);
		setError("");
		try {
			await onRespond(request.id, response);
			useTranscriptStore
				.getState()
				.appendAskReceipt(
					request.sessionId,
					answerSummary(request, response) || t("ask.inline.skippedAll"),
					Date.now() - receivedAt,
				);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	};

	const next = () => (last ? void submit() : setPage((p) => p + 1));

	useDigitShortcut(question, busy, (activeQuestion, digit) => {
		setDrafts((d) => {
			const cur = d[activeQuestion.id] ?? { values: [], custom: "", skipped: false };
			return {
				...d,
				[activeQuestion.id]: {
					...cur,
					values: pickByNumber(activeQuestion, cur.values, digit),
					skipped: false,
				},
			};
		});
		setMissing((m) => m.filter((id) => id !== activeQuestion.id));
	});

	const handleCardKeyDown = (e: ReactKeyboardEvent<HTMLElement>) => {
		if (busy || e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return;
		if (e.metaKey || e.ctrlKey || e.altKey) return;
		const target = e.target as HTMLElement | null;
		// 焦点在按钮或提交控件上时交给浏览器原生触发，不劫持 Enter 误提交/误选背后项
		if (target?.closest("button, a, [role='button'], input[type='submit'], input[type='button']")) return;
		if (target?.tagName === "TEXTAREA") return;
		e.preventDefault();
		next();
	};

	if (!question || !draft) return null;
	return (
		<PromptCard
			cardRef={ref}
			tone="accent"
			testId="inline-ask"
			ariaBusy={busy}
			onKeyDown={handleCardKeyDown}
			className="inline-ask flex max-h-[60vh] w-full max-w-[760px] flex-col"
			bodyClassName="min-h-0 flex-1 overflow-y-auto overscroll-contain"
			title={request.title || t("ask.inline.title")}
			headerRight={
				<div className="flex shrink-0 items-center gap-2 text-[11px] tabular-nums text-ink-faint">
					{request.questions.length > 1 && (
						<span className="inline-ask-page rounded-full bg-hover px-2 py-0.5 text-ink-dim">
							{page + 1}/{request.questions.length}
						</span>
					)}
					<span className="inline-ask-wait">
						{t("ask.inline.waiting", { seconds: Math.floor(waited / 1000) })}
					</span>
				</div>
			}
			error={error || (missing.includes(question.id) ? t("ask.inline.missing") : undefined)}
			footer={
				<InlineAskFooter
					page={page}
					last={last}
					required={Boolean(question.required)}
					busy={busy}
					onPrev={() => setPage((p) => p - 1)}
					onSkip={() => {
						update({ values: [], custom: "", skipped: true });
						next();
					}}
					onNext={next}
				/>
			}
		>
			<div className="space-y-2">
				{request.source?.taskSummary && (
					<p className="text-xs text-ink-dim">
						{t("ask.inline.botTask", {
							agent: request.source.botName,
							task: request.source.taskSummary,
						})}
					</p>
				)}
				<div className="inline-ask-prompt text-[13px] font-medium text-ink">
					{question.prompt || question.label}
					{question.required && <span className="inline-ask-required">*</span>}
				</div>
				<InlineAskOptions
					question={question}
					values={draft.values}
					recommended={question.recommendation?.value}
					recommendedLabel={t("ask.inline.recommended")}
					onPick={(values) => update({ values, skipped: false })}
				/>
				{question.allowCustomText !== false && (
					<input
						className="inline-ask-custom w-full"
						placeholder={t(
							question.type === "text" ? "ask.inline.answerPlaceholder" : "ask.inline.customPlaceholder",
						)}
						value={draft.custom}
						onChange={(e) => update({ custom: e.target.value, skipped: false })}
					/>
				)}
			</div>
		</PromptCard>
	);
}
