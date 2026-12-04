import { getPi } from "../../api";
import type { MessageKey } from "../../i18n";
import { translate, useI18nStore } from "../../i18n";
import { restartForResearchSkillsWithGuard } from "../../lib/restart-research-skills";
import { type BotRow, useBotsStore } from "../../stores/bots";
import { useCatalogStore } from "../../stores/catalog";
import { pushToast } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { saveBotPatch } from "../bots/bot-actions";
import { askConfirm } from "../confirm-store";
import { askRestartConfirm } from "../product-confirms";
import { type AssignContext, type Assignment, assignmentPatch, bulkTargets } from "./assignment";
import { enqueueInstalledPlugin } from "./brief-store";
import type { CapItem, RemoveAction } from "./capability-items";
import type { RecItem } from "./recommended";

const tr = (key: MessageKey, params?: Record<string, string | number>) =>
	translate(useI18nStore.getState().language, key, params);

export const reportFailure = (error: unknown) =>
	pushToast("error", "skillsConnections.v2.failed", String((error as Error)?.message ?? error));

/** 读最新详情再写：自带 bot 由 saveBotPatch 先复制成用户版；保存后名册已重读。 */
async function writeAssignment(
	row: BotRow,
	assign: Assignment,
	light: boolean,
	ctx: AssignContext,
	cwd: string | null,
) {
	const detail = await getPi().getBot({ id: row.bot.id, ...(row.cwd ? { cwd: row.cwd } : {}) });
	if (!detail) throw new Error(tr("skillsConnections.v2.botMissing", { name: row.bot.name }));
	await saveBotPatch(detail, assignmentPatch(assign, detail, light, ctx), cwd);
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
	if (action.kind === "repo") {
		await pi.removeSkillRepository(action.id);
		await restartForResearchSkillsWithGuard(askRestartConfirm);
		return;
	}
	if (action.kind === "mcp") {
		await pi.setMcpServerEnabled(action.name, action.disabled, cwd ?? undefined);
		return;
	}
	const catalog = useCatalogStore.getState();
	await catalog.removeConfiguredPackage(action.source, action.scope);
	const error = useCatalogStore.getState().removeErrors[action.source];
	if (error) throw new Error(error);
}

/** 卸载 / 停用前用确认弹窗模板；重新启用 MCP 不用确认。返回是否真的做了。 */
export async function removeCapability(item: CapItem, cwd: string | null): Promise<boolean> {
	const action = item.remove;
	if (!action) return false;
	const reenable = action.kind === "mcp" && action.disabled;
	if (!reenable) {
		const mcp = action.kind === "mcp";
		const ok = await askConfirm({
			title: tr(mcp ? "skillsConnections.v2.disableTitle" : "skillsConnections.v2.uninstallTitle", {
				name: item.name,
			}),
			body: tr(mcp ? "skillsConnections.v2.disableBody" : "skillsConnections.v2.uninstallBody"),
			confirmLabel: tr(mcp ? "skillsConnections.v2.disable" : "skillsConnections.v2.uninstall"),
			danger: !mcp,
		});
		if (!ok) return false;
	}
	await runRemoval(action, cwd);
	const title = reenable
		? "skillsConnections.v2.enabledToast"
		: action.kind === "mcp"
			? "skillsConnections.v2.disabledToast"
			: "skillsConnections.v2.removedToast";
	pushToast("info", title, item.name);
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
