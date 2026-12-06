import { describe, expect, it } from "vitest";
import { toastDurationMs } from "../stores/toasts";
import { formatExtensionNotice, shouldSuppressExtensionNotice } from "./extension-notice";

describe("formatExtensionNotice", () => {
	it("turns a raw mcp-adapter notice into source + headline + a list of named items", () => {
		const zhNotice = formatExtensionNotice(
			'/Users/someone/.pi/agent-dev/mcp.json: Ignored settings (details in /mcp-adapter): "research-zotero": blockedTools, source, license, version; "research-obsidian": vaultWritePolicy.',
			"zh",
		);
		expect(zhNotice.source).toBe("mcp.json");
		expect(zhNotice.sourcePath).toBe("~/.pi/agent-dev/mcp.json");
		expect(zhNotice.body).toBe(
			"已忽略冗余配置（详见 `/mcp-adapter`）\n\n- `research-zotero`：blockedTools、source、license、version\n- `research-obsidian`：vaultWritePolicy",
		);

		const enNotice = formatExtensionNotice(
			'/Users/someone/.pi/agent-dev/mcp.json: Ignored settings (details in /mcp-adapter): "research-zotero": blockedTools, source.',
			"en",
		);
		expect(enNotice.body).toBe(
			"Ignored settings (details in `/mcp-adapter`)\n\n- `research-zotero`: blockedTools, source",
		);
	});

	it("keeps a plain sentence as one paragraph and shortens home paths inside it", () => {
		const zhNotice = formatExtensionNotice("Loaded 3 skills from /Users/someone/.pi/skills", "zh");
		expect(zhNotice.source).toBeUndefined();
		expect(zhNotice.body).toBe("已从 `~/.pi/skills` 加载 3 个技能");

		const enNotice = formatExtensionNotice("Loaded 3 skills from /Users/someone/.pi/skills", "en");
		expect(enNotice.body).toBe("Loaded 3 skills from `~/.pi/skills`");
	});

	it("does not invent structure for text that already has lines", () => {
		const text = "第一行\n- 已有列表";
		expect(formatExtensionNotice(text).body).toBe(text);
	});

	it("classifies skill index, knowledge vault, and model status notices with bilingual bodies", () => {
		const skillZh = formatExtensionNotice("能力索引：已跳过 1 个重复技能", "zh");
		expect(skillZh.titleKey).toBe("toast.extensionSkillIndex");
		expect(skillZh.body).toBe("已跳过 1 个重复技能");

		const skillEn = formatExtensionNotice("能力索引：已跳过 1 个重复技能", "en");
		expect(skillEn.titleKey).toBe("toast.extensionSkillIndex");
		expect(skillEn.body).toBe("Skipped 1 duplicate skill");

		const kb = formatExtensionNotice("Knowledge Vault index refreshed", "zh");
		expect(kb.titleKey).toBe("toast.extensionKnowledge");
		expect(kb.body).toBe("知识库索引已刷新");

		const unavailable = formatExtensionNotice("Model is no longer available: gemini-4-neon", "zh");
		expect(unavailable.titleKey).toBe("toast.extensionModelStatus");
		expect(unavailable.hintKey).toBe("toast.extensionModelUnavailableHint");
		expect(unavailable.body).toBe("模型已不可用：gemini-4-neon");

		const switchErr = formatExtensionNotice("Could not switch model to openai/gpt-5", "zh");
		expect(switchErr.titleKey).toBe("toast.extensionModelStatus");
		expect(switchErr.hintKey).toBe("toast.extensionModelSwitchHint");
		expect(switchErr.body).toBe("无法切换模型至 openai/gpt-5");

		const agyNotice = formatExtensionNotice("Cleared this Pi profile's Google login.", "zh");
		expect(agyNotice.body).toBe("已清除当前配置的 Google 登录凭证");
	});
});

describe("shouldSuppressExtensionNotice", () => {
	it("suppresses ignored-settings and background MCP pre-connect noise", () => {
		expect(
			shouldSuppressExtensionNotice(
				'/Users/u/.pi/agent/mcp.json: Ignored settings (details in /mcp-adapter): "zotero": source.',
				"warning",
			),
		).toBe(true);
		expect(shouldSuppressExtensionNotice("playwright-chrome: failed to connect (timeout)", "warning")).toBe(
			true,
		);
		expect(shouldSuppressExtensionNotice("playwright-chrome: needs sign-in", "info")).toBe(true);
		expect(
			shouldSuppressExtensionNotice("/Users/u/.pi/agent/mcp.json: preconnect timed out", "warning"),
		).toBe(true);
		expect(
			shouldSuppressExtensionNotice(
				"MCP servers need attention:\n  playwright-chrome: failed to connect (timeout)\nRun /mcp to fix.",
				"warning",
			),
		).toBe(true);
		expect(
			shouldSuppressExtensionNotice(
				"MCP servers are still connecting; their tools become available once connected.",
				"info",
			),
		).toBe(true);
	});

	it("preserves explicit tool-call errors and actionable extension notices", () => {
		expect(shouldSuppressExtensionNotice("Tool mcp_playwright failed: element not found", "error")).toBe(
			false,
		);
		expect(shouldSuppressExtensionNotice("pi-knowledge: failed to write note to vault", "error")).toBe(false);
		expect(shouldSuppressExtensionNotice("zotero: failed to export BibTeX", "error")).toBe(false);
		expect(shouldSuppressExtensionNotice("能力索引：发现 1 个缺失依赖", "warning")).toBe(false);
		expect(shouldSuppressExtensionNotice("Model is no longer available", "warning")).toBe(false);
	});
});

describe("toastDurationMs", () => {
	it("gives long notices time to be read, within bounds", () => {
		expect(toastDurationMs(undefined)).toBe(4500);
		expect(toastDurationMs("short")).toBe(4500);
		expect(toastDurationMs("x".repeat(200))).toBeGreaterThan(4500);
		expect(toastDurationMs("x".repeat(5000))).toBe(12000);
	});
});
