import type { BotSummary, SessionMeta, UIMessage } from "@drone/shared";
import { describe, expect, it } from "vitest";
import type { SidebarProjectGroupData } from "../../components/workbench/SidebarSessions";
import {
	filterSessions,
	projectDeliveries,
	projectScheduleCount,
	railGroups,
	withResidentDaily,
	workspaceRoot,
} from "./project-model";
import { parseProjectSpacePrefs } from "./use-project-meta";

const group = (cwd: string, daily = false): SidebarProjectGroupData => ({
	cwd,
	label: cwd,
	daily,
	sessions: [],
	count: 0,
});
const session = (id: string, at: number): SessionMeta => ({
	sessionId: id,
	cwd: "/w/a",
	active: false,
	messageCount: 1,
	createdAt: at,
});

describe("project-model", () => {
	it("左栏三组：进行中 / 常驻（日常）/ 已归档", () => {
		const rail = railGroups([group("/d", true), group("/w/a"), group("/w/b")], { "/w/b": 1 });
		expect(rail.active.map((g) => g.cwd)).toEqual(["/w/a"]);
		expect(rail.resident.map((g) => g.cwd)).toEqual(["/d"]);
		expect(rail.archived.map((g) => g.cwd)).toEqual(["/w/b"]);
	});

	it("日常空间没会话时补一行空的；已有就不重复", () => {
		expect(withResidentDaily([group("/w/a")], "/d", "日常")[0]).toMatchObject({ cwd: "/d", daily: true });
		expect(withResidentDaily([group("/d", true)], "/d", "日常")).toHaveLength(1);
		expect(withResidentDaily([group("/w/a")], null, "日常")).toHaveLength(1);
	});

	it("会话筛选：进行 / 其余按实时状态分，组内最近在前", () => {
		const list = [session("old", 1), session("new", 3), session("live", 2)];
		const liveOf = (id: string) => (id === "live" ? ("running" as const) : undefined);
		expect(filterSessions(list, "all", liveOf).map((s) => s.sessionId)).toEqual(["new", "live", "old"]);
		expect(filterSessions(list, "live", liveOf).map((s) => s.sessionId)).toEqual(["live"]);
		expect(filterSessions(list, "idle", liveOf).map((s) => s.sessionId)).toEqual(["new", "old"]);
	});

	it("交付汇总只看已加载的会话，同一路径只留一条", () => {
		const deliver = (path: string) =>
			({
				kind: "assistant",
				id: path,
				text: "",
				thinking: "",
				timestamp: 0,
				tools: [
					{
						key: "k",
						id: "i",
						name: "deliver_files",
						args: JSON.stringify({ files: [{ path, title: path }] }),
						output: "",
						state: "done",
					},
				],
			}) as UIMessage;
		const loaded = { s1: { messages: [deliver("fig.png")] }, s2: { messages: [deliver("fig.png")] } };
		const out = projectDeliveries(loaded, ["s1", "s2", "unloaded"]);
		expect(out.map((d) => [d.path, d.sessionId])).toEqual([["fig.png", "s1"]]);
	});

	it("日程计数：写了项目的按目录，没写的算日常空间；项目里带的 bot 不算", () => {
		const entry = (project?: string) => ({
			name: "早报",
			task: "汇总",
			frequency: "daily" as const,
			time: "09:00",
			enabled: true,
			...(project ? { project } : {}),
		});
		const bot = (source: BotSummary["source"], projects: (string | undefined)[]) =>
			({ source, schedule: projects.map(entry) }) as BotSummary;
		const bots = [bot("builtin", ["/w/a", undefined]), bot("project", ["/w/a"])];
		expect(projectScheduleCount(bots, "/w/a", false)).toBe(1);
		expect(projectScheduleCount(bots, "/d", true)).toBe(1);
	});
});

describe("project-model · 目录与本机偏好", () => {
	it("工作区目录 = 各课题目录的公共上级", () => {
		expect(workspaceRoot(["/Users/me/lab/a", "/Users/me/lab/b"])).toBe("/Users/me/lab");
		expect(workspaceRoot([])).toBeNull();
	});

	it("元数据按 T743 的字段名与限制收口：stage 单行 ≤32、botIds 去重且合规、defaultHost 合规", () => {
		const prefs = parseProjectSpacePrefs(
			JSON.stringify({
				meta: {
					"/w/a": {
						stage: `数据\n分析${"长".repeat(40)}`,
						description: "d".repeat(600),
						defaultHost: "lab-gpu-01",
						botIds: ["bee", "bee", "Bad ID"],
					},
					"/w/b": { defaultHost: "bad host!" },
				},
			}),
		);
		const meta = prefs.meta["/w/a"];
		expect(meta?.stage).toHaveLength(32);
		expect(meta?.stage?.startsWith("数据 分析")).toBe(true);
		expect(meta?.description).toHaveLength(500);
		expect(meta).toMatchObject({ defaultHost: "lab-gpu-01", botIds: ["bee"] });
		expect(prefs.meta["/w/b"]).toEqual({});
	});

	it("本机偏好坏数据逐字段丢掉", () => {
		expect(parseProjectSpacePrefs("not json")).toEqual({ meta: {}, archived: {} });
		const prefs = parseProjectSpacePrefs(
			JSON.stringify({
				meta: { "/w/a": { stage: " 分析 ", botIds: ["bee", 3], defaultHost: 1 } },
				archived: { "/w/b": "x" },
			}),
		);
		expect(prefs).toEqual({ meta: { "/w/a": { stage: "分析", botIds: ["bee"] } }, archived: {} });
	});
});
