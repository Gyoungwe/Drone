import { expect, it } from "vitest";
import {
	evaluateMcpToolPolicy,
	isExplicitlyReadOnlyMcpTool,
	isWriteApprovalMcpServer,
	parseMcpToolName,
	shouldHardDenyTaintedMcpWrite,
} from "./mcp-policy.ts";

it("parses mcp__<server>__<tool> names and canonicalizes server aliases", () => {
	expect(parseMcpToolName("mcp__agent-desktop__click")).toEqual({
		server: "agent-desktop",
		canonicalServer: "agent-desktop",
		tool: "click",
	});
	expect(parseMcpToolName("mcp__agent_desktop__get_tree")).toEqual({
		server: "agent_desktop",
		canonicalServer: "agent-desktop",
		tool: "get_tree",
	});
	expect(parseMcpToolName("bash")).toBeNull();
	expect(parseMcpToolName("mcp__broken")).toBeNull();
	expect(isWriteApprovalMcpServer("agent-desktop")).toBe(true);
	expect(isWriteApprovalMcpServer("agent_desktop")).toBe(true);
	expect(isWriteApprovalMcpServer("custom-gui", ["custom_gui"])).toBe(true);
	expect(isWriteApprovalMcpServer("pubmed")).toBe(false);
});

it("auto-allows strictly read-only agent-desktop actions and forces sessionOnly ask on write/interactive/unknown actions", () => {
	for (const verb of [
		"status",
		"permissions",
		"list_windows",
		"list_apps",
		"get_tree",
		"snapshot",
		"screenshot",
		"inspect",
		"find",
	]) {
		expect(evaluateMcpToolPolicy(`mcp__agent-desktop__${verb}`)).toMatchObject({
			action: "allow",
			sessionOnly: false,
		});
		expect(shouldHardDenyTaintedMcpWrite(`mcp__agent-desktop__${verb}`)).toBe(false);
	}

	for (const verb of [
		"click",
		"type",
		"key",
		"press",
		"hotkey",
		"launch",
		"close",
		"drag",
		"scroll",
		"focus",
		"unknown_ambiguous_action",
	]) {
		expect(evaluateMcpToolPolicy(`mcp__agent-desktop__${verb}`)).toMatchObject({
			action: "ask",
			sessionOnly: true,
		});
		expect(shouldHardDenyTaintedMcpWrite(`mcp__agent-desktop__${verb}`)).toBe(true);
	}
});

it("respects annotations: destructiveHint=true always forces ask+sessionOnly even with readOnlyHint=true or on ordinary servers", () => {
	expect(
		evaluateMcpToolPolicy("mcp__agent-desktop__custom_read", {
			annotations: { readOnlyHint: true },
		}),
	).toMatchObject({ action: "allow", sessionOnly: false });

	expect(
		evaluateMcpToolPolicy("mcp__agent-desktop__screenshot", {
			annotations: { readOnlyHint: false },
		}),
	).toMatchObject({ action: "ask", sessionOnly: true });

	expect(
		evaluateMcpToolPolicy("mcp__agent-desktop__screenshot", {
			annotations: { readOnlyHint: true, destructiveHint: true },
		}),
	).toMatchObject({ action: "ask", sessionOnly: true });

	expect(
		evaluateMcpToolPolicy("mcp__github__delete_repo", {
			annotations: { destructiveHint: true },
		}),
	).toMatchObject({ action: "ask", sessionOnly: true });
	expect(
		shouldHardDenyTaintedMcpWrite("mcp__github__delete_repo", {
			annotations: { destructiveHint: true },
		}),
	).toBe(true);

	expect(isExplicitlyReadOnlyMcpTool("status", { destructiveHint: true })).toBe(false);
	expect(evaluateMcpToolPolicy("mcp__pubmed__search_articles")).toBeUndefined();
});

it("enforces fail-closed grading for any server flagged requiresWriteApproval", () => {
	expect(evaluateMcpToolPolicy("mcp__lab-robot__dispense", { requiresWriteApproval: true })).toMatchObject({
		action: "ask",
		sessionOnly: true,
	});
	expect(evaluateMcpToolPolicy("mcp__lab-robot__status", { requiresWriteApproval: true })).toMatchObject({
		action: "allow",
		sessionOnly: false,
	});
});
