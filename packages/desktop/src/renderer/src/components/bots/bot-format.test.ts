// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { translate } from "../../i18n";
import { botSummary } from "./bot-format";
import { bot } from "./fixtures/bot-fixtures";

const zh = (key: Parameters<typeof translate>[1]) => translate("zh", key);
const en = (key: Parameters<typeof translate>[1]) => translate("en", key);

describe("roster summary of a bot", () => {
	it("describes built-in bots in the interface language", () => {
		expect(botSummary(zh, bot("knowledge"))).toContain("只读");
		expect(botSummary(en, bot("knowledge"))).toContain("Read-only");
		expect(botSummary(en, bot("scout"))).toContain("changes no files");
	});

	it("keeps the user's own wording when the built-in bot was overridden", () => {
		const own = bot("knowledge", { source: "user", overridesBuiltin: true, description: "我的知识助手" });
		expect(botSummary(en, own)).toBe("我的知识助手");
	});

	it("shows a user bot's description as written", () => {
		expect(botSummary(en, bot("helper", { source: "user" }))).toBe("helper 的一句话说明");
	});
});
