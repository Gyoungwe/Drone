import type { BotSummary, PermissionMode } from "@drone/shared";
import type { ContextMenuGroups } from "../components/ui/ContextMenu";
import type { useT } from "../i18n";
import { useSessionsStore } from "../stores/sessions";
import { MAIN_BOT_ID } from "./bot-session";

type T = ReturnType<typeof useT>;

export interface ProjectChoice {
	cwd: string;
	label: string;
}

/**
 * 输入框「项目」菜单（菜单模板）：日常空间 + 已有项目（当前项打勾）+ 选择其他文件夹…。
 * 只用于新任务（草稿会话）：已开始的任务换项目要用侧栏的「移动到项目」。
 */
export function buildProjectChoiceMenu(
	cwd: string | null,
	choices: readonly ProjectChoice[],
	t: T,
): ContextMenuGroups {
	const sessions = useSessionsStore.getState();
	return [
		choices.map((choice) => ({
			id: `project:${choice.cwd}`,
			label: choice.label,
			checked: choice.cwd === cwd,
			onSelect: () => sessions.setDraftCwd(choice.cwd),
		})),
		[
			{
				id: "project:pick",
				label: t("workbench.v2Composer.pickFolder"),
				onSelect: () => void sessions.pickDirectory(),
			},
		],
	];
}

/** 输入框「权限」菜单（菜单模板 + 第二行说明）：默认（推荐）/ 完全放行，只作用于当前会话 */
export function buildPermissionMenu(
	mode: PermissionMode,
	onPick: (mode: PermissionMode) => void,
	t: T,
	allowed?: { count: number; onOpen: () => void },
): ContextMenuGroups {
	const remembered: ContextMenuGroups =
		allowed && allowed.count > 0
			? [
					[
						{
							id: "permission:allowed",
							label: t("workbench.v2Composer.allowedCount", { count: allowed.count }),
							onSelect: allowed.onOpen,
						},
					],
				]
			: [];
	return [
		[
			{
				id: "permission:default",
				label: t("composer.permissionAutoTitle"),
				hint: t("composer.permissionAutoDesc"),
				checked: mode === "default",
				onSelect: () => onPick("default"),
			},
			{
				id: "permission:fullAccess",
				label: t("composer.permissionFullAccessTitle"),
				hint: t("composer.permissionFullAccessDesc"),
				checked: mode === "fullAccess",
				danger: true,
				onSelect: () => onPick("fullAccess"),
			},
		],
		...remembered,
	];
}

/** 「本项目已总是允许」的展开层：每条一行，点一下撤销那一条（只收紧，不需要再确认） */
export function buildAllowedMenu(
	patterns: readonly string[],
	onRevoke: (pattern: string) => void,
	t: T,
): ContextMenuGroups {
	return [
		patterns.map((pattern) => ({
			id: `allowed:${pattern}`,
			label: t("workbench.v2Composer.allowedRevoke", { pattern }),
			onSelect: () => onRevoke(pattern),
		})),
	];
}

/** 输入框「对话助手」菜单（菜单模板）：默认主助手 + 其余已启用专职 bot + 管理助手入口 */
export function buildBotChoiceMenu(
	selectedBotId: string | null,
	bots: readonly BotSummary[],
	t: T,
	onPick: (botId: string | null) => void,
	onManage: () => void,
): ContextMenuGroups {
	const effective = selectedBotId ?? MAIN_BOT_ID;
	const enabled = bots.filter((bot) => bot.enabled && bot.state !== "invalid" && bot.state !== "conflict");
	const ordered = [...enabled].sort((a, b) => Number(b.main) - Number(a.main));
	const items =
		ordered.length > 0
			? ordered.map((bot) => ({
					id: `bot:${bot.id}`,
					label: bot.main ? t("workbench.v2Composer.leadBot") : bot.name,
					hint: bot.description || undefined,
					checked: bot.main ? effective === MAIN_BOT_ID : effective === bot.id,
					onSelect: () => onPick(bot.main ? null : bot.id),
				}))
			: [
					{
						id: `bot:${MAIN_BOT_ID}`,
						label: t("workbench.v2Composer.leadBot"),
						checked: true,
						onSelect: () => onPick(null),
					},
				];
	return [
		items,
		[
			{
				id: "bot:manage",
				label: t("workbench.v2Composer.manageBots"),
				onSelect: onManage,
			},
		],
	];
}
