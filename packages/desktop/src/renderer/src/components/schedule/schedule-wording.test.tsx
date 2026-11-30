// @vitest-environment jsdom
import type { CatchUp, PiApi } from "@drone/shared";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { enBots } from "../../i18n/sections/bots.en";
import { zhBots } from "../../i18n/sections/bots.zh";
import { enCatchUp } from "../../i18n/sections/catch-up.en";
import { zhCatchUp } from "../../i18n/sections/catch-up.zh";
import { enHandoffs } from "../../i18n/sections/handoffs.en";
import { zhHandoffs } from "../../i18n/sections/handoffs.zh";
import { enSchedule } from "../../i18n/sections/schedule.en";
import { zhSchedule } from "../../i18n/sections/schedule.zh";
import { setDailyDirForTest } from "../../lib/daily";
import { BotMessageBox } from "../bots/BotMessageBox";
import { bot } from "../bots/fixtures/bot-fixtures";
import { SigningNotice } from "../bots/SigningNotice";
import { CatchUpCard } from "../catchup/CatchUpCard";
import { ScheduleView } from "./ScheduleView";

vi.stubGlobal("React", React);

// T671 acceptance 9: every new text key exists in both languages, and neither the texts nor the rendered
// pages use the internal names (handoff, dispatch, trigger, cron, HMAC, signature …).
const INTERNAL = /handoff|dispatch|trigger|cron|hmac|signature|routine|catch-?up|verdict|channel|token/iu;

function keyPaths(value: unknown, prefix = ""): string[] {
	if (typeof value !== "object" || value === null) return [prefix];
	return Object.entries(value).flatMap(([key, child]) => keyPaths(child, prefix ? `${prefix}.${key}` : key));
}
const leaves = (value: unknown): string[] =>
	typeof value === "string"
		? [value]
		: typeof value === "object" && value
			? Object.values(value).flatMap(leaves)
			: [];

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

describe("new texts: both languages, no internal names", () => {
	it.each([
		["schedule", zhSchedule, enSchedule],
		["catchUp", zhCatchUp, enCatchUp],
		["bots.message", zhBots.message, enBots.message],
		["bots.signing", zhBots.signing, enBots.signing],
		["handoffs.signature", zhHandoffs.signature, enHandoffs.signature],
	])("%s", (_name, zh, en) => {
		expect(keyPaths(en).sort()).toEqual(keyPaths(zh).sort());
		for (const text of [...leaves(zh), ...leaves(en)]) expect(text).not.toMatch(INTERNAL);
	});

	it("the new recurring-task fields and the reserved-ID error", () => {
		for (const dict of [zhBots, enBots]) {
			const texts = [
				dict.schedule.project,
				dict.schedule.projectNone,
				dict.schedule.projectMissing,
				dict.schedule.catchUp,
				dict.schedule.catchUpHint,
				dict.errors["bot-id-reserved"],
			];
			for (const text of texts) expect(text).not.toMatch(INTERNAL);
		}
	});
});

const catchUp: CatchUp = {
	since: Date.UTC(2026, 10, 30),
	waiting: [
		{
			kind: "awaiting-confirmation",
			at: 3,
			taskId: "t1",
			botId: "mine",
			botName: "读书会助手",
			source: "channel",
			goal: "@mine\n整理",
			project: null,
		},
		{
			kind: "blocked",
			at: 2,
			taskId: "t2",
			botId: "analysis",
			botName: "分析",
			source: "schedule",
			goal: "核对",
			routineName: "样本核对",
			questions: ["纳入吗？"],
			project: null,
		},
	],
	happened: [
		{
			kind: "missed",
			at: 1,
			taskId: null,
			botId: "literature",
			botName: "文献",
			source: "schedule",
			goal: "看",
			routineName: "追踪新文献",
			missedCount: 2,
			reason: "missed-while-off: x",
			project: null,
		},
		{
			kind: "skipped",
			at: 1,
			taskId: "t3",
			botId: "literature",
			botName: "文献",
			source: "channel",
			goal: "看",
			reason: "background-off: x",
			project: null,
		},
	],
};

function bridge() {
	const pi = {
		listUpcomingRuns: vi.fn<PiApi["listUpcomingRuns"]>(async () => [
			{
				botId: "literature",
				botName: "文献",
				routineId: "r",
				routineName: "追踪新文献",
				at: Date.now() + 3_600_000,
			},
		]),
		listBots: vi.fn<PiApi["listBots"]>(async () => [
			bot("literature", {
				name: "文献",
				schedule: [{ name: "追踪新文献", task: "看", frequency: "daily", time: "07:30", enabled: true }],
			}),
		]),
		getDailyDir: vi.fn<PiApi["getDailyDir"]>(async () => "/daily"),
		getBackgroundJobsStatus: vi.fn<PiApi["getBackgroundJobsStatus"]>(async () => ({
			enabled: false,
			dailyTokenLimit: 1,
			usedTokens: 0,
			exhausted: false,
			unknownUsage: false,
		})),
		getCatchUp: vi.fn<PiApi["getCatchUp"]>(async () => catchUp),
		onDispatchChanged: vi.fn<PiApi["onDispatchChanged"]>(() => () => undefined),
		onHandoffChanged: vi.fn<PiApi["onHandoffChanged"]>(() => () => undefined),
		getSigningStatus: vi.fn<PiApi["getSigningStatus"]>(async () => ({ state: "key-unreadable" })),
		postChannelMessage: vi.fn<PiApi["postChannelMessage"]>(async () => null),
	};
	vi.stubGlobal("pi", pi);
}

describe("rendered pages use the researcher's words in both languages", () => {
	it.each(["zh", "en"] as const)("%s", async (language) => {
		useI18nStore.setState({ language });
		setDailyDirForTest("/daily");
		bridge();
		const row = {
			key: "mine",
			bot: bot("mine", { name: "读书会助手", source: "user", state: "unapproved" }),
			mainConflict: false,
		};
		render(
			<>
				<CatchUpCard />
				<ScheduleView />
				<SigningNotice />
				<BotMessageBox row={row} />
			</>,
		);
		await screen.findByTestId("catch-up-card");
		await screen.findByTestId("background-notice");
		fireEvent.click(
			await screen.findByRole("button", {
				name: language === "zh" ? "重置签名密钥…" : "Reset the record-checking key…",
			}),
		);
		const text = document.body.textContent ?? "";
		const labels = [...document.querySelectorAll("[aria-label],[title],[placeholder]")].flatMap((el) =>
			["aria-label", "title", "placeholder"].map((name) => el.getAttribute(name) ?? ""),
		);
		expect(text.length).toBeGreaterThan(200);
		expect(text).not.toMatch(INTERNAL);
		for (const label of labels) expect(label).not.toMatch(INTERNAL);
	});
});
