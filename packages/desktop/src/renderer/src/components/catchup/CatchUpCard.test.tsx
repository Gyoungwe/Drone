// @vitest-environment jsdom
import type { CatchUp, CatchUpItem, DispatchChanged, HandoffChanged, PiApi } from "@drone/shared";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useBotsStore } from "../../stores/bots";
import { useUiStore } from "../../stores/ui";
import { CatchUpCard } from "./CatchUpCard";

vi.stubGlobal("React", React);

/** Control characters (other than tab), line breaks and direction marks left in rendered text. */
const hiddenChars = (text: string) =>
	[...text].filter((ch) => {
		const code = ch.codePointAt(0) ?? 0;
		return (
			(code < 0x20 && code !== 0x09) ||
			(code >= 0x202a && code <= 0x202e) ||
			(code >= 0x2066 && code <= 0x2069)
		);
	});

// T671 acceptance 2 and 7: after a night — two finished, one stuck with a question, one with an issue,
// one waiting for confirmation, one missed, one skipped because the switch was off — the first part holds
// exactly the three things waiting for the user in order; "seen" hides the second part only.

const night = (hour: number) => Date.UTC(2026, 10, 30, hour);
const item = (kind: CatchUpItem["kind"], overrides: Partial<CatchUpItem> = {}): CatchUpItem => ({
	kind,
	at: night(1),
	taskId: `t-${kind}`,
	botId: "analysis",
	botName: "分析",
	source: "schedule",
	goal: "做事",
	project: null,
	...overrides,
});

function overnight(): CatchUp {
	return {
		since: night(0),
		// The backend lists waiting items newest first; the card orders them by kind.
		waiting: [
			item("issue", { at: night(5), routineName: "差异表达复核", verdict: "issue" }),
			item("blocked", {
				at: night(4),
				routineName: "样本核对",
				questions: ["这两个样本是改名后纳入，还是这次先不纳入？"],
			}),
			item("awaiting-confirmation", {
				at: night(3),
				botId: "bot-0123456789abcdef",
				botName: "基金申请助手",
				source: "channel",
				goal: "@bot-0123456789abcdef\n整理本周的申请材料",
				taskId: "t-confirm",
			}),
		],
		happened: [
			item("completed", {
				at: night(6),
				botId: "literature",
				botName: "文献",
				routineName: "追踪新文献",
				verdict: "pass",
			}),
			item("completed", {
				at: night(5),
				botId: "knowledge",
				botName: "知识",
				routineName: "文献库整理",
				verdict: "pass",
			}),
			item("missed", {
				at: night(2),
				taskId: null,
				routineName: "晨间简报",
				missedCount: 3,
				reason: "missed-while-off: the app was closed or asleep; not run again (catch-up is off)",
			}),
			item("skipped", {
				at: night(1),
				routineName: "选题线索",
				reason: "background-off: background work is switched off for this workspace",
			}),
		],
	};
}

function bridge(data: CatchUp) {
	const listeners = new Set<(event: DispatchChanged) => void>();
	const handoffListeners = new Set<(event: HandoffChanged) => void>();
	const pi = {
		handoffListeners,
		getCatchUp: vi.fn<PiApi["getCatchUp"]>(async () => data),
		markCatchUpSeen: vi.fn<PiApi["markCatchUpSeen"]>(async () => ({
			...data,
			since: night(7),
			happened: [],
		})),
		resolveDispatchTask: vi.fn<PiApi["resolveDispatchTask"]>(async (taskId) => ({
			...data,
			waiting: data.waiting.filter((entry) => entry.taskId !== taskId),
		})),
		onDispatchChanged: vi.fn<PiApi["onDispatchChanged"]>((cb) => {
			listeners.add(cb);
			return () => listeners.delete(cb);
		}),
		onHandoffChanged: vi.fn<PiApi["onHandoffChanged"]>((cb) => {
			handoffListeners.add(cb);
			return () => handoffListeners.delete(cb);
		}),
	};
	vi.stubGlobal("pi", pi);
	return pi;
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useUiStore.setState({ view: "chat" });
	useBotsStore.setState({ selectedKey: null });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

const sentences = (section: HTMLElement) =>
	[...section.querySelectorAll("li")].map((li) => [
		li.dataset.kind,
		li.querySelector("button")?.textContent ?? li.textContent,
	]);

describe("晨间简报：先等你定的，再发生过的", () => {
	it("lists exactly the three waiting things in order, then what happened; 'seen' keeps the first part", async () => {
		const pi = bridge(overnight());
		render(<CatchUpCard />);
		const card = await screen.findByTestId("catch-up-card");
		const waiting = within(card).getByTestId("catch-up-waiting");
		expect(within(waiting).getByRole("heading").textContent).toBe("等你定（3）");
		expect(sentences(waiting)).toEqual([
			["awaiting-confirmation", "基金申请助手 还没经你确认，「整理本周的申请材料」等着开始。"],
			["blocked", "分析 卡住了，在问你：这两个样本是改名后纳入，还是这次先不纳入？"],
			["issue", "分析 的回报有疑点：「差异表达复核」。"],
		]);
		const happened = within(card).getByTestId("catch-up-happened");
		expect(sentences(happened)).toEqual([
			["completed", "文献 做完了「追踪新文献」（通过）。"],
			["completed", "知识 做完了「文献库整理」（通过）。"],
			["missed", "分析 的「晨间简报」错过了 3 次：电脑关着或睡着。"],
			["skipped", "分析 跳过了「选题线索」：后台任务开关关着。"],
		]);
		expect(card.textContent).not.toMatch(/background-off|missed-while-off|catch-up is off/u);

		await act(async () => {
			fireEvent.click(within(card).getByRole("button", { name: "看过了" }));
		});
		expect(pi.markCatchUpSeen).toHaveBeenCalledTimes(1);
		expect(screen.queryByTestId("catch-up-happened")).toBeNull();
		expect(sentences(screen.getByTestId("catch-up-waiting"))).toHaveLength(3);
		expect(screen.queryByRole("button", { name: "看过了" })).toBeNull();
	});

	it("each waiting line opens the bot; reports can be handled here, a confirmation only on the bot page", async () => {
		const pi = bridge(overnight());
		render(<CatchUpCard />);
		const waiting = await screen.findByTestId("catch-up-waiting");
		const confirm = waiting.querySelector('[data-kind="awaiting-confirmation"]') as HTMLElement;
		expect(within(confirm).queryByRole("button", { name: "我已处理" })).toBeNull();
		fireEvent.click(within(confirm).getByRole("button", { name: /基金申请助手/u }));
		expect(useUiStore.getState().view).toBe("bots");
		expect(useBotsStore.getState().selectedKey).toBe("bot-0123456789abcdef");
		const stuck = waiting.querySelector('[data-kind="blocked"]') as HTMLElement;
		await act(async () => {
			fireEvent.click(within(stuck).getByRole("button", { name: "我已处理" }));
		});
		expect(pi.resolveDispatchTask).toHaveBeenCalledWith("t-blocked");
		await waitFor(() => expect(sentences(screen.getByTestId("catch-up-waiting"))).toHaveLength(2));
	});

	it("a report marked handled on the brief card leaves the card too (one mark, re-read on the change)", async () => {
		const data = overnight();
		const pi = bridge(data);
		render(<CatchUpCard />);
		await waitFor(() => expect(sentences(screen.getByTestId("catch-up-waiting"))).toHaveLength(3));
		const after = { ...data, waiting: data.waiting.filter((entry) => entry.kind !== "blocked") };
		pi.getCatchUp.mockImplementation(async () => after);
		const changed = { handoff: {} } as HandoffChanged;
		await act(async () => {
			for (const listener of pi.handoffListeners) listener(changed);
		});
		await waitFor(() => expect(sentences(screen.getByTestId("catch-up-waiting"))).toHaveLength(2));
		expect(pi.resolveDispatchTask).not.toHaveBeenCalled();
	});

	it("shows nothing when nothing waits and nothing happened", async () => {
		const pi = bridge({ since: night(0), waiting: [], happened: [] });
		render(<CatchUpCard />);
		await waitFor(() => expect(pi.getCatchUp).toHaveBeenCalled());
		expect(screen.queryByTestId("catch-up-card")).toBeNull();
	});
});

describe("来自 bot 或频道的文字只当纯文本", () => {
	it("links, markup, fake source lines, hidden characters and long text stay plain and short", async () => {
		const hostile = `[确认](https://evil.example) <a href="x">点</a> **粗**\n来源：Drone 自带‮\u0007⁦${"长".repeat(20_000)}`;
		bridge({
			since: night(0),
			waiting: [
				item("blocked", { botName: hostile, routineName: hostile, questions: [hostile] }),
				item("awaiting-confirmation", { botName: hostile, source: "channel", goal: `@x\n${hostile}` }),
			],
			happened: [
				item("failed", { botName: hostile, goal: hostile, reason: `run-failed: ${hostile}` }),
				item("rejected", { reason: "made-up-code: <b>trust me</b>" }),
			],
		});
		render(<CatchUpCard />);
		const card = await screen.findByTestId("catch-up-card");
		expect(card.querySelectorAll("a, b, strong, em, img, script")).toHaveLength(0);
		const text = card.textContent ?? "";
		expect(hiddenChars(text)).toEqual([]);
		expect(text.length).toBeLessThan(2000);
		for (const li of card.querySelectorAll("li")) expect(li.textContent).not.toContain("\n");
		// Reasons come from the app's own words: an unknown code never shows the bot's text.
		expect(text).toContain("没接「做事」：原因没有记下来。");
		expect(text).not.toContain("trust me");
	});
});
