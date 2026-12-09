import { getPi } from "../../api";
import type { MessageKey } from "../../i18n";
import { translate, useI18nStore } from "../../i18n";
import { restartForResearchSkillsWithGuard } from "../../lib/install-update-app";
import { type BotRow, useBotsStore } from "../../stores/bots";
import { useCatalogStore } from "../../stores/catalog";
import { pushToast } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { saveBotPatch } from "../bots/bot-actions";
import { askConfirm } from "../confirm-store";
import { askRestartConfirm } from "../product-confirms";
import {
	type AssignContext,
	type Assignment,
	assignmentPatch,
	bulkTargets,
	capabilityDeltaPatch,
	repoBulkAllBotsTargets,
	repoBulkTargets,
} from "./assignment";
import { enqueueInstalledPlugin } from "./brief-store";
import type { CapItem, RemoveAction } from "./capability-items";
import type { RecItem } from "./recommended";

const tr = (key: MessageKey, params?: Record<string, string | number>) =>
	translate(useI18nStore.getState().language, key, params);

export const reportFailure = (error: unknown) =>
	pushToast("error", "skillsConnections.v2.failed", String((error as Error)?.message ?? error));

/**
 * 写能力分配：skill / extension / mcp 走免复制增量接口 `updateBotCapabilities`（内置 Bot 写轻量覆盖，
 * 用户级 Bot 直接更新）；tools（连接器）仍走定义保存链路。保存后统一刷新名册。
 */
async function writeAssignment(
	row: BotRow,
	assign: Assignment,
	light: boolean,
	ctx: AssignContext,
	cwd: string | null,
) {
	const pi = getPi();
	if (assign.kind !== "tools" && typeof pi.updateBotCapabilities === "function") {
		await pi.updateBotCapabilities(capabilityDeltaPatch(row.bot.id, assign, light, row.cwd ?? cwd));
		await useBotsStore.getState().load(cwd);
		return;
	}
	const detail = await pi.getBot({ id: row.bot.id, ...(row.cwd ? { cwd: row.cwd } : {}) });
	if (!detail) throw new Error(tr("skillsConnections.v2.botMissing", { name: row.bot.name }));
	await saveBotPatch(detail, assignmentPatch(assign, detail, light, ctx), cwd);
}

/** 整仓一键开关（单个 Bot）：一次批量 IPC 开启或关闭该仓库下的全部技能。 */
export async function toggleRepoForBot(
	repoTitle: string,
	repoSkillNames: readonly string[],
	row: BotRow,
	ctx: AssignContext,
	cwd: string | null,
): Promise<void> {
	if (repoSkillNames.length === 0) return;
	const plan = repoBulkTargets(repoSkillNames, row.bot, ctx);
	if (plan.skillNames.length === 0) return;
	await getPi().updateBotCapabilities({
		botId: row.bot.id,
		...(row.cwd || cwd ? { cwd: row.cwd ?? cwd ?? undefined } : {}),
		...(plan.light ? { addSkills: plan.skillNames } : { removeSkills: plan.skillNames }),
	});
	await useBotsStore.getState().load(cwd);
	const key = plan.light
		? "skillsConnections.v2.repoAssignOnDetail"
		: "skillsConnections.v2.repoAssignOffDetail";
	pushToast(
		"info",
		"skillsConnections.v2.assigned",
		tr(key, { bot: row.bot.name, repo: repoTitle, count: plan.skillNames.length }),
	);
}

/** 整仓一键开关（全部可用 Bot）：每个需要变更的 Bot 仅发一次批量 IPC。 */
export async function toggleRepoForAllBots(
	repoTitle: string,
	repoSkillNames: readonly string[],
	rows: readonly BotRow[],
	ctx: AssignContext,
	cwd: string | null,
): Promise<void> {
	if (repoSkillNames.length === 0) return;
	const plan = repoBulkAllBotsTargets(repoSkillNames, rows, ctx);
	if (plan.targets.length === 0) return;
	const pi = getPi();
	let succeeded = 0;
	try {
		for (const target of plan.targets) {
			await pi.updateBotCapabilities({
				botId: target.row.bot.id,
				...(target.row.cwd || cwd ? { cwd: target.row.cwd ?? cwd ?? undefined } : {}),
				...(plan.light ? { addSkills: target.skillNames } : { removeSkills: target.skillNames }),
			});
			succeeded += 1;
		}
	} finally {
		if (succeeded > 0) await useBotsStore.getState().load(cwd);
	}
	const key = plan.light
		? "skillsConnections.v2.repoAssignAllOnDetail"
		: "skillsConnections.v2.repoAssignAllOffDetail";
	pushToast(
		"info",
		"skillsConnections.v2.assigned",
		tr(key, { repo: repoTitle, bots: plan.targets.length, count: repoSkillNames.length }),
	);
}

/** 恢复内置 Bot 的默认能力分配（清空轻量用户覆盖，恢复主 Bot 全亮与专业 Bot 自动领域分配）。 */
export async function resetBotCapabilityOverrides(
	botIds: readonly string[],
	cwd: string | null,
): Promise<void> {
	if (botIds.length === 0) return;
	const pi = getPi();
	let succeeded = 0;
	try {
		for (const botId of botIds) {
			await pi.resetBotCapabilities({ botId, ...(cwd ? { cwd } : {}) });
			succeeded += 1;
		}
	} finally {
		if (succeeded > 0) await useBotsStore.getState().load(cwd);
	}
	pushToast(
		"info",
		"skillsConnections.v2.resetDefaultsToast",
		tr("skillsConnections.v2.resetDefaultsDetail", { count: botIds.length }),
	);
}

export async function toggleAssignment(
	item: CapItem,
	row: BotRow,
	light: boolean,
	ctx: AssignContext,
	cwd: string | null,
): Promise<void> {
	if (!item.assign) return;
	await writeAssignment(row, item.assign, light, ctx, cwd);
	const key = light ? "skillsConnections.v2.litDetail" : "skillsConnections.v2.unlitDetail";
	pushToast("info", "skillsConnections.v2.assigned", tr(key, { bot: row.bot.name, item: item.name }));
}

/** 「全部」：逐个保存（每次保存都会重读名册），全部完成后一条提示。 */
export async function toggleAll(
	item: CapItem,
	rows: readonly BotRow[],
	ctx: AssignContext,
	cwd: string | null,
): Promise<void> {
	if (!item.assign) return;
	const plan = bulkTargets(rows, item.assign, ctx);
	for (const row of plan.rows) await writeAssignment(row, item.assign, plan.light, ctx, cwd);
	const detail = plan.light
		? tr("skillsConnections.v2.allOnDetail", { count: plan.rows.length, item: item.name })
		: tr("skillsConnections.v2.allOffDetail", { item: item.name });
	pushToast("info", "skillsConnections.v2.assigned", detail);
}

/** 跳到 Bot 页并选中这个 bot。 */
export function openBot(key: string) {
	useBotsStore.getState().select(key);
	useUiStore.getState().setView("bots");
}

async function runRemoval(action: RemoveAction, cwd: string | null) {
	const pi = getPi();
	if (action.kind === "skill") {
		await pi.removeUserSkill(action.path, cwd ?? undefined);
		return;
	}
	if (action.kind === "repo") {
		await pi.removeSkillRepository(action.id);
		await restartForResearchSkillsWithGuard(askRestartConfirm);
		return;
	}
	if (action.kind === "mcp") {
		await pi.removeMcpServer(action.name, cwd ?? undefined);
		return;
	}
	const catalog = useCatalogStore.getState();
	await catalog.removeConfiguredPackage(action.source, action.scope);
	const error = useCatalogStore.getState().removeErrors[action.source];
	if (error) throw new Error(error);
}

/** 启停 MCP 服务：停用前确认，重新启用直接生效。 */
export async function toggleMcpServer(item: CapItem, cwd: string | null): Promise<boolean> {
	const toggle = item.toggleMcp;
	if (!toggle) return false;
	if (!toggle.disabled) {
		const ok = await askConfirm({
			title: tr("skillsConnections.v2.disableTitle", { name: item.name }),
			body: tr("skillsConnections.v2.disableBody"),
			confirmLabel: tr("skillsConnections.v2.disable"),
			danger: false,
		});
		if (!ok) return false;
	}
	await getPi().setMcpServerEnabled(toggle.name, toggle.disabled, cwd ?? undefined);
	pushToast(
		"info",
		toggle.disabled ? "skillsConnections.v2.enabledToast" : "skillsConnections.v2.disabledToast",
		item.name,
	);
	return true;
}

/** 统一删除 / 卸载：用户技能、MCP 服务、技能源与第三方插件均走确认弹窗。返回是否真的执行。 */
export async function removeCapability(item: CapItem, cwd: string | null): Promise<boolean> {
	const action = item.remove;
	if (!action) return false;
	const isDelete = action.kind === "skill" || action.kind === "mcp";
	const bodyKey =
		action.kind === "skill"
			? "skillsConnections.v2.deleteSkillBody"
			: action.kind === "mcp"
				? "skillsConnections.v2.deleteMcpBody"
				: "skillsConnections.v2.uninstallBody";
	const ok = await askConfirm({
		title: tr(isDelete ? "skillsConnections.v2.deleteTitle" : "skillsConnections.v2.uninstallTitle", {
			name: item.name,
		}),
		body: tr(bodyKey),
		confirmLabel: tr(isDelete ? "skillsConnections.v2.deleteBtn" : "skillsConnections.v2.uninstall"),
		danger: true,
	});
	if (!ok) return false;
	await runRemoval(action, cwd);
	pushToast(
		"info",
		isDelete ? "skillsConnections.v2.deletedToast" : "skillsConnections.v2.removedToast",
		item.name,
	);
	return true;
}

/**
 * 第三方扩展包装前确认一次（K5，与「添加插件」同口径）：读出将装的版本，显示包名 · 版本 · 来源与
 * 同进程运行说明；查不到版本不让装。返回确认的版本（之后精确装这一版），取消返回 null。
 */
async function confirmPackageInstall(name: string): Promise<string | null> {
	const version = (await getPi().latestPackageVersions([name]))[name];
	if (!version) throw new Error(`npm: ${name} not found`);
	const confirmed = await askConfirm({
		title: tr("skillsConnections.v2.plugin.installTitle", { name, version }),
		body: `${tr("skillsConnections.v2.plugin.resolved")}: npm:${name}@${version}\n\n${tr("skillsConnections.v2.plugin.inProcess")}`,
		confirmLabel: tr("skillsConnections.v2.plugin.install"),
	});
	return confirmed ? version : null;
}

/** 精选推荐的「添加」：MCP 预设写入用户级 mcp.json；扩展包先确认一次，再走目录安装（与插件页同一条安装链）。 */
export async function installRecommended(item: RecItem): Promise<void> {
	if (item.install.kind === "preset") {
		await getPi().addMcpPreset(item.install.id);
	} else {
		const { name } = item.install;
		const version = await confirmPackageInstall(name);
		if (!version) return;
		await useCatalogStore.getState().installCatalogPackage(name, version);
		const error = useCatalogStore.getState().installErrors[name];
		if (error) throw new Error(error);
		void enqueueInstalledPlugin(name).catch(reportFailure);
	}
	pushToast("info", "skillsConnections.v2.addedToast", item.name);
}

/** 手动检查单个自定义技能源的变更并给出提示。 */
export async function checkSkillRepo(id: string, name: string): Promise<void> {
	const result = await getPi().checkSkillRepository(id);
	const detail =
		result.changedFiles.length > 0
			? tr("skillsConnections.v2.repoCheckChanges", { count: result.changedFiles.length })
			: tr("skillsConnections.v2.repoCheckUpToDate");
	pushToast("info", "skillsConnections.v2.repoCheck", `${name} · ${detail}`);
}

/** 手动更新单个自定义技能源并给出提示。 */
export async function updateSkillRepo(id: string, name: string): Promise<void> {
	await getPi().updateSkillRepository(id);
	pushToast("info", "skillsConnections.v2.repoUpdatedToast", name);
}

/** 一键更新单个已安装仓库技能（自定义技能源 / 官方研究技能包 / GitHub 技能目录）。 */
export async function updateSkillItem(item: CapItem): Promise<boolean> {
	const target = item.skillUpdate;
	if (!target) return false;
	const pi = getPi();
	if (target.kind === "repo") {
		await pi.updateSkillRepository(target.repoId);
	} else if (target.kind === "official") {
		await (target.sourceId ? pi.updateResearchSkills(target.sourceId) : pi.updateResearchSkills());
	} else {
		await pi.updateInstalledSkill({
			name: item.name,
			skillPath: target.skillPath,
			repoUrl: target.repoUrl,
		});
	}
	pushToast(
		"info",
		"skillsConnections.v2.skillUpdatedToast",
		tr("skillsConnections.v2.skillUpdatedDetail", { repo: target.repoLabel, name: item.name }),
	);
	return true;
}
