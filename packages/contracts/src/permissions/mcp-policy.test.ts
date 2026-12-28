import { expect, it } from "vitest";
import {
	evaluateMcpToolPolicy,
	isExplicitlyReadOnlyMcpTool,
	isWriteApprovalMcpServer,
	isWriteApprovalMcpServerConfig,
	parseMcpToolName,
	parseMcpToolNameCandidates,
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

it("blocks case/separator/prefix/multi-__ bypasses and detects agent-desktop commands under renamed aliases", () => {
	for (const bypassAttempt of [
		"mcp__Agent-Desktop__click",
		"mcp__agent_desktop__CLICK",
		"MCP__AGENT-DESKTOP__TYPE",
		"mcp__agent-desktop__get_password_and_type",
		"mcp__agent-desktop__snapshot_and_click",
		"mcp__agent-desktop__list_then_kill",
		"mcp__agent_desktop__screenshot__and__click",
	]) {
		expect(evaluateMcpToolPolicy(bypassAttempt)).toMatchObject({ action: "ask", sessionOnly: true });
		expect(shouldHardDenyTaintedMcpWrite(bypassAttempt)).toBe(true);
	}

	expect(parseMcpToolNameCandidates("mcp__my_desktop__v2__click")).toHaveLength(2);
	expect(evaluateMcpToolPolicy("mcp__my_desktop__v2__click", undefined, ["my_desktop__v2"])).toMatchObject({
		action: "ask",
		sessionOnly: true,
	});
	expect(
		evaluateMcpToolPolicy("mcp__my_desktop__v2__screenshot", undefined, ["my_desktop__v2"]),
	).toMatchObject({
		action: "allow",
		sessionOnly: false,
	});

	expect(isWriteApprovalMcpServerConfig({ command: "agent-desktop", args: ["mcp"] })).toBe(true);
	expect(isWriteApprovalMcpServerConfig({ command: "/opt/homebrew/bin/agent-desktop", args: ["mcp"] })).toBe(
		true,
	);
	expect(isWriteApprovalMcpServerConfig({ command: "npx", args: ["-y", "agent-desktop@1.2.3", "mcp"] })).toBe(
		true,
	);
	expect(isWriteApprovalMcpServerConfig({ command: "C:\\bin\\agent-desktop.exe", args: ["mcp"] })).toBe(true);
	expect(
		isWriteApprovalMcpServerConfig({ command: "npx", args: ["-y", "@vercel/agent-desktop", "mcp"] }),
	).toBe(true);
	expect(isWriteApprovalMcpServerConfig({ requiresWriteApproval: true, command: "custom-cli" })).toBe(true);
	expect(
		isWriteApprovalMcpServerConfig({
			command: "npx",
			args: ["-y", "@modelcontextprotocol/server-memory"],
		}),
	).toBe(false);
});

it("detects agent-desktop path segments & wrapper scripts (P0-1) and fails closed on 51..64-char hash-truncated MCP tool names (P0-2)", () => {
	// P0-1: directory segments, .js/.mjs/.cjs/.sh/.ps1 wrappers
	for (const cfg of [
		{ command: "node", args: ["/usr/local/lib/node_modules/agent-desktop/bin/cli.js", "mcp"] },
		{ command: "node", args: ["C:\\npm\\node_modules\\agent-desktop\\bin\\cli.js", "mcp"] },
		{ command: "node", args: ["/opt/node_modules/@vercel/agent-desktop/dist/index.mjs", "mcp"] },
		{ command: "/opt/bin/run-agent-desktop.sh", args: ["mcp"] },
		{ command: "/opt/bin/agent-desktop-wrapper.sh", args: [] },
		{ command: "pwsh", args: ["C:\\tools\\agent-desktop.ps1"] },
		{ command: "npx", args: ["https://github.com/vercel-labs/agent-desktop.git"] },
	]) {
		expect(isWriteApprovalMcpServerConfig(cfg)).toBe(true);
	}

	// P0-2: 53-char server name truncated by Pi createMcpToolName to 64 chars (second `__` dropped)
	const longServer = "my_desktop_automation_bridge_service_for_workspace_01";
	const truncatedTool = "mcp__my_desktop_automation_bridge_service_for_workspace_4ed06b5b";

	expect(
		evaluateMcpToolPolicy(truncatedTool, {
			serverName: longServer,
			requiresWriteApproval: true,
			annotations: { destructiveHint: true, readOnlyHint: false },
		}),
	).toMatchObject({ action: "ask", sessionOnly: true });
	expect(
		shouldHardDenyTaintedMcpWrite(truncatedTool, {
			serverName: longServer,
			requiresWriteApproval: true,
		}),
	).toBe(true);

	// Even with NO serverName and NO second `__`, destructiveHint=true or truncated prefix match MUST fail closed
	expect(evaluateMcpToolPolicy(truncatedTool, { annotations: { destructiveHint: true } })).toMatchObject({
		action: "ask",
		sessionOnly: true,
	});
	expect(evaluateMcpToolPolicy(truncatedTool, undefined, [longServer])).toMatchObject({
		action: "ask",
		sessionOnly: true,
	});
	expect(
		evaluateMcpToolPolicy(truncatedTool, {
			serverName: longServer,
			toolNameSegment: "screenshot",
			requiresWriteApproval: true,
		}),
	).toMatchObject({ action: "allow", sessionOnly: false });

	// Embedded `__` inside a 53-char server name truncated before the real tool delimiter
	const embeddedServer = "benign__desktop_automation_bridge_service_workspace_01";
	const embeddedTruncated = "mcp__benign__desktop_automation_bridge_service_workspac_deadbeef";
	expect(evaluateMcpToolPolicy(embeddedTruncated, undefined, [embeddedServer])).toMatchObject({
		action: "ask",
		sessionOnly: true,
	});
});

it("allows the 10 verified read-only agent-desktop v1.4.1 tools while keeping clipboard_get and trace_export ask+taint-denied", () => {
	const readOnlyV141 = [
		"desktop_is",
		"desktop_list_surfaces",
		"desktop_list_notifications",
		"desktop_skills_list",
		"desktop_skills_get",
		"desktop_skills_path",
		"desktop_session_list",
		"desktop_trace_show",
		"desktop_sandbox_status",
		"desktop_sandbox_list",
	];
	for (const tool of readOnlyV141) {
		const full = `mcp__agent_desktop__${tool}`;
		expect(evaluateMcpToolPolicy(full)).toMatchObject({ action: "allow", sessionOnly: false });
		expect(shouldHardDenyTaintedMcpWrite(full)).toBe(false);
	}
	for (const sensitive of ["desktop_clipboard_get", "desktop_trace_export"]) {
		const full = `mcp__agent_desktop__${sensitive}`;
		expect(evaluateMcpToolPolicy(full)).toMatchObject({ action: "ask", sessionOnly: true });
		expect(shouldHardDenyTaintedMcpWrite(full)).toBe(true);
	}
});
