import type { PermissionRequest } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { toPermissionView } from "./permission-view";

const req = (over: Partial<PermissionRequest>): PermissionRequest => ({
	id: "r1",
	sessionId: "s1",
	title: "bash: npm test",
	message: "npm test",
	kind: "command",
	...over,
});

describe("toPermissionView", () => {
	it("maps a plain bash request to a run-command card with the command as subject", () => {
		expect(toPermissionView(req({}))).toEqual({
			action: "bash",
			agent: undefined,
			taskSummary: undefined,
			subject: "npm test",
			rule: undefined,
			notes: "",
		});
	});

	it("prefers structured bot origin and task context while preserving legacy title prefixes", () => {
		const structured = toPermissionView(
			req({
				title: "ssh: user@hpc:22 routine",
				source: { botName: "analysis", taskSummary: "Inspect remote job output" },
			}),
		);
		expect(structured).toMatchObject({
			agent: "analysis",
			taskSummary: "Inspect remote job output",
		});
		expect(toPermissionView(req({ title: "[review] bash: git status*" })).agent).toBe("review");
	});

	it("shows the remembered rule only when it differs from the actual command", () => {
		const view = toPermissionView(req({ title: "bash: cd*", message: "cd /work && npm test" }));
		expect(view.subject).toBe("cd /work && npm test");
		expect(view.rule).toBe("bash: cd*");
	});

	it("moves irreversible paragraphs into notes and strips the agent prefix", () => {
		const view = toPermissionView(
			req({
				title: "[reviewer] bash: rm -rf*",
				message: "**不可逆操作**：无法恢复。\n\nrm -rf dist",
			}),
		);
		expect(view).toMatchObject({ agent: "reviewer", subject: "rm -rf dist" });
		expect(view.notes).toBe("**不可逆操作**：无法恢复。");
	});

	it("classifies file tools and unknown path tools", () => {
		expect(
			toPermissionView(req({ title: "read: ~/.ssh/**", message: "~/.ssh/config", kind: "path" })).action,
		).toBe("read");
		expect(toPermissionView(req({ title: "grep: src/**", message: "src/a.ts", kind: "path" })).action).toBe(
			"path",
		);
	});

	it("uses a sentence title as the heading for plugin / bot requests, with the message as notes", () => {
		const view = toPermissionView(
			req({ title: "删除 3 条知识卡片？", message: "删除后可在回收站恢复。", kind: "other" }),
		);
		expect(view).toMatchObject({ action: "other", heading: "删除 3 条知识卡片？", subject: "" });
		expect(view.notes).toBe("删除后可在回收站恢复。");
	});
});
