// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { translate } from "../../i18n";
import { BOT_ERROR_CODES, botErrorText, parseBotError } from "./bot-errors";

const SERVICE = join(__dirname, "../../../../../../backend/src/services/bots.ts");

describe("save / copy / confirm errors in plain words", () => {
	it("covers every stable error code the bot service throws, none missing", () => {
		const thrown = new Set(
			[...readFileSync(SERVICE, "utf8").matchAll(/new Error\(\s*`?"?(bot-[a-z-]+):/gu)].map(
				(match) => match[1],
			),
		);
		expect(thrown.size).toBeGreaterThan(5);
		expect([...thrown].sort()).toEqual([...BOT_ERROR_CODES].sort());
	});

	it("has a sentence in both languages for each code, with the detail filled in", () => {
		for (const code of [...BOT_ERROR_CODES, "unknown" as const])
			for (const language of ["zh", "en"] as const) {
				const text = translate(language, `bots.errors.${code}`, { detail: "X" });
				expect(text).not.toContain("bots.errors");
				expect(text).not.toContain("{detail}");
			}
	});

	it("reads the code through the IPC wrapper and keeps the name or id as detail", () => {
		const zh = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) =>
			translate("zh", key, params);
		const wrapped = new Error(
			`Error invoking remote method 'bots:save': Error: bot-name-reserved: "knowledge-navigator" is a protected knowledge identity`,
		);
		expect(parseBotError(wrapped)).toEqual({ code: "bot-name-reserved", detail: "knowledge-navigator" });
		expect(botErrorText(zh, wrapped)).toBe(
			"没保存：「knowledge-navigator」这个名字留给知识库的内部工序，换一个名字。",
		);
		expect(botErrorText(zh, new Error("bot-id-invalid: Bad Id"))).toBe("没保存：编号的写法不对（Bad）。");
		expect(botErrorText(zh, new Error("disk full"))).toBe("没成功：disk full");
	});
});
