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
import type { CapItem, ConfigTarget } from "./capability-items";
import {
	checkSkillRepo,
	openBot,
	removeCapability,
	reportFailure,
	toggleAll,
	toggleAssignment,
	toggleMcpServer,
	updateSkillRepo,
} from "./skill-actions";

export interface RowEnv {
	rows: readonly BotRow[];
	ctx: AssignContext;
	cwd: string | null;
	/** 增删改之后重读列表 */
	onChanged: () => void;
	onConfig: (target: ConfigTarget) => void;
	/** 当前右侧预览栏选中的条目 id */
	selectedId?: string | null;
	/** 点击条目展开/切换右侧预览栏 */
	onSelect?: (item: CapItem) => void;
}

function lightTitle(t: ReturnType<typeof useT>, row: BotRow, lit: boolean, blocked: boolean) {
	const name = row.bot.name;
	if (!canEdit(row.bot)) return t("skillsConnections.v2.botReadOnly", { name });
	if (blocked) return t("skillsConnections.v2.mcpLastServer", { name });
	return t(lit ? "skillsConnections.v2.botLit" : "skillsConnections.v2.botUnlit", { name });
}

function LightButton({
	row,
	assign,
	ctx,
	busy,
	onToggle,
}: {
	row: BotRow;
	assign: Assignment;
	ctx: AssignContext;
	busy: boolean;
	onToggle: (light: boolean) => void;
}) {
	const t = useT();
	const lit = isLit(assign, row.bot, ctx);
	const blocked = lit && blocksUnlight(assign, row.bot, ctx);
	const title = lightTitle(t, row, lit, blocked);
	return (
		<button
			type="button"
			className={`v2-cap-light${lit ? " is-lit" : ""}`}
			aria-pressed={lit}
			aria-label={title}
			title={title}
			disabled={busy || blocked || !canEdit(row.bot)}
			onClick={() => onToggle(!lit)}
		>
			<BotAvatar kind={resolveBotAvatar(row.bot.avatar, row.bot.name)} size={24} />
		</button>
	);
}

/** 点亮条：「全部」+ 每个已启用 bot 一只昆虫（亮 = 已分配，灰 = 未分配）+ 跳转上游仓库。 */
export function BotStrip({ item, assign, env }: { item: CapItem; assign: Assignment; env: RowEnv }) {
	const t = useT();
	const [busy, setBusy] = useState(false);
	const shown = stripBots(env.rows, assign);
	const every = allLit(env.rows, assign, env.ctx);
	const run = (work: () => Promise<void>) => {
		setBusy(true);
		void work()
			.catch(reportFailure)
			.finally(() => setBusy(false));
	};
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
			onClick={() => {
				if (repoUrl) void getPi().openResourceExternal(repoUrl);
			}}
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
				<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
				<path d="M15 3h6v6M10 14 21 3" />
			</svg>
		</button>
	);
}

function deleteButtonLabel(item: CapItem, t: ReturnType<typeof useT>) {
	if (item.remove?.kind === "package" || item.remove?.kind === "repo") {
		return t("skillsConnections.v2.uninstallBtn");
	}
	return t("skillsConnections.v2.deleteBtn");
}

/** 统一删除 / 卸载按钮：可删项走二次确认，内置项置灰并提示不可删除原因。 */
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
	const [busy, setBusy] = useState(false);
	const label = deleteButtonLabel(item, t);
	if (!item.remove) {
		const reason = t("skillsConnections.v2.builtinImmutable");
		return (
			<button
				type="button"
				className={`v2-cap-danger${compact ? " is-small" : ""}`}
				disabled
				title={reason}
				aria-label={`${label}（${reason}）`}
				data-testid={`v2-cap-delete-${item.id}`}
			>
				{label}
			</button>
		);
	}
	const onRemove = () => {
		setBusy(true);
		void removeCapability(item, env.cwd)
			.then((done) => done && env.onChanged())
			.catch(reportFailure)
			.finally(() => setBusy(false));
	};
	return (
		<button
			type="button"
			className={`v2-cap-danger${compact ? " is-small" : ""}`}
			disabled={busy}
			onClick={onRemove}
			data-testid={`v2-cap-delete-${item.id}`}
		>
			{label}
		</button>
	);
}

/** MCP 启停按钮（与删除分离，停用前确认，重新启用直接生效）。 */
export function McpToggleButton({ item, env }: { item: CapItem; env: RowEnv }) {
	const t = useT();
	const [busy, setBusy] = useState(false);
	if (!item.toggleMcp) return null;
	const onToggle = () => {
		setBusy(true);
		void toggleMcpServer(item, env.cwd)
			.then((done) => done && env.onChanged())
			.catch(reportFailure)
			.finally(() => setBusy(false));
	};
	return (
		<button type="button" className="v2-cap-btn is-small" disabled={busy} onClick={onToggle}>
			{t(item.toggleMcp.disabled ? "skillsConnections.v2.enable" : "skillsConnections.v2.disable")}
		</button>
	);
}

/** 行下展开的安静抽屉：只读地址 + 启停 / 卸载 + 前往 Bot 设置页 + 现有配置入口。 */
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

const NOTE_KEYS = {
	builtin: "skillsConnections.v2.pluginBuiltin",
	webdav: "skillsConnections.v2.webdavFollows",
	repo: "skillsConnections.v2.repoNote",
} as const;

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

/** 已安装列表的一行：名称 + 等宽类型 + 提示胶囊 + 说明；右侧点亮条与管理按钮。 */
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
				<button
					type="button"
					className="v2-cap-main v2-cap-main-btn"
					aria-pressed={selected}
					onClick={() => env.onSelect?.(item)}
				>
					<div className="v2-cap-title">
						<span className="v2-cap-name">{item.name}</span>
						<span className="v2-cap-type">{item.type}</span>
						{item.warn && (
							<span className="v2-cap-warn">
								<span className="v2-cap-dot" aria-hidden="true" />
								{t(item.warn)}
							</span>
						)}
					</div>
					{(item.brief || item.description) && (
						<div className="v2-cap-desc" title={item.description}>
							{item.brief ?? item.description}
						</div>
					)}
				</button>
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
					<McpToggleButton item={item} env={env} />
					<DeleteButton item={item} env={env} compact />
					<button type="button" className="v2-cap-btn" aria-expanded={open} onClick={() => setOpen(!open)}>
						{manage}
					</button>
				</div>
			</div>
			{open && <InlineDrawer item={item} env={env} />}
		</div>
	);
}
