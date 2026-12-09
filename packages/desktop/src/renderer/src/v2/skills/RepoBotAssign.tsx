import { type CSSProperties, useId, useState } from "react";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { useT } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import { PopoverCard, StatusChip, V2Button } from "../primitives";
import { canEdit, type RepoCoverage, repoBulkAllBotsTargets, repoCoverage, stripBots } from "./assignment";
import type { RowEnv } from "./CapabilityRowActions";
import { reportFailure, toggleRepoForAllBots, toggleRepoForBot } from "./skill-actions";
import type { SkillRepoGroup } from "./skill-repo-groups";
import "./skill-bot-assign.css";

function coverageLabel(t: ReturnType<typeof useT>, cov: RepoCoverage): string {
	const key =
		cov.state === "all"
			? "skillsConnections.v2.repoAssignStateAll"
			: cov.state === "partial"
				? "skillsConnections.v2.repoAssignStatePartial"
				: "skillsConnections.v2.repoAssignStateNone";
	return t(key, { lit: cov.litCount, total: cov.total });
}

function coverageTone(state: RepoCoverage["state"]): "ok" | "warn" | "idle" {
	if (state === "all") return "ok";
	if (state === "partial") return "warn";
	return "idle";
}

function RepoBotStrip(props: {
	group: SkillRepoGroup;
	skillNames: readonly string[];
	shown: readonly BotRow[];
	env: RowEnv;
	busy: boolean;
	onToggleOne: (row: BotRow) => void;
}) {
	const t = useT();
	return (
		<fieldset
			className="v2-repo-bot-strip"
			aria-label={t("skillsConnections.v2.repoAssignTitle", { repo: props.group.title })}
		>
			{props.shown.map((row) => {
				const cov = repoCoverage(props.skillNames, row.bot, props.env.ctx);
				const editable = canEdit(row.bot);
				const title = editable
					? t("skillsConnections.v2.repoAssignBotTitle", {
							name: row.bot.name,
							state: coverageLabel(t, cov),
						})
					: t("skillsConnections.v2.botReadOnly", { name: row.bot.name });
				const cls =
					cov.state === "all"
						? "v2-repo-bot-btn is-all"
						: cov.state === "partial"
							? "v2-repo-bot-btn is-partial"
							: "v2-repo-bot-btn";
				return (
					<button
						key={row.key}
						type="button"
						className={cls}
						aria-pressed={cov.state === "all"}
						aria-label={title}
						title={title}
						disabled={props.busy || !editable}
						data-testid={`v2-repo-bot-toggle-${props.group.id}-${row.bot.id}`}
						onClick={() => props.onToggleOne(row)}
					>
						<BotAvatar kind={resolveBotAvatar(row.bot.avatar, row.bot.name)} size={24} />
					</button>
				);
			})}
		</fieldset>
	);
}

function RepoBotPopover(props: {
	popoverId: string;
	anchorName: string;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	group: SkillRepoGroup;
	skillNames: readonly string[];
	shown: readonly BotRow[];
	env: RowEnv;
	busy: boolean;
	onToggleOne: (row: BotRow) => void;
	onToggleAll: () => void;
}) {
	const t = useT();
	const allPlan = repoBulkAllBotsTargets(props.skillNames, props.env.rows, props.env.ctx);
	return (
		<PopoverCard
			id={props.popoverId}
			anchorName={props.anchorName}
			placement="bottom-end"
			open={props.open}
			onOpenChange={props.onOpenChange}
			ariaLabel={t("skillsConnections.v2.repoAssignTitle", { repo: props.group.title })}
			className="v2-repo-bot-popover"
			testId={`v2-repo-bot-popover-${props.group.id}`}
		>
			<div className="v2-repo-bot-popover-head">
				<span>{t("skillsConnections.v2.repoAssignTitle", { repo: props.group.title })}</span>
			</div>
			<div className="v2-repo-bot-popover-list">
				{props.shown.map((row) => {
					const cov = repoCoverage(props.skillNames, row.bot, props.env.ctx);
					return (
						<button
							key={row.key}
							type="button"
							className="v2-repo-bot-popover-row"
							disabled={props.busy || !canEdit(row.bot)}
							onClick={() => props.onToggleOne(row)}
						>
							<span className="v2-repo-bot-popover-id">
								<BotAvatar kind={resolveBotAvatar(row.bot.avatar, row.bot.name)} size={24} />
								<span>{row.bot.name}</span>
							</span>
							<StatusChip tone={coverageTone(cov.state)}>{coverageLabel(t, cov)}</StatusChip>
						</button>
					);
				})}
			</div>
			<div className="v2-repo-bot-popover-foot">
				<V2Button
					size="sm"
					variant={allPlan.light ? "primary" : "secondary"}
					disabled={props.busy || allPlan.targets.length === 0}
					data-testid={`v2-repo-bot-all-${props.group.id}`}
					onClick={props.onToggleAll}
				>
					{t(
						allPlan.light ? "skillsConnections.v2.repoAssignAllOn" : "skillsConnections.v2.repoAssignAllOff",
					)}
				</V2Button>
			</div>
		</PopoverCard>
	);
}

/** 仓库分组头部的整仓 Bot 一键开关：紧凑头像条 + 原生 PopoverCard 覆盖明细与全 Bot 切换。 */
export function RepoBotAssign({ group, env }: { group: SkillRepoGroup; env: RowEnv }) {
	const t = useT();
	const [busy, setBusy] = useState(false);
	const [open, setOpen] = useState(false);
	const safeId = useId().replaceAll(/[^a-z0-9_-]/giu, "");
	const popoverId = `v2-repo-bot-pop-${safeId}`;
	const anchorName = `--v2-repo-bot-anchor-${safeId}`;

	const skillNames = group.skills.map((skill) => skill.name);
	const firstSkill = skillNames[0];
	if (!firstSkill) return null;
	const shown = stripBots(env.rows, { kind: "skill", name: firstSkill });
	if (shown.length === 0) return null;

	const run = (work: () => Promise<void>) => {
		setBusy(true);
		void work()
			.catch(reportFailure)
			.finally(() => setBusy(false));
	};
	const toggleOne = (row: BotRow) => {
		if (!canEdit(row.bot) || busy) return;
		run(() => toggleRepoForBot(group.title, skillNames, row, env.ctx, env.cwd));
	};
	const toggleAll = () => {
		if (busy) return;
		run(() => toggleRepoForAllBots(group.title, skillNames, env.rows, env.ctx, env.cwd));
	};

	return (
		<div className="v2-repo-bot-assign" data-testid={`v2-repo-bot-assign-${group.id}`}>
			<RepoBotStrip
				group={group}
				skillNames={skillNames}
				shown={shown}
				env={env}
				busy={busy}
				onToggleOne={toggleOne}
			/>
			<span style={{ anchorName } as CSSProperties}>
				<V2Button
					size="sm"
					variant="ghost"
					disabled={busy}
					aria-expanded={open}
					aria-controls={popoverId}
					data-testid={`v2-repo-bot-menu-${group.id}`}
					onClick={() => setOpen((prev) => !prev)}
				>
					{t("skillsConnections.v2.repoAssignBtn")}
				</V2Button>
			</span>
			<RepoBotPopover
				popoverId={popoverId}
				anchorName={anchorName}
				open={open}
				onOpenChange={setOpen}
				group={group}
				skillNames={skillNames}
				shown={shown}
				env={env}
				busy={busy}
				onToggleOne={toggleOne}
				onToggleAll={toggleAll}
			/>
		</div>
	);
}
