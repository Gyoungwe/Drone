import { basenameOf, type ItemRecord, localResourceHref } from "@drone/shared";
import { getPi } from "../../api";
import type { useT } from "../../i18n";
import { useItemsStore } from "../../stores/items";
import { deriveProjects, useProjectsStore } from "../../stores/projects";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { useUiStore } from "../../stores/ui";
import { askConfirm } from "../confirm-store";
import { useMobileNavStore } from "../mobile/use-mobile-layout";

export type ItemJumpKind = "result" | "task" | "project" | null;

const ABSOLUTE_PATH_RE = /^(?:\/|[A-Za-z]:[\\/])/u;

export function isTerminalItem(item: ItemRecord): boolean {
	return item.status === "done" || item.status === "cancelled";
}

export function getItemJumpKind(item: ItemRecord): ItemJumpKind {
	const hasSession = item.linkedSessions.some((id) => id.trim().length > 0);
	const hasArtifact = item.linkedArtifacts.some((p) => p.trim().length > 0);
	if (hasSession || hasArtifact) {
		return isTerminalItem(item) || hasArtifact ? "result" : "task";
	}
	if (item.projectId.trim().length > 0) return "project";
	return null;
}

export function canJumpToItemResult(item: ItemRecord): boolean {
	return getItemJumpKind(item) !== null;
}

function resolveProjectCwd(projectId: string): string | null {
	const trimmed = projectId.trim();
	if (!trimmed) return null;
	const projects = deriveProjects(useProjectsStore.getState());
	const matched = projects.find(
		(entry) => entry.cwd === trimmed || entry.name === trimmed || entry.cwd.endsWith(`/${trimmed}`),
	);
	if (matched) return matched.cwd;
	return ABSOLUTE_PATH_RE.test(trimmed) ? trimmed : null;
}

function openLatestArtifact(item: ItemRecord, targetCwd?: string): void {
	const lastArtifact = item.linkedArtifacts.findLast((p) => p.trim().length > 0)?.trim();
	if (!lastArtifact) return;
	useUiStore.getState().openResourcePreview({
		href: localResourceHref(lastArtifact) ?? lastArtifact,
		label: basenameOf(lastArtifact),
		cwd: targetCwd,
	});
}

function switchToChat(mobile?: boolean): void {
	useUiStore.getState().setView("chat");
	if (mobile) useMobileNavStore.getState().setTab("chat");
}

/**
 * 一键跳转到研究事项对应的任务结果页面：
 * 1. 优先切入最新关联会话（活跃列表或磁盘历史），若有交付产物自动在右侧栏展开预览；
 * 2. 无会话但有交付产物时切至 chat 并直接打开右侧预览；
 * 3. 仅有项目标识时选中对应项目并进入项目空间。
 */
export async function jumpToItemResult(item: ItemRecord, options?: { mobile?: boolean }): Promise<boolean> {
	const mobile = options?.mobile;
	const projectCwd = resolveProjectCwd(item.projectId) ?? undefined;
	const latestSessionId = item.linkedSessions.findLast((id) => id.trim().length > 0)?.trim();

	if (latestSessionId) {
		const sessionsState = useSessionsStore.getState();
		const live = sessionsState.sessions.find((s) => s.sessionId === latestSessionId);
		if (live) {
			sessionsState.switchSession(latestSessionId);
			switchToChat(mobile);
			openLatestArtifact(item, live.cwd ?? projectCwd);
			return true;
		}
		const pi = getPi();
		if (typeof pi?.listAllSessions === "function") {
			const all = await pi.listAllSessions().catch(() => []);
			const meta = all.find((s) => s.sessionId === latestSessionId);
			if (meta?.sessionFile) {
				await sessionsState.openFromHistory(meta.sessionFile);
				switchToChat(mobile);
				openLatestArtifact(item, meta.cwd ?? projectCwd);
				return true;
			}
		}
	}

	const lastArtifact = item.linkedArtifacts.findLast((p) => p.trim().length > 0)?.trim();
	if (lastArtifact) {
		switchToChat(mobile);
		openLatestArtifact(item, projectCwd);
		return true;
	}

	if (projectCwd) {
		useProjectsStore.getState().select(projectCwd);
		useUiStore.getState().setView("projects");
		if (mobile) useMobileNavStore.getState().setTab("hub");
		return true;
	}

	pushToast("warning", "home.items.jumpUnavailable");
	return false;
}

/** 关闭进行中/待定事项（弹轻量确认）或直接移除已结项事项。 */
export async function confirmAndCloseItem(item: ItemRecord, t: ReturnType<typeof useT>): Promise<boolean> {
	const terminal = isTerminalItem(item);
	if (!terminal) {
		const ok = await askConfirm({
			title: t("home.items.closeConfirmTitle"),
			body: t("home.items.closeConfirmBody", { title: item.title }),
			confirmLabel: t("home.items.closeConfirmAction"),
			danger: true,
		});
		if (!ok) return false;
	}
	try {
		await useItemsStore.getState().closeItem(item.id);
		pushToast("info", terminal ? "home.items.removed" : "home.items.closed");
		return true;
	} catch (error) {
		pushToast("error", "home.items.closeFailed", error instanceof Error ? error.message : String(error));
		return false;
	}
}

export function formatItemDeadline(iso?: string): string | null {
	if (!iso) return null;
	const ms = Date.parse(iso);
	if (Number.isNaN(ms)) return iso;
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function getItemJumpLabel(item: ItemRecord, t: ReturnType<typeof useT>): string | null {
	const kind = getItemJumpKind(item);
	if (kind === "result") return t("home.items.jumpResult");
	if (kind === "task") return t("home.items.jumpTask");
	if (kind === "project") return t("home.items.jumpProject");
	return null;
}

export const answerHomeItem = (itemId: string, answer: string): Promise<boolean> =>
	useItemsStore
		.getState()
		.answer(itemId, answer)
		.then(() => {
			pushToast("info", "home.items.answered");
			return true;
		})
		.catch((err) => {
			pushToast("error", "home.items.answerFailed", err instanceof Error ? err.message : String(err));
			return false;
		});
