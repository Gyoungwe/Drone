import type { HandoffRecord } from "@drone/shared";
import { useT } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { BotText, cleanBotText } from "./BotText";
import { HandoffReportBlock } from "./HandoffReport";
import type { HandoffState } from "./use-handoff";

const HANDOFF_BRIEF_FIELDS = [
	"goal",
	"scope",
	"acceptance",
	"verification",
	"deliverables",
] as const satisfies readonly (keyof HandoffRecord["brief"])[];

function useBotName(id: string | null): string | null {
	const name = useBotsStore((s) => (id ? (s.rows.find((row) => row.bot.id === id)?.bot.name ?? id) : null));
	return name === null ? null : cleanBotText(name, true);
}

function HandoffBody({ record, running }: { record: HandoffRecord; running: boolean }) {
	const t = useT();
	const from = useBotName(record.fromBotId);
	const briefFields = HANDOFF_BRIEF_FIELDS.filter((field) => record.brief[field].trim().length > 0);
	return (
		<>
			<header className="flex flex-wrap items-baseline gap-2">
				<h4 className="text-[13px] font-semibold text-ink">{t("handoffs.card.title")}</h4>
				<span className="text-[11px] text-ink-faint">
					{from ? t("handoffs.card.from", { name: from }) : t("handoffs.card.fromUnknown")}
				</span>
			</header>
			{record.signatureValid === false && (
				<p className="mt-1 rounded border border-err/40 bg-err/5 px-2 py-1 text-err" role="note">
					{t("handoffs.signature.invalid")}
				</p>
			)}
			{briefFields.length > 0 && (
				<dl className="mt-1">
					{briefFields.map((field) => (
						<div key={field} className="grid grid-cols-[6rem_1fr] gap-2 py-0.5">
							<dt className="text-ink-faint">{t(`handoffs.brief.${field}`)}</dt>
							<dd className="min-w-0 text-ink-2">
								<BotText text={record.brief[field]} />
							</dd>
						</div>
					))}
				</dl>
			)}
			<HandoffReportBlock record={record} running={running} />
		</>
	);
}

/** 一次带交接的工作展开后的任务书卡：任务书五项 + 回报。 */
export function HandoffCard({ handoff, running }: { handoff: HandoffState; running: boolean }) {
	const t = useT();
	return (
		<section
			className="mt-2 min-w-0 border-l-2 border-border-strong pl-4 py-1 text-[12px]"
			aria-label={t("handoffs.card.label")}
		>
			{handoff.state === "ready" ? (
				<HandoffBody record={handoff.record} running={running} />
			) : handoff.state === "error" ? (
				<p className="text-err">{t("handoffs.card.loadFailed", { error: handoff.error })}</p>
			) : handoff.state === "missing" ? (
				<p className="text-ink-faint">{t("handoffs.card.missing")}</p>
			) : (
				<p className="text-ink-faint">{t("handoffs.card.loading")}</p>
			)}
		</section>
	);
}
