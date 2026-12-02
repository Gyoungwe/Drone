import { describe, expect, it } from "vitest";
import { toastDurationMs } from "../stores/toasts";
import { formatExtensionNotice } from "./extension-notice";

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
});

describe("toastDurationMs", () => {
	it("gives long notices time to be read, within bounds", () => {
		expect(toastDurationMs(undefined)).toBe(4500);
		expect(toastDurationMs("short")).toBe(4500);
		expect(toastDurationMs("x".repeat(200))).toBeGreaterThan(4500);
		expect(toastDurationMs("x".repeat(5000))).toBe(12000);
	});
});
