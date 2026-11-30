// @vitest-environment jsdom
import { BOT_ISSUE_CODES } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { translate } from "../../i18n";
import type { BotRow } from "../../stores/bots";
import { mergeRosterRows } from "../../stores/bots";
import { botRing, botStatuses, countRunsNeedingUser, lastRunFailed, statusText } from "./bot-status";
import { bot, panelRun, runRecord } from "./fixtures/bot-fixtures";

const zh = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) =>
	translate("zh", key, params);
const row = (summary = bot("analysis"), mainConflict = false): BotRow => ({
	key: summary.id,
	bot: summary,
	mainConflict,
});
const texts = (r: BotRow, waiting = 0, last: ReturnType<typeof runRecord> | null = null) =>
	botStatuses(r, waiting, last).map((status) => statusText(zh, status));

describe("roster statuses all have words, not only colours", () => {
	it("working", () => {
		const statuses = botStatuses(row(bot("a", { working: true })), 0, null);
		expect(statuses.map((s) => statusText(zh, s))).toEqual(["正在工作"]);
		expect(botRing(statuses)).toBe("working");
	});
	it("waiting for the user", () => {
		const statuses = botStatuses(row(), 2, null);
		expect(statuses.map((s) => statusText(zh, s))).toEqual(["有 2 件事等你定"]);
		expect(botRing(statuses)).toBe("waiting");
	});
	it("last work did not get done (error or interrupted, not a user stop)", () => {
		expect(texts(row(), 0, runRecord("a", { status: "error" }))).toEqual(["上一次没做成"]);
		expect(texts(row(), 0, runRecord("a", { status: "interrupted" }))).toEqual(["上一次没做成"]);
		expect(texts(row(), 0, runRecord("a", { status: "aborted" }))).toEqual(["可以派活"]);
		expect(botRing(botStatuses(row(), 0, runRecord("a", { status: "error" })))).toBe("failed");
		expect(lastRunFailed(null)).toBe(false);
	});
	it("the main bot says it is the conversation itself, not that it can take work", () => {
		expect(texts(row(bot("main", { main: true })))).toEqual(["主 bot：就是你和 Drone 的对话"]);
	});
	it("draft", () => {
		expect(texts(row(bot("a", { state: "draft", issues: [{ code: "draft" }] })))).toEqual([
			"草稿：工作方案还没写好，暂不能派活",
		]);
	});
	it("not confirmed by the user yet", () => {
		expect(texts(row(bot("a", { source: "user", approval: "pending", state: "unapproved" })))).toEqual([
			"还没经你确认",
		]);
	});
	it("definition has errors, with the reasons", () => {
		const broken = bot("a", {
			state: "invalid",
			issues: [{ code: "field-type", params: { field: "tools" } }, { code: "schedule-invalid" }],
		});
		expect(texts(row(broken))).toEqual(["这份定义有错：「tools」这一项的写法不对；定期任务的写法不对"]);
		expect(texts(row(bot("b", { state: "conflict", issues: [{ code: "name-conflict" }] })))).toEqual([
			"和另一份定义冲突：名字和另一份定义重复",
		]);
	});
	it("every definition issue code has a sentence in both languages", () => {
		for (const code of BOT_ISSUE_CODES)
			for (const language of ["zh", "en"] as const) {
				const text = translate(language, `bots.issue.${code}`, { field: "x" });
				expect(text).not.toContain("bots.issue");
				expect(text.length).toBeGreaterThan(3);
			}
	});
});

describe("project definitions that claim the main bot", () => {
	it("stay a separate row next to the built-in main bot", () => {
		const builtinMain = bot("main", { main: true });
		const projectMain = bot("main", {
			source: "project",
			main: true,
			approval: "pending",
			state: "unapproved",
		});
		const rows = mergeRosterRows([builtinMain, bot("scout")], [projectMain, bot("scout")], "/work/p");
		expect(rows.map((r) => r.key)).toEqual(["main", "scout", "project:main"]);
		const projectRow = rows[2] as BotRow;
		expect(projectRow.cwd).toBe("/work/p");
		expect(projectRow.bot.main).toBe(false);
		expect(texts(projectRow)[0]).toBe("项目里的这份也自称主 bot，不会顶替自带的主 bot");
		expect(rows[0]?.bot.source).toBe("builtin");
	});
});

describe("nav count", () => {
	it("counts bot work waiting for a reply or an approval across sessions, once per run", () => {
		const runs = {
			s1: {
				a: panelRun("x", { status: "needs_reply" }),
				b: panelRun("y", { status: "running", childSessionId: "c1" }),
			},
			s2: {
				c: panelRun("z", { status: "waiting_approval", childSessionId: "c2" }),
				d: panelRun("z", { status: "done", childSessionId: "c3" }),
			},
		};
		expect(countRunsNeedingUser(runs, { c1: 1, c2: 3, c3: 1 })).toBe(3);
		expect(countRunsNeedingUser(runs, {})).toBe(2);
		expect(countRunsNeedingUser({}, {})).toBe(0);
	});
});
