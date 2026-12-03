import {
	type BotSummary,
	collectDeliveries,
	type DeliveredFile,
	type SessionMeta,
	type UIMessage,
} from "@drone/shared";
import type { SidebarProjectGroupData } from "../../components/workbench/SidebarSessions";

/** 项目空间的纯逻辑：左栏分组、会话筛选、交付汇总、日程计数。不读全局。 */

export type Live = "running" | "awaiting" | undefined;
export type SessionFilter = "all" | "live" | "idle";
export type ProjectTab = "overview" | "knowledge" | "config";

export interface ProjectRailGroups {
	active: SidebarProjectGroupData[];
	resident: SidebarProjectGroupData[];
	archived: SidebarProjectGroupData[];
}

/** 左栏：进行中的课题 / 常驻空间（日常）/ 已归档（本机偏好里收起的课题） */
export function railGroups(
	groups: readonly SidebarProjectGroupData[],
	archived: Readonly<Record<string, number>>,
): ProjectRailGroups {
	const projects = groups.filter((g) => !g.daily);
	return {
		active: projects.filter((g) => !(g.cwd in archived)),
		resident: groups.filter((g) => g.daily),
		archived: projects.filter((g) => g.cwd in archived),
	};
}

/**
 * 日常空间没有会话时侧栏数据里不出它，但项目空间的「常驻空间」要常在：补一行空的。
 */
export function withResidentDaily(
	groups: readonly SidebarProjectGroupData[],
	dailyDir: string | null,
	dailyLabel: string,
): SidebarProjectGroupData[] {
	if (!dailyDir || groups.some((g) => g.daily)) return [...groups];
	return [{ cwd: dailyDir, label: dailyLabel, daily: true, sessions: [], count: 0 }, ...groups];
}

/** 选中哪个：store 里选的那个仍在列表就用它，否则第一个进行中课题，再否则第一个 */
export function pickSelected(
	all: readonly SidebarProjectGroupData[],
	rail: ProjectRailGroups,
	selectedCwd: string | null,
): SidebarProjectGroupData | undefined {
	return all.find((g) => g.cwd === selectedCwd) ?? rail.active[0] ?? all[0];
}

/** 会话筛选：全部 / 进行或等你回复 / 其余；按最近活动倒序 */
export function filterSessions(
	sessions: readonly SessionMeta[],
	filter: SessionFilter,
	liveOf: (sessionId: string) => Live,
): SessionMeta[] {
	return sessions
		.filter((s) => filter === "all" || (filter === "live") === (liveOf(s.sessionId) !== undefined))
		.sort((a, b) => (b.modifiedAt ?? b.createdAt) - (a.modifiedAt ?? a.createdAt));
}

export function countLive(sessions: readonly SessionMeta[], liveOf: (sessionId: string) => Live): number {
	return sessions.filter((s) => liveOf(s.sessionId) !== undefined).length;
}

export interface ProjectDelivery extends DeliveredFile {
	sessionId: string;
}

/**
 * 项目级交付汇总：只看本机已加载进会话记录的会话（项目级历史汇总后端还没有），同一路径只留最近一条。
 */
export function projectDeliveries(
	loaded: Readonly<Record<string, { messages: readonly UIMessage[] } | undefined>>,
	sessionIds: readonly string[],
): ProjectDelivery[] {
	const seen = new Set<string>();
	const out: ProjectDelivery[] = [];
	for (const sessionId of sessionIds) {
		const entry = loaded[sessionId];
		if (!entry) continue;
		for (const file of collectDeliveries(entry.messages)) {
			if (seen.has(file.path)) continue;
			seen.add(file.path);
			out.push({ ...file, sessionId });
		}
	}
	return out;
}

/** 落在这个项目的日程条数（日程不写项目 = 日常空间） */
export function projectScheduleCount(bots: readonly BotSummary[], cwd: string, daily: boolean): number {
	return bots
		.filter((bot) => bot.source !== "project")
		.flatMap((bot) => bot.schedule)
		.filter((entry) => (entry.project ? entry.project === cwd : daily)).length;
}

/** 左栏底部的工作区目录：各课题目录的公共上级（只有一个时就是它的上级） */
export function workspaceRoot(cwds: readonly string[]): string | null {
	const parts = cwds.map((cwd) =>
		cwd
			.replace(/[\\/]+$/u, "")
			.split(/[\\/]/u)
			.slice(0, -1),
	);
	if (!parts.length) return null;
	const first = parts[0] ?? [];
	let length = first.length;
	for (const p of parts) {
		let i = 0;
		while (i < length && p[i] === first[i]) i += 1;
		length = i;
	}
	const root = first.slice(0, length).join("/");
	return root || "/";
}

export function extOf(path: string): string {
	const name = path.split(/[\\/]/u).pop() ?? path;
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot + 1).toUpperCase() : "FILE";
}

export const isMissingFile = (error: unknown) =>
	/ENOENT|no such file|not found/i.test(String((error as Error)?.message ?? error));
