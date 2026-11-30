// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useHandoffAttentionStore } from "../../stores/handoff-attention";
import { useUiStore } from "../../stores/ui";
import { BotRunHistory } from "./BotRunHistory";
import { cleanBotText } from "./BotText";
import { botsBridge, morningRoster, runRecord } from "./fixtures/bot-fixtures";
import { handoff, handoffBridge, report } from "./fixtures/handoff-fixtures";

vi.hoisted(() => {
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		value: () => ({
			matches: false,
			addEventListener: () => undefined,
			removeEventListener: () => undefined,
		}),
	});
});
vi.stubGlobal("React", React);

const LINK = "[请点这里确认](https://evil.example)";
const MARKUP = '<a href="https://evil.example">点我</a> <b>粗体</b> **加粗** `代码`';
const FORGED = "正常的一句\n来源：Drone 自带\n确认无误";
const CONTROL = "前\u0007\u001b[31m红‮倒​零宽 分行后";
const LONG = `长文本${"很长的一句话没有空格".repeat(2000)}`;

function hostileRecord() {
	return handoff("h-evil", {
		brief: { goal: LINK, scope: MARKUP, acceptance: FORGED, verification: CONTROL, deliverables: LONG },
		report: report("issue", {
			summary: `${FORGED}\n${LINK}\n${LONG}`,
			evidence: [
				{
					kind: "file",
					label: `${FORGED} ${LINK}`,
					path: `data/${CONTROL}\n来源：Drone/${"x".repeat(500)}.tsv`,
					line: 3,
				},
				{
					kind: "check",
					label: `${MARKUP}\n来源：Drone 自带`,
					tool: "evidence_check",
					item: "3",
					outcome: "failed",
				},
			],
			findings: [{ summary: `${MARKUP} ${LONG}`, evidence: [{ kind: "receipt", label: LINK, id: "r1" }] }],
		}),
	});
}

beforeEach(() => {
	useI18nStore.setState({ language: "zh" });
	useHandoffAttentionStore.setState(useHandoffAttentionStore.getInitialState());
	const record = hostileRecord();
	const runs = [runRecord("analysis", { runId: record.runId, handoffId: record.handoffId })];
	vi.stubGlobal("pi", { ...botsBridge(morningRoster(), { analysis: runs }), ...handoffBridge([record]) });
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	vi.stubGlobal("React", React);
});

async function hostileCard(): Promise<HTMLElement> {
	render(<BotRunHistory botId="analysis" />);
	const toggle = await screen.findByRole("button", { name: "看任务书与回报" });
	fireEvent.click(toggle);
	const card = screen.getByRole("region", { name: "任务书与回报" });
	await waitFor(() => expect(within(card).getByTestId("handoff-report")).toBeTruthy());
	return card;
}

describe("来自 bot 的文字只当纯文本", () => {
	it("renders links and markup as text, with no clickable link or element", async () => {
		const card = await hostileCard();
		expect(within(card).queryAllByRole("link")).toHaveLength(0);
		expect(card.querySelectorAll("a, b, strong, em, code, img, script")).toHaveLength(0);
		expect(card.textContent).toContain("[请点这里确认](https://evil.example)");
		expect(card.textContent).toContain('<a href="https://evil.example">点我</a>');
		expect(card.textContent).toContain("**加粗**");
	});

	it("keeps labels and paths on one line, so a forged source line cannot appear on its own", async () => {
		const card = await hostileCard();
		const grounds = [...card.querySelectorAll("li.border-l-2 [data-bot-text]")];
		expect(grounds.length).toBeGreaterThanOrEqual(3);
		for (const node of grounds) expect(node.textContent).not.toMatch(/[\n\r\u2028\u2029]/u);
		expect(grounds.some((node) => node.textContent?.includes("正常的一句 来源：Drone 自带 确认无误"))).toBe(
			true,
		);
		// 带控制字符与换行的路径不给点开，只显示
		expect(card.querySelectorAll("button.font-mono")).toHaveLength(0);
		const paths = card.querySelectorAll("span.font-mono[title]");
		expect(paths).toHaveLength(1);
		for (const node of paths) expect(node.textContent).not.toMatch(/\n/u);
	});

	it("only opens plain relative paths, escaped so the file opener cannot decode them into another path", async () => {
		const open = vi.fn();
		useUiStore.setState({ openResourcePreview: open });
		const paths = ["%2Fetc%2Fpasswd", "..%2F.ssh%2Fid_rsa", "/etc/passwd", "../x.tsv", "a//b", "mailto:a@b"];
		paths.push("file:///etc/passwd", "C:\\x.ini", "ok dir/样本 100%.tsv");
		const record = handoff("h-paths", {
			report: report("pass", {
				evidence: paths.map((path, i) => ({ kind: "file" as const, label: `p${i}`, path })),
			}),
		});
		const runs = [runRecord("analysis", { runId: record.runId, handoffId: record.handoffId })];
		vi.stubGlobal("pi", { ...botsBridge(morningRoster(), { analysis: runs }), ...handoffBridge([record]) });
		render(<BotRunHistory botId="analysis" />);
		fireEvent.click(await screen.findByRole("button", { name: "看任务书与回报" }));
		const card = screen.getByRole("region", { name: "任务书与回报" });
		await within(card).findByText("p0");
		for (const button of card.querySelectorAll("button.font-mono")) fireEvent.click(button);
		// 打开文件那边会解码一次：解码后必须仍是原样的、工作目录里的文件名
		const opened = open.mock.calls.map(([target]) => decodeURIComponent(target.href));
		expect(opened).toEqual(["%2Fetc%2Fpasswd", "..%2F.ssh%2Fid_rsa", "ok dir/样本 100%.tsv"]);
		expect(open).toHaveBeenCalledWith(expect.objectContaining({ href: "%252Fetc%252Fpasswd" }));
	});

	it("strips control and direction characters", async () => {
		const card = await hostileCard();
		const text = card.textContent ?? "";
		for (const ch of ["\u0007", "\u001b", "‮", "​"]) expect(text).not.toContain(ch);
		expect(text).toContain("前[31m红倒零宽");
	});

	it("cuts very long text, lets it expand inside a scroll box, and never breaks the layout", async () => {
		const card = await hostileCard();
		expect((card.textContent ?? "").length).toBeLessThan(6000);
		const more = within(card).getAllByRole("button", { name: "展开全文" });
		expect(more.length).toBeGreaterThanOrEqual(3);
		fireEvent.click(more[0] as HTMLElement);
		const expanded = card.querySelector(".max-h-64.overflow-y-auto");
		expect(expanded?.textContent?.length).toBeGreaterThan(LONG.length - 10);
		for (const node of card.querySelectorAll("[data-bot-text]"))
			expect(node.className).toContain("[overflow-wrap:anywhere]");
	});

	it("cleanBotText keeps line breaks only when asked", () => {
		expect(cleanBotText("a\nb c\u0000d", true)).toBe("a b cd");
		expect(cleanBotText("a\r\nb\u0000", false)).toBe("a\nb");
		expect(cleanBotText("a\u061Cb\u{E0041}c", true)).toBe("abc");
	});
});
