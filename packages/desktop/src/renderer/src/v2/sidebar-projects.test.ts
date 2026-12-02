import type { SessionMeta } from "@drone/shared";
import { describe, expect, it } from "vitest";
import type { SidebarProjectGroupData } from "../components/workbench/SidebarSessions";
import { DEFAULT_SIDEBAR_PREFS, parseSidebarPrefs } from "./sidebar-prefs";
import { arrangeProjectGroups } from "./sidebar-projects";

const session = (cwd: string, at: number): SessionMeta => ({
	sessionId: `${cwd}-${at}`,
	sessionFile: `/s/${cwd}-${at}.jsonl`,
	cwd,
	active: false,
	messageCount: 1,
	createdAt: at,
});

const group = (cwd: string, label: string, times: number[], daily = false): SidebarProjectGroupData => ({
	cwd,
	label,
	daily,
	sessions: times.map((t) => session(cwd, t)),
	count: times.length,
});

const groups = [
	group("/daily", "日常", [5], true),
	group("/b", "beta", [10]),
	group("/a", "alpha", [1, 2, 3]),
	group("/c", "gamma", [20, 4]),
];
const labels = (list: SidebarProjectGroupData[]) => list.map((g) => g.label);

describe("arrangeProjectGroups", () => {
	it("keeps the daily space first and sorts projects by recent activity by default", () => {
		expect(labels(arrangeProjectGroups(groups, DEFAULT_SIDEBAR_PREFS, "en"))).toEqual([
			"日常",
			"gamma",
			"beta",
			"alpha",
		]);
	});

	it("sorts by name and by session count", () => {
		expect(labels(arrangeProjectGroups(groups, { ...DEFAULT_SIDEBAR_PREFS, sort: "name" }, "en"))).toEqual([
			"日常",
			"alpha",
			"beta",
			"gamma",
		]);
		expect(labels(arrangeProjectGroups(groups, { ...DEFAULT_SIDEBAR_PREFS, sort: "count" }, "en"))).toEqual([
			"日常",
			"alpha",
			"gamma",
			"beta",
		]);
	});

	it("applies display names and sorts by them", () => {
		const prefs = { ...DEFAULT_SIDEBAR_PREFS, sort: "name" as const, aliases: { "/c": "aaa 首个" } };
		expect(labels(arrangeProjectGroups(groups, prefs, "en"))).toEqual(["日常", "aaa 首个", "alpha", "beta"]);
	});

	it("hides removed projects until a session is active there after removal", () => {
		const hiddenAt15 = { ...DEFAULT_SIDEBAR_PREFS, hidden: { "/b": 15, "/c": 15 } };
		// /b 最后活动 10 < 15 → 隐藏；/c 有 20 > 15 的新活动 → 重新出现
		expect(labels(arrangeProjectGroups(groups, hiddenAt15, "en"))).toEqual(["日常", "gamma", "alpha"]);
	});
});

describe("parseSidebarPrefs", () => {
	it("returns defaults for missing or corrupt storage", () => {
		expect(parseSidebarPrefs(null)).toEqual(DEFAULT_SIDEBAR_PREFS);
		expect(parseSidebarPrefs("{not json")).toEqual(DEFAULT_SIDEBAR_PREFS);
		expect(parseSidebarPrefs("[1,2]")).toEqual(DEFAULT_SIDEBAR_PREFS);
	});

	it("keeps valid fields and drops invalid entries field by field", () => {
		const raw = JSON.stringify({
			sort: "bogus",
			aliases: { "/a": "Alpha", "/b": "  ", "/c": 3 },
			hidden: { "/x": 12, "/y": "soon" },
		});
		expect(parseSidebarPrefs(raw)).toEqual({
			sort: "recent",
			aliases: { "/a": "Alpha" },
			hidden: { "/x": 12 },
			nickname: "",
		});
	});
});
