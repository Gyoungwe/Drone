import { CHANNEL_MESSAGE_MAX } from "@drone/shared";
import { useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import { Button } from "../ui/Button";
import { cleanBotText } from "./BotText";

type Outcome = { kind: "sent"; needsConfirm: boolean } | { kind: "error"; detail: string } | null;

/** 后端的稳定码（channel-message-*）→ 人话；其余原样作为说明。 */
function failureText(t: ReturnType<typeof useT>, failure: unknown): string {
	const message = failure instanceof Error ? failure.message : String(failure);
	if (message.includes("channel-message-too-long"))
		return t("bots.message.tooLong", { max: CHANNEL_MESSAGE_MAX });
	if (message.includes("channel-message-empty")) return t("bots.message.empty");
	return t("bots.message.failed", { detail: message });
}

/**
 * bot 详情里的「发一条消息给它」：宿主签名后写进全局频道，唤醒走分派器的规则（未确认的 bot 先进
 * 「等你确认」，不弹窗）。发完焦点留在文字框，不抢焦点。
 */
export function BotMessageBox({ row }: { row: BotRow }) {
	const t = useT();
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const [outcome, setOutcome] = useState<Outcome>(null);
	const { bot } = row;
	if (bot.main) return <p className="mt-4 text-[12px] text-ink-dim">{t("bots.message.mainBot")}</p>;
	if (row.cwd || bot.state === "draft" || bot.state === "invalid" || bot.state === "conflict") return null;
	const length = cleanBotText(text).trim().length;
	const tooLong = length > CHANNEL_MESSAGE_MAX;
	const send = () => {
		setBusy(true);
		setOutcome(null);
		getPi()
			.postChannelMessage({ botId: bot.id, text })
			.then(() => {
				setText("");
				setOutcome({ kind: "sent", needsConfirm: bot.state === "unapproved" });
			})
			.catch((failure: unknown) => setOutcome({ kind: "error", detail: failureText(t, failure) }))
			.finally(() => setBusy(false));
	};
	return (
		<section
			className="mt-4 rounded-lg border border-border p-3 text-[12px]"
			aria-label={t("bots.message.title")}
		>
			<h3 className="text-[13px] font-semibold text-ink">{t("bots.message.title")}</h3>
			<textarea
				className="mt-2 w-full resize-y rounded-md border border-border bg-surface px-2 py-2 text-[13px] text-ink placeholder:text-ink-faint"
				rows={3}
				value={text}
				aria-label={t("bots.message.title")}
				placeholder={t("bots.message.placeholder")}
				onChange={(event) => setText(event.target.value)}
			/>
			<div className="mt-1 flex flex-wrap items-center gap-2">
				<span className={`text-[11px] ${tooLong ? "text-err" : "text-ink-faint"}`}>
					{tooLong
						? t("bots.message.tooLong", { max: CHANNEL_MESSAGE_MAX })
						: t("bots.message.count", { n: length, max: CHANNEL_MESSAGE_MAX })}
				</span>
				<Button size="sm" className="ml-auto" disabled={busy || length === 0 || tooLong} onClick={send}>
					{busy ? t("bots.message.sending") : t("bots.message.send")}
				</Button>
			</div>
			<p className="mt-1 text-[11px] text-ink-faint">{t("bots.message.hint")}</p>
			{outcome?.kind === "sent" && (
				<p className="mt-1 text-ok" role="status">
					{outcome.needsConfirm ? t("bots.message.sentNeedsConfirm") : t("bots.message.sent")}
				</p>
			)}
			{outcome?.kind === "error" && (
				<p className="mt-1 text-err" role="alert">
					{outcome.detail}
				</p>
			)}
		</section>
	);
}
