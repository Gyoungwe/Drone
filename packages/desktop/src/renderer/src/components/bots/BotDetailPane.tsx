import type { BotDetail, BotRunRecord } from "@drone/shared";
import { type MouseEvent, type ReactNode, useEffect, useState } from "react";
import { getPi } from "../../api";
import { useI18nStore, useT } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import { useSettingsStore } from "../../stores/settings";
import { Button } from "../ui/Button";
import { BotApprovalCard } from "./BotApprovalCard";
import { BotAvatar, resolveBotAvatar } from "./BotAvatar";
import { enabledBotConnectors } from "./BotConnectorPicker";
import { BotMessageBox } from "./BotMessageBox";
import { BotRunHistory } from "./BotRunHistory";
import { botSummary, scheduleSummary } from "./bot-format";
import { botRing, botStatuses, statusText } from "./bot-status";
import { BOT_TOOL_GROUPS, hostTool } from "./bot-tools";

export type BotDetailAction = "edit" | "view" | "copy";

function Field({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="grid grid-cols-[8rem_1fr] gap-2 border-t border-border/60 py-2 text-[12px]">
			<dt className="text-ink-faint">{label}</dt>
			<dd className="min-w-0 text-ink-2">{children}</dd>
		</div>
	);
}

/** 工具按用途分组后的摘要：分组名（数量），表外的归未分组。 */
function useToolSummary(tools: readonly string[]): string {
	const t = useT();
	const counts = new Map<string, number>();
	for (const name of tools) {
		const group = hostTool(name)?.group ?? "other";
		counts.set(group, (counts.get(group) ?? 0) + 1);
	}
	return BOT_TOOL_GROUPS.filter((group) => counts.has(group))
		.map((group) => `${t(`bots.tools.group.${group}`)}（${counts.get(group)}）`)
		.join("、");
}

function DetailFields({ detail }: { detail: BotDetail }) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const override = useSettingsStore((s) => s.modelPrefs?.subagentModels[detail.name]);
	const toolSummary = useToolSummary(detail.tools);
	const connectors = enabledBotConnectors(detail.tools);
	const model = override ?? detail.model;
	return (
		<dl className="mt-3">
			<Field label={t("bots.detail.duty")}>
				<p className="line-clamp-4 whitespace-pre-wrap">{detail.prompt.trim() || t("bots.detail.none")}</p>
			</Field>
			<Field label={t("bots.connectors.title")}>
				{connectors.length ? (
					<div className="flex flex-wrap gap-1">
						{connectors.map((id) => (
							<span
								key={id}
								className="rounded-full border border-border bg-canvas px-2 py-0.5 text-[11px] text-ink-2"
							>
								{t(`bots.connectors.${id}`)}
							</span>
						))}
					</div>
				) : (
					t("bots.connectors.none")
				)}
			</Field>
			<Field label={t("bots.detail.tools")}>
				{detail.tools.length ? (
					<span title={detail.tools.join(", ")}>
						{t("bots.detail.toolCount", { count: detail.tools.length })} · {toolSummary}
					</span>
				) : (
					t("bots.detail.none")
				)}
			</Field>
			<Field label={t("bots.detail.model")}>{model ?? t("bots.form.modelInherit")}</Field>
			<Field label={t("bots.detail.memory")}>{t(`bots.memory.${detail.memory ?? "unset"}`)}</Field>
			<Field label={t("bots.detail.schedule")}>
				{detail.schedule.length
					? detail.schedule.map((entry) => <p key={entry.name}>{scheduleSummary(t, entry)}</p>)
					: t("bots.detail.none")}
			</Field>
			<Field label={t("bots.detail.playbooks")}>
				{detail.playbooks.length
					? detail.playbooks.join(language === "zh" ? "、" : ", ")
					: t("bots.detail.none")}
			</Field>
		</dl>
	);
}

/** 点开一个 bot：形象、状态、岗位说明摘要等设定、确认入口与历次工作。 */
export function BotDetailPane({
	row,
	waiting,
	lastRun,
	onAction,
	onChanged,
}: {
	row: BotRow;
	waiting: number;
	lastRun: BotRunRecord | null | undefined;
	onAction: (action: BotDetailAction, detail: BotDetail, trigger: HTMLElement) => void;
	onChanged: () => void;
}) {
	const t = useT();
	const [detail, setDetail] = useState<BotDetail | null>(null);
	const [error, setError] = useState<string | null>(null);
	const { bot } = row;
	const statuses = botStatuses(row, waiting, lastRun);

	// biome-ignore lint/correctness/useExhaustiveDependencies: 内容摘要变了（文件被改）要重读正文
	useEffect(() => {
		let cancelled = false;
		setDetail(null);
		setError(null);
		getPi()
			.getBot({ id: bot.id, ...(row.cwd ? { cwd: row.cwd } : {}) })
			.then((next) => {
				if (cancelled) return;
				if (next) setDetail(next);
				else setError(t("bots.page.notFound"));
			})
			.catch((err) => !cancelled && setError(err instanceof Error ? err.message : String(err)));
		return () => {
			cancelled = true;
		};
	}, [bot.id, bot.digest, row.cwd, t]);

	const act = (action: BotDetailAction) => (event: MouseEvent<HTMLButtonElement>) =>
		detail && onAction(action, detail, event.currentTarget);

	return (
		<article className="min-w-0 flex-1 px-6 py-5" aria-label={bot.name}>
			<header className="flex flex-wrap items-center gap-3">
				<BotAvatar
					kind={resolveBotAvatar(bot.avatar, bot.name)}
					size={54}
					ring={botRing(statuses)}
					source={bot.source}
				/>
				<div className="min-w-0">
					<h2 className="truncate text-[18px] font-semibold text-ink">{bot.name}</h2>
					<p className="max-w-[64ch] text-[12px] text-ink-dim">{botSummary(t, bot)}</p>
					<p className="mt-0.5 font-mono text-[10px] text-ink-faint">{t("bots.detail.id", { id: bot.id })}</p>
				</div>
				<div className="ml-auto flex gap-2">
					{bot.source === "user" ? (
						<Button size="sm" variant="secondary" disabled={!detail} onClick={act("edit")}>
							{t("bots.detail.edit")}
						</Button>
					) : (
						<Button size="sm" variant="secondary" disabled={!detail} onClick={act("view")}>
							{t("bots.detail.view")}
						</Button>
					)}
					{bot.source === "builtin" && (
						<Button size="sm" variant="secondary" disabled={!detail} onClick={act("copy")}>
							{t("bots.detail.copy")}
						</Button>
					)}
				</div>
			</header>
			<ul className="mt-3 space-y-0.5 text-[12px]">
				{statuses.map((status) => (
					<li key={status.kind}>{statusText(t, status)}</li>
				))}
			</ul>
			{bot.main && <p className="mt-2 text-[12px] text-ink-dim">{t("bots.detail.mainNote")}</p>}
			{bot.state === "draft" && <p className="mt-2 text-[12px] text-ink-dim">{t("bots.detail.draftNote")}</p>}
			{error && <p className="mt-3 text-[12px] text-err">{error}</p>}
			{detail && bot.state === "unapproved" && (
				<BotApprovalCard row={row} detail={detail} onChanged={onChanged} />
			)}
			{bot.approval === "approved" && <p className="mt-2 text-[12px] text-ok">{t("bots.approve.done")}</p>}
			{detail && <DetailFields detail={detail} />}
			{bot.path && (
				<p className="mt-2 truncate font-mono text-[10px] text-ink-faint" title={bot.path}>
					{t("bots.detail.file")}：{bot.path}
				</p>
			)}
			<BotMessageBox row={row} />
			<BotRunHistory botId={bot.id} />
		</article>
	);
}
