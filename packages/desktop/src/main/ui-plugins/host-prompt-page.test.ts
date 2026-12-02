import { describe, expect, it } from "vitest";
import { hostPromptBody, hostPromptHeight, hostPromptPage } from "./host-prompt-page";

const request = {
	kind: "插件后台权限",
	title: "开始执行这个任务？",
	detail:
		"要做的事：在当前工作区新建 notes/a.md\n\n会写入这些文件夹，不再逐项询问：\n- /Users/someone/.drone/daily\n\n预算：最多 192 次工具调用。",
	approve: "允许",
	deny: "拒绝",
	hint: "关闭窗口或按 Esc 即为拒绝",
};

describe("hostPromptPage", () => {
	it("has no script, only the two nonce links decide, and plugin text is escaped", () => {
		const html = hostPromptPage({ ...request, title: '<img src=x onerror="x">' }, "n-1", false);
		expect(html).not.toMatch(/<script/i);
		expect(html).toContain("default-src 'none'");
		expect(html).toContain('href="drone-host-prompt://n-1/allow"');
		expect(html).toContain('href="drone-host-prompt://n-1/deny"');
		expect(html).not.toContain("<img");
		expect(html).toContain("&#60;img");
	});

	it("bolds section labels, turns dash lines into a list and paths into code", () => {
		const body = hostPromptBody(request.detail);
		expect(body).toContain("<strong>要做的事</strong>");
		expect(body).toContain("<ul><li><code>/Users/someone/.drone/daily</code></li></ul>");
		expect(body.match(/<section>/g)).toHaveLength(3);
	});

	it("sizes the window to the text within bounds", () => {
		expect(hostPromptHeight({ detail: "短" })).toBe(240);
		expect(hostPromptHeight({ detail: "长".repeat(4000) })).toBe(680);
	});
});
