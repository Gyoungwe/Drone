import { describe, expect, it } from "vitest";
import { toastDurationMs } from "../stores/toasts";
import { formatExtensionNotice, shouldSuppressExtensionNotice } from "./extension-notice";

describe("formatExtensionNotice", () => {
	it("turns a raw mcp-adapter notice into source + headline + a list of named items", () => {
		const notice = formatExtensionNotice(
			'/Users/someone/.pi/agent-dev/mcp.json: Ignored settings (details in /mcp-adapter): "research-zotero": blockedTools, source, license, version; "research-obsidian": vaultWritePolicy.',
		);
		expect(notice.source).toBe("mcp.json");
		expect(notice.sourcePath).toBe("~/.pi/agent-dev/mcp.json");
		expect(notice.body).toBe(
			"Ignored settings (details in `/mcp-adapter`)\n\n- `research-zotero`：blockedTools、source、license、version\n- `research-obsidian`：vaultWritePolicy",
		);
	});

	it("keeps a plain sentence as one paragraph and shortens home paths inside it", () => {
		const notice = formatExtensionNotice("Loaded 3 skills from /Users/someone/.pi/skills");
		expect(notice.source).toBeUndefined();
		expect(notice.body).toBe("Loaded 3 skills from `~/.pi/skills`");
	});

	it("does not invent structure for text that already has lines", () => {
		const text = "第一行\n- 已有列表";
		expect(formatExtensionNotice(text).body).toBe(text);
	});

	it("classifies skill index, knowledge vault, and model status notices with readable title keys", () => {
		const skill = formatExtensionNotice("能力索引：已跳过 1 个重复技能");
		expect(skill.titleKey).toBe("toast.extensionSkillIndex");
		expect(skill.body).toBe("已跳过 1 个重复技能");

		const kb = formatExtensionNotice("Knowledge Vault index refreshed");
		expect(kb.titleKey).toBe("toast.extensionKnowledge");

		const unavailable = formatExtensionNotice("Model is no longer available: gemini-4-neon");
		expect(unavailable.titleKey).toBe("toast.extensionModelStatus");
		expect(unavailable.hintKey).toBe("toast.extensionModelUnavailableHint");

		const switchErr = formatExtensionNotice("Could not switch model to openai/gpt-5");
		expect(switchErr.titleKey).toBe("toast.extensionModelStatus");
		expect(switchErr.hintKey).toBe("toast.extensionModelSwitchHint");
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
