import { useState } from "react";
import { getPi } from "../../api";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { useT } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import {
	type AssignContext,
	type Assignment,
	allLit,
	blocksUnlight,
	canEdit,
	isLit,
	stripBots,
} from "./assignment";
import { BriefEditor } from "./BriefEditor";
import { BuiltinPackButtons } from "./builtin-skill-repos";
import { type CapItem, type ConfigTarget, formatRepoDisplay } from "./capability-items";
import {
	checkSkillRepo,
	openBot,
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

const NOTE_KEYS = {
	builtin: "skillsConnections.v2.pluginBuiltin",
	webdav: "skillsConnections.v2.webdavFollows",
	repo: "skillsConnections.v2.repoNote",
} as const;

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

function lightTitle(t: ReturnType<typeof useT>, row: BotRow, lit: boolean, blocked: boolean) {
	const name = row.bot.name;
	if (!canEdit(row.bot)) return t("skillsConnections.v2.botReadOnly", { name });
	if (blocked) return t("skillsConnections.v2.mcpLastServer", { name });
	return t(lit ? "skillsConnections.v2.botLit" : "skillsConnections.v2.botUnlit", { name });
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
	const blocked = lit && blocksUnlight(p.assign, p.row.bot, p.ctx);
	const title = lightTitle(t, p.row, lit, blocked);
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

function RepoJumpButton({ item }: { item: CapItem }) {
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
		<button
			type="button"
			className="v2-cap-btn is-small"
			disabled={busy}
			onClick={() => run(() => toggleMcpServer(item, env.cwd), env.onChanged)}
		>
			{t(item.toggleMcp.disabled ? "skillsConnections.v2.enable" : "skillsConnections.v2.disable")}
		</button>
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
		<button
			type="button"
			className={`v2-cap-btn${compact ? " is-small" : ""}`}
			disabled={busy}
			title={t("skillsConnections.v2.skillUpdateTitle", { name: item.name, repo: target.repoLabel })}
			onClick={() => run(() => updateSkillItem(item), env.onChanged)}
			data-testid={`v2-cap-update-${item.id}`}
		>
			{busy ? t("skillsConnections.v2.skillUpdating") : t("skillsConnections.v2.skillUpdate")}
		</button>
	);
}

function InlineDrawer({ item, env }: { item: CapItem; env: RowEnv }) {
	const t = useT();
	const mainKey = env.rows.find((row) => row.bot.main)?.key;
	const { config } = item;
	return (
		<div className="v2-cap-drawer" data-testid="v2-cap-drawer">
			{item.briefInput && (
				<BriefEditor key={item.brief ?? ""} input={item.briefInput} original={item.description} />
			)}
			{item.address && (
				<input
					className="v2-cap-field"
					readOnly
					value={item.address}
					aria-label={t("skillsConnections.v2.fieldAddress")}
				/>
			)}
			<div className="v2-cap-drawer-foot">
				<div className="v2-cap-drawer-left">
					<McpToggleButton item={item} env={env} />
					<DeleteButton item={item} env={env} />
					{mainKey && (
						<button type="button" className="v2-cap-btn is-small" onClick={() => openBot(mainKey)}>
							{t("skillsConnections.v2.gotoBot")}
						</button>
					)}
				</div>
				{item.category === "mcp" && (
					<button
						type="button"
						className="v2-cap-btn"
						onClick={() => void getPi().openMcpConfig(env.cwd ?? undefined)}
					>
						{t("skillsConnections.v2.openConfigFile")}
					</button>
				)}
				{config && (
					<button type="button" className="v2-cap-btn is-primary" onClick={() => env.onConfig(config)}>
						{t("skillsConnections.v2.openSettings")}
					</button>
				)}
			</div>
		</div>
	);
}

function RowOriginBadge({ item }: { item: CapItem }) {
	const t = useT();
	const repoUrl = item.repoUrl;
	if (repoUrl) {
		return (
			<button
				type="button"
				className="v2-cap-origin-link"
				title={t("skillsConnections.v2.jumpRepo", { url: repoUrl })}
				data-testid={`v2-cap-origin-${item.id}`}
				onClick={() => void getPi().openResourceExternal(repoUrl)}
			>
				{formatRepoDisplay(repoUrl)} ↗
			</button>
		);
	}
	if (!item.originShort) return null;
	return (
		<span className="v2-cap-origin-tag" title={item.originLabel} data-testid={`v2-cap-origin-${item.id}`}>
			{item.originShort}
		</span>
	);
}
function RepoUpdateButtons({ item, env }: { item: CapItem; env: RowEnv }) {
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
			<button
				type="button"
				className="v2-cap-btn is-small"
				disabled={busy !== null}
				onClick={() => run("check", () => checkSkillRepo(repoId, item.name))}
			>
				{busy === "check" ? t("skillsConnections.v2.repoChecking") : t("skillsConnections.v2.repoCheck")}
			</button>
			<button
				type="button"
				className={`v2-cap-btn is-small${item.repoUpdateAvailable ? " is-primary" : ""}`}
				disabled={busy !== null}
				onClick={() => run("update", () => updateSkillRepo(repoId, item.name))}
			>
				{busy === "update" ? t("skillsConnections.v2.repoUpdating") : t("skillsConnections.v2.repoUpdate")}
			</button>
		</>
	);
}

export function CapabilityRow({ item, env }: { item: CapItem; env: RowEnv }) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const selected = env.selectedId === item.id;
	const manage = open
		? t("skillsConnections.v2.collapse")
		: item.warn
			? t("skillsConnections.v2.configure")
			: t("skillsConnections.v2.manage");
	return (
		<div className={`v2-cap-item${selected ? " is-selected" : ""}`} data-testid={`v2-cap-${item.id}`}>
			<div className="v2-cap-row">
				<div className="v2-cap-main">
					<div className="v2-cap-title">
						<button
							type="button"
							className="v2-cap-title-btn"
							aria-pressed={selected}
							onClick={() => env.onSelect?.(item)}
						>
							<span className="v2-cap-name">{item.name}</span>
							<span className="v2-cap-type">{item.type}</span>
							{item.warn && (
								<span className="v2-cap-warn">
									<span className="v2-cap-dot" aria-hidden="true" />
									{t(item.warn)}
								</span>
							)}
						</button>
						<RowOriginBadge item={item} />
					</div>
					{(item.brief || item.description) && (
						<button
							type="button"
							className="v2-cap-desc v2-cap-desc-btn"
							title={item.description}
							onClick={() => env.onSelect?.(item)}
						>
							{item.brief ?? item.description}
						</button>
					)}
				</div>
				<div className="v2-cap-actions">
					{item.assign ? (
						<BotStrip item={item} assign={item.assign} env={env} />
					) : (
						<>
							{item.noStrip && <span className="v2-cap-note">{t(NOTE_KEYS[item.noStrip])}</span>}
							{item.repoUrl && <RepoJumpButton item={item} />}
						</>
					)}
					{item.repoId && <RepoUpdateButtons item={item} env={env} />}
					{item.builtinPack && <BuiltinPackButtons pack={item.builtinPack} />}
					<SkillUpdateButton item={item} env={env} compact />
					<McpToggleButton item={item} env={env} />
					{!item.builtinPack && <DeleteButton item={item} env={env} compact />}
					<button type="button" className="v2-cap-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
						{manage}
					</button>
				</div>
			</div>
			{open && <InlineDrawer item={item} env={env} />}
		</div>
	);
}
