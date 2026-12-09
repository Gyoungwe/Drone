import { useState } from "react";
import { getPi } from "../../api";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { useT } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import { V2Button } from "../primitives";
import {
	type AssignContext,
	type Assignment,
	allLit,
	blocksUnlight,
	canEdit,
	isLit,
	type LitSource,
	litSource,
	stripBots,
} from "./assignment";
import type { CapItem, ConfigTarget } from "./capability-items";
import {
	checkSkillRepo,
	removeCapability,
	reportFailure,
	toggleAll,
	toggleAssignment,
	toggleMcpServer,
	updateSkillItem,
	updateSkillRepo,
} from "./skill-actions";

export interface RowEnv {
	rows: readonly BotRow[];
	ctx: AssignContext;
	cwd: string | null;
	onChanged: () => void;
	onConfig: (target: ConfigTarget) => void;
	selectedId?: string | null;
	onSelect?: (item: CapItem) => void;
}

function useBusyAction() {
	const [busy, setBusy] = useState(false);
	const run = (work: () => Promise<unknown>, onDone?: () => void) => {
		setBusy(true);
		void work()
			.then((res) => res !== false && onDone?.())
			.catch(reportFailure)
			.finally(() => setBusy(false));
	};
	return { busy, run };
}

function lightTitle(
	t: ReturnType<typeof useT>,
	row: BotRow,
	lit: boolean,
	source: LitSource,
	blocked: boolean,
) {
	const name = row.bot.name;
	if (!canEdit(row.bot)) return t("skillsConnections.v2.botReadOnly", { name });
	if (blocked) return t("skillsConnections.v2.mcpLastServer", { name });
	if (!lit) return t("skillsConnections.v2.botUnlit", { name });
	if (source === "main-all") return t("skillsConnections.v2.botLitMainAll", { name });
	if (source === "auto") return t("skillsConnections.v2.botLitAuto", { name });
	if (source === "override") return t("skillsConnections.v2.botLitOverride", { name });
	return t("skillsConnections.v2.botLit", { name });
}

function LightButton(p: {
	row: BotRow;
	assign: Assignment;
	ctx: AssignContext;
	busy: boolean;
	onToggle: (light: boolean) => void;
}) {
	const t = useT();
	const lit = isLit(p.assign, p.row.bot, p.ctx);
	const source = litSource(p.assign, p.row.bot, p.ctx);
	const blocked = lit && blocksUnlight(p.assign, p.row.bot, p.ctx);
	const title = lightTitle(t, p.row, lit, source, blocked);
	return (
		<button
			type="button"
			className={`v2-cap-light${lit ? " is-lit" : ""}`}
			aria-pressed={lit}
			aria-label={title}
			title={title}
			disabled={p.busy || blocked || !canEdit(p.row.bot)}
			onClick={() => p.onToggle(!lit)}
		>
			<BotAvatar kind={resolveBotAvatar(p.row.bot.avatar, p.row.bot.name)} size={24} />
		</button>
	);
}

export function RepoJumpButton({ item }: { item: CapItem }) {
	const t = useT();
	const repoUrl = item.repoUrl;
	const label = repoUrl
		? t("skillsConnections.v2.jumpRepo", { url: repoUrl })
		: t("skillsConnections.v2.jumpRepoLocal");
	return (
		<button
			type="button"
			className="v2-cap-jump"
			title={label}
			aria-label={label}
			disabled={!repoUrl}
			data-testid={`v2-cap-repo-${item.id}`}
			onClick={() => repoUrl && void getPi().openResourceExternal(repoUrl)}
		>
			<svg
				width="13"
				height="13"
				viewBox="0 0 24 24"
				fill="none"
				stroke="currentColor"
				strokeWidth="1.8"
				aria-hidden="true"
			>
				<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3" />
			</svg>
		</button>
	);
}

export function BotStrip({ item, assign, env }: { item: CapItem; assign: Assignment; env: RowEnv }) {
	const t = useT();
	const { busy, run } = useBusyAction();
	const shown = stripBots(env.rows, assign);
	const every = allLit(env.rows, assign, env.ctx);
	return (
		<div className="v2-cap-assign">
			<button
				type="button"
				className={`v2-cap-all${every ? " is-lit" : ""}`}
				disabled={busy}
				title={t(every ? "skillsConnections.v2.assignAllOff" : "skillsConnections.v2.assignAllOn")}
				onClick={() => run(() => toggleAll(item, env.rows, env.ctx, env.cwd))}
			>
				{t("skillsConnections.v2.assignAll")}
			</button>
			<fieldset className="v2-cap-strip" aria-label={t("skillsConnections.v2.stripLabel")}>
				{shown.map((row) => (
					<LightButton
						key={row.key}
						row={row}
						assign={assign}
						ctx={env.ctx}
						busy={busy}
						onToggle={(light) => run(() => toggleAssignment(item, row, light, env.ctx, env.cwd))}
					/>
				))}
			</fieldset>
			<RepoJumpButton item={item} />
		</div>
	);
}

export function DeleteButton({
	item,
	env,
	compact = false,
}: {
	item: CapItem;
	env: RowEnv;
	compact?: boolean;
}) {
	const t = useT();
	const { busy, run } = useBusyAction();
	const label =
		item.remove?.kind === "package" || item.remove?.kind === "repo"
			? t("skillsConnections.v2.uninstallBtn")
			: t("skillsConnections.v2.deleteBtn");
	const reason = !item.remove ? t("skillsConnections.v2.builtinImmutable") : undefined;
	return (
		<button
			type="button"
			className={`v2-cap-danger${compact ? " is-small" : ""}`}
			disabled={busy || !item.remove}
			title={reason}
			aria-label={reason ? `${label}（${reason}）` : undefined}
			onClick={() => item.remove && run(() => removeCapability(item, env.cwd), env.onChanged)}
			data-testid={`v2-cap-delete-${item.id}`}
		>
			{label}
		</button>
	);
}

export function McpToggleButton({ item, env }: { item: CapItem; env: RowEnv }) {
	const t = useT();
	const { busy, run } = useBusyAction();
	if (!item.toggleMcp) return null;
	return (
		<V2Button
			size="sm"
			disabled={busy}
			onClick={() => run(() => toggleMcpServer(item, env.cwd), env.onChanged)}
		>
			{t(item.toggleMcp.disabled ? "skillsConnections.v2.enable" : "skillsConnections.v2.disable")}
		</V2Button>
	);
}

export function SkillUpdateButton({
	item,
	env,
	compact = false,
}: {
	item: CapItem;
	env: RowEnv;
	compact?: boolean;
}) {
	const t = useT();
	const { busy, run } = useBusyAction();
	const target = item.skillUpdate;
	if (!target) return null;
	return (
		<V2Button
			size={compact ? "sm" : "md"}
			disabled={busy}
			title={t("skillsConnections.v2.skillUpdateTitle", { name: item.name, repo: target.repoLabel })}
			onClick={() => run(() => updateSkillItem(item), env.onChanged)}
			data-testid={`v2-cap-update-${item.id}`}
		>
			{busy ? t("skillsConnections.v2.skillUpdating") : t("skillsConnections.v2.skillUpdate")}
		</V2Button>
	);
}

/** 技能仓库检查更新 / 拉取更新共用按钮组（CapabilityRow 与 SkillRepoActions 共用）。 */
export function RepoUpdateButtons({ item, env }: { item: CapItem; env: RowEnv }) {
	const t = useT();
	const [busy, setBusy] = useState<"check" | "update" | null>(null);
	const repoId = item.repoId;
	if (!repoId) return null;
	const run = (mode: "check" | "update", work: () => Promise<void>) => {
		setBusy(mode);
		void work()
			.then(env.onChanged)
			.catch(reportFailure)
			.finally(() => setBusy(null));
	};
	return (
		<>
			<V2Button
				size="sm"
				disabled={busy !== null}
				onClick={() => run("check", () => checkSkillRepo(repoId, item.name))}
			>
				{busy === "check" ? t("skillsConnections.v2.repoChecking") : t("skillsConnections.v2.repoCheck")}
			</V2Button>
			<V2Button
				size="sm"
				variant={item.repoUpdateAvailable ? "primary" : "secondary"}
				disabled={busy !== null}
				onClick={() => run("update", () => updateSkillRepo(repoId, item.name))}
			>
				{busy === "update" ? t("skillsConnections.v2.repoUpdating") : t("skillsConnections.v2.repoUpdate")}
			</V2Button>
		</>
	);
}
