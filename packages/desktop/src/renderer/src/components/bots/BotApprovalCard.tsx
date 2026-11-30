import type { BotDetail } from "@drone/shared";
import { useState } from "react";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { type BotRow, useBotsStore } from "../../stores/bots";
import { Button } from "../ui/Button";
import { BotPromptPreview } from "./BotPromptPreview";
import { botErrorText, parseBotError } from "./bot-errors";

/**
 * 名册里的确认入口：非自带、还没在本次打开 Drone 期间确认过的定义。先看正文再确认；
 * 确认时带名册给出的内容摘要，摘要对不上（文件变了）提示重新查看并刷新。
 */
export function BotApprovalCard({
	row,
	detail,
	onChanged,
}: {
	row: BotRow;
	detail: BotDetail;
	onChanged: () => void;
}) {
	const t = useT();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const digest = row.bot.digest;
	const stale = !digest || detail.digest !== digest;
	// 同编号 = 同一个记忆作者：覆盖自带的，或项目里的与全局名册里的同编号
	const sharedWith = useBotsStore((s) =>
		row.bot.overridesBuiltin
			? row.bot.name
			: s.rows.find((other) => other.key !== row.key && other.bot.id === row.bot.id)?.bot.name,
	);

	const confirm = async () => {
		if (!digest) return;
		setBusy(true);
		setError(null);
		try {
			await getPi().approveBot({ id: row.bot.id, digest, ...(row.cwd ? { cwd: row.cwd } : {}) });
			onChanged();
		} catch (err) {
			setError(botErrorText(t, err));
			if (parseBotError(err).code === "bot-definition-changed") onChanged();
		} finally {
			setBusy(false);
		}
	};

	return (
		<section
			className="mt-3 rounded-xl border border-warn/50 bg-surface p-3"
			aria-label={t("bots.approve.title")}
			data-testid="bot-approval-card"
		>
			<h3 className="text-[13px] font-semibold text-warn">{t("bots.approve.title")}</h3>
			{row.bot.confirmedBefore && (
				<p className="mt-1 text-[11px] text-ink-faint">{t("bots.approve.confirmedBefore")}</p>
			)}
			<BotPromptPreview text={detail.prompt} warning={t("bots.approve.warning")} />
			{sharedWith && (
				<p className="mt-2 text-[12px] text-warn" role="note">
					{t("bots.approve.sharedId", { name: sharedWith })}
				</p>
			)}
			<p className="mt-2 text-[11px] text-ink-dim">{t("bots.approve.session")}</p>
			{(stale || error) && (
				<p className="mt-2 rounded-lg bg-err/10 px-2 py-2 text-[12px] text-err" role="alert">
					{error ?? t("bots.approve.changed")}
				</p>
			)}
			<div className="mt-2 flex justify-end gap-2">
				{stale && (
					<Button size="sm" onClick={onChanged}>
						{t("bots.approve.reload")}
					</Button>
				)}
				<Button variant="primary" size="sm" disabled={busy || stale} onClick={() => void confirm()}>
					{busy ? t("bots.approve.confirming") : t("bots.approve.confirm")}
				</Button>
			</div>
		</section>
	);
}
