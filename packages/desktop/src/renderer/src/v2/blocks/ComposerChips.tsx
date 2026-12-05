import { type MouseEvent, useEffect, useMemo } from "react";
import { getPi } from "../../api";
import { BotAvatar, resolveBotAvatar } from "../../components/bots/BotAvatar";
import { ChevronDownIcon, CoffeeIcon, ProjectsIcon, ShieldIcon, WarningIcon } from "../../components/icons";
import { type ContextMenuGroups, useContextMenuStore } from "../../components/ui/ContextMenu";
import { useT } from "../../i18n";
import { getDailyDirCached, isDailyCwd } from "../../lib/daily";
import { useBotsStore } from "../../stores/bots";
import { deriveProjects, useProjectsStore } from "../../stores/projects";
import { isDraftSessionId, useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { resolveSessionBot, useDraftBotStore } from "../bot-session";
import {
	buildAllowedMenu,
	buildBotChoiceMenu,
	buildPermissionMenu,
	buildProjectChoiceMenu,
	type ProjectChoice,
} from "../composer-menus";

/** 菜单在芯片正下方展开；若下方空间不足（如手机端或贴近底栏），传 anchorTop 向上翻转 */
const openBelow = (
	e: MouseEvent<HTMLButtonElement>,
	groups: Parameters<ReturnType<typeof useContextMenuStore.getState>["open"]>[2],
) => {
	const r = e.currentTarget.getBoundingClientRect();
	useContextMenuStore.getState().open(r.left, r.bottom + 6, groups, r.top);
};

/** 项目芯片：新任务可选日常空间 / 已有项目 / 其他文件夹；已开始的任务只显示所在项目（锁定） */
function ProjectChip() {
	const t = useT();
	const cwd = useSessionsStore((s) => s.cwd);
	const locked = useSessionsStore((s) => Boolean(s.activeSessionId) && !isDraftSessionId(s.activeSessionId));
	const allSessions = useProjectsStore((s) => s.allSessions);
	const addedProjects = useProjectsStore((s) => s.addedProjects);
	const choices = useMemo<ProjectChoice[]>(() => {
		const daily = getDailyDirCached();
		const projects = deriveProjects({ allSessions, addedProjects }).map((p) => ({
			cwd: p.cwd,
			label: p.name,
		}));
		return daily ? [{ cwd: daily, label: t("projects.daily") }, ...projects] : projects;
	}, [allSessions, addedProjects, t]);
	const daily = isDailyCwd(cwd);
	const name = daily
		? t("projects.daily")
		: (cwd?.split(/[\\/]/).findLast(Boolean) ?? t("projects.selectProject"));
	const Icon = daily ? CoffeeIcon : ProjectsIcon;
	return (
		<button
			type="button"
			className="v2-chip-btn"
			disabled={locked}
			title={locked ? t("workbench.v2Composer.projectLocked") : (cwd ?? undefined)}
			onClick={(e) => openBelow(e, buildProjectChoiceMenu(cwd, choices, t))}
			data-testid="v2-composer-project"
		>
			<Icon size={13} />
			<span className="v2-chip-text">{name}</span>
			{!locked && <ChevronDownIcon size={11} />}
		</button>
	);
}

const openBotsPage = () => useUiStore.getState().setView("bots");

/** 对话助手芯片：新任务可选主助手或任一已启用专职 bot；已开始会话显示当前会话的 bot */
function BotPickerChip() {
	const t = useT();
	const cwd = useSessionsStore((s) => s.cwd);
	const locked = useSessionsStore((s) => Boolean(s.activeSessionId) && !isDraftSessionId(s.activeSessionId));
	const sessionBotId = useSessionsStore(
		(s) => s.sessions.find((x) => x.sessionId === s.activeSessionId)?.botId,
	);
	const draftBotId = useDraftBotStore((s) => s.draftBotId);
	const setDraftBotId = useDraftBotStore((s) => s.setDraftBotId);
	const loaded = useBotsStore((s) => s.loaded);
	const rows = useBotsStore((s) => s.rows);
	const lead = rows.find((row) => row.bot.main)?.bot;
	useEffect(() => {
		if (!loaded) void useBotsStore.getState().load(cwd);
	}, [loaded, cwd]);
	const activeBot = resolveSessionBot(locked ? sessionBotId : draftBotId, rows);
	const kind = activeBot
		? resolveBotAvatar(activeBot.avatar, activeBot.name)
		: resolveBotAvatar(lead?.avatar, lead?.name ?? "main");
	const name = activeBot
		? activeBot.name
		: `${t(`workbench.v2Composer.insect.${kind}`)} · ${t("workbench.v2Composer.leadBot")}`;
	return (
		<button
			type="button"
			className={`v2-chip-btn is-bot${activeBot ? " is-specialized" : ""}`}
			title={locked ? name : t("workbench.v2Composer.botPickerHint")}
			onClick={(e) => {
				if (locked) {
					openBotsPage();
					return;
				}
				const bots = rows.map((row) => row.bot);
				openBelow(e, buildBotChoiceMenu(draftBotId, bots, t, setDraftBotId, openBotsPage));
			}}
			data-testid="v2-composer-bot"
			data-bot-id={activeBot?.id ?? "main"}
		>
			<BotAvatar kind={kind} size={24} />
			<span className="v2-chip-text">{name}</span>
			{!locked && <ChevronDownIcon size={11} />}
		</button>
	);
}

const failed = (error: unknown) => pushToast("error", "contextMenu.failed", String(error));

/** 「本项目总是允许」：先只读取条目，菜单里显示条数；展开后逐条撤销（在同一位置打开第二层） */
async function openPermissionMenu(
	x: number,
	y: number,
	anchorTop: number,
	cwd: string | null,
	build: (allowed?: { count: number; onOpen: () => void }) => ContextMenuGroups,
	t: ReturnType<typeof useT>,
) {
	const menu = useContextMenuStore.getState();
	const patterns = cwd
		? await getPi()
				.listProjectAllowed(cwd)
				.catch(() => [])
		: [];
	const revoke = (pattern: string) => {
		if (!cwd) return;
		void getPi()
			.revokeProjectAllowed(cwd, pattern)
			.then(() => pushToast("info", "workbench.v2Composer.allowedRevoked", pattern))
			.catch(failed);
	};
	const onOpen = () => menu.open(x, y, buildAllowedMenu(patterns, revoke, t), anchorTop);
	menu.open(x, y, build({ count: patterns.length, onOpen }), anchorTop);
}

/** 权限芯片：默认（推荐）/ 完全放行（警示色），只作用于当前会话；内置检查关闭时禁用 */
function PermissionChip() {
	const t = useT();
	const cwd = useSessionsStore(
		(s) => s.sessions.find((x) => x.sessionId === s.activeSessionId)?.cwd ?? s.cwd,
	);
	const sessionId = useSessionsStore((s) => s.activeSessionId);
	const mode = useSessionsStore((s) => s.permissionModes[s.activeSessionId ?? ""] ?? "default");
	const gateOff = useSettingsStore((s) => s.permissionGateOff) === true;
	const full = mode === "fullAccess";
	const pick = (next: typeof mode) => {
		if (sessionId) void useSessionsStore.getState().setSessionPermissionMode(sessionId, next);
	};
	return (
		<button
			type="button"
			className={`v2-chip-btn${full ? " is-warn" : ""}`}
			disabled={gateOff}
			title={gateOff ? t("composer.permissionGateOff") : t("composer.permissionMode")}
			onClick={(e) => {
				const r = e.currentTarget.getBoundingClientRect();
				void openPermissionMenu(
					r.left,
					r.bottom + 6,
					r.top,
					cwd,
					(allowed) => buildPermissionMenu(mode, pick, t, allowed),
					t,
				);
			}}
			data-testid="v2-composer-permission"
		>
			{full ? <WarningIcon size={12} /> : <ShieldIcon size={12} />}
			<span className="v2-chip-text">
				{full ? t("composer.permissionFullAccessTitle") : t("composer.permissionAutoTitle")}
			</span>
		</button>
	);
}

/** 输入框底栏左侧芯片组：项目 · 主助手 · 权限 */
export function ComposerChips() {
	return (
		<div className="v2-composer-chips">
			<ProjectChip />
			<BotPickerChip />
			<PermissionChip />
		</div>
	);
}
