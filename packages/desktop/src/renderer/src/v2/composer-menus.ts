import type { PermissionMode } from "@drone/shared";
import type { ContextMenuGroups } from "../components/ui/ContextMenu";
import type { useT } from "../i18n";
import { useSessionsStore } from "../stores/sessions";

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
