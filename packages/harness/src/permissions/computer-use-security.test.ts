import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import {
	evaluateDesktopFocusStealPolicy,
	evaluateMcpToolPolicy,
	type PermissionConfig,
} from "@gyoungwe/drone-contracts/permissions";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaporateMcpImages } from "../guards/mcp-vision-evaporation.ts";
import { evaluatePermissionCall, type PermissionEvalDeps } from "./evaluate.ts";

const tempDirs: string[] = [];
function makeTmp(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-cu-perm-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function makeDeps(agentDir: string, overrides: Partial<PermissionEvalDeps> = {}): PermissionEvalDeps {
	const config: PermissionConfig = {
		enabled: true,
		rules: [{ tool: "*", action: "allow" }],
		outside: { read: "ask", write: "ask", temporary: "allow" },
	} as unknown as PermissionConfig;
	return {
		agentDir,
		projectRoot: () => agentDir,
		loadConfig: () => config,
		loadWorkspaces: () => ({ projects: {} }) as unknown as ReturnType<PermissionEvalDeps["loadWorkspaces"]>,
		audit: { record: vi.fn() } as unknown as PermissionEvalDeps["audit"],
		sessionAllowed: new Set<string>(),
		getMode: () => "default",
		manualProjectEdits: () => false,
		irreversibleMode: () => "default",
		confirm: vi.fn(async () => false),
		tainted: () => false,
		interactive: () => true,
		...overrides,
	};
}

function makeCtx(cwd: string): ExtensionContext {
	return { cwd, sessionManager: { getSessionId: () => "sess-1" } } as unknown as ExtensionContext;
}

describe("Item #681 Wave 1 write approval & taint guards", () => {
	it("requires sessionOnly write approval for diskless agent-desktop and computer-use aliases, and hard-denies tainted + fullAccess", async () => {
		const agentDir = makeTmp();
		for (const toolName of [
			"mcp__agent_desktop__desktop_click",
			"mcp__agent_desktop__desktop_type",
			"mcp__computer_use__desktop_click",
			"mcp__computer_use__unknown_mutator",
		]) {
			const decision = evaluateMcpToolPolicy(toolName);
			expect(decision).toMatchObject({ action: "ask", sessionOnly: true });

			const confirm = vi.fn(async () => false);
			const deps = makeDeps(agentDir, { confirm, getMode: () => "default", tainted: () => false });
			const res = await evaluatePermissionCall(
				{ type: "tool_call", toolCallId: "tc-1", toolName, input: { ref: "@s1:e1" } } as ToolCallEvent,
				makeCtx(agentDir),
				deps,
			);
			expect(res?.block).toBe(true);
			expect(confirm).toHaveBeenCalledWith(
				expect.any(String),
				expect.any(String),
				expect.objectContaining({ sessionOnly: true }),
			);

			const taintedConfirm = vi.fn(async () => true);
			const taintedDeps = makeDeps(agentDir, {
				confirm: taintedConfirm,
				getMode: () => "fullAccess",
				tainted: () => true,
			});
			const taintedRes = await evaluatePermissionCall(
				{ type: "tool_call", toolCallId: "tc-2", toolName, input: { ref: "@s1:e1" } } as ToolCallEvent,
				makeCtx(agentDir),
				taintedDeps,
			);
			expect(taintedRes?.block).toBe(true);
			expect(taintedConfirm).not.toHaveBeenCalled();
		}
	});
});

describe("Item #681 Wave 1 PM-192, read-only verbs, and screenshot evaporation", () => {
	it("hard-blocks PM-192 focus-stealing parameters and tools in both default and fullAccess modes", async () => {
		const agentDir = makeTmp();
		const cases: Array<{ toolName: string; input: Record<string, unknown> }> = [
			{ toolName: "mcp__agent_desktop__desktop_click", input: { ref: "@s1:e1", headed: true } },
			{ toolName: "mcp__agent_desktop__desktop_click", input: { ref: "@s1:e1", activate: true } },
			{ toolName: "mcp__agent_desktop__desktop_click", input: { ref: "@s1:e1", focus: true } },
			{ toolName: "mcp__agent_desktop__desktop_click", input: { args: ["--headed"] } },
			{ toolName: "mcp__agent_desktop__desktop_focus_window", input: { window_id: "w1" } },
			{ toolName: "mcp__computer_use__focus_window", input: { window_id: "w1" } },
		];

		for (const c of cases) {
			expect(evaluateDesktopFocusStealPolicy(c.toolName, c.input)?.block).toBe(true);
			for (const mode of ["default", "fullAccess"] as const) {
				const confirm = vi.fn(async () => true);
				const deps = makeDeps(agentDir, { getMode: () => mode, confirm });
				const res = await evaluatePermissionCall(
					{ type: "tool_call", toolCallId: "tc-3", toolName: c.toolName, input: c.input } as ToolCallEvent,
					makeCtx(agentDir),
					deps,
				);
				expect(res?.block).toBe(true);
				expect(res?.reason).toContain("PM-192");
				expect(confirm).not.toHaveBeenCalled();
			}
		}
	});

	it("allows strictly read-only desktop_* tools without annotations, but still blocks destructiveHint=true and launch", () => {
		const readOnlyTools = [
			"mcp__agent_desktop__desktop_snapshot",
			"mcp__agent_desktop__desktop_list_windows",
			"mcp__agent_desktop__desktop_list_apps",
			"mcp__agent_desktop__desktop_screenshot",
			"mcp__agent_desktop__desktop_permissions",
			"mcp__agent_desktop__desktop_status",
			"mcp__agent_desktop__desktop_find",
			"mcp__agent_desktop__desktop_get",
			"mcp__agent_desktop__desktop_wait",
			"mcp__agent_desktop__desktop_get_app_state",
		];
		for (const tool of readOnlyTools) {
			expect(evaluateMcpToolPolicy(tool)?.action).toBe("allow");
			expect(evaluateMcpToolPolicy(tool, { annotations: { destructiveHint: true } })).toMatchObject({
				action: "ask",
				sessionOnly: true,
			});
		}
		expect(evaluateMcpToolPolicy("mcp__agent_desktop__desktop_launch")).toMatchObject({
			action: "ask",
			sessionOnly: true,
		});
		expect(evaluateMcpToolPolicy("mcp__agent_desktop__desktop_focus_window")).toMatchObject({
			action: "ask",
			sessionOnly: true,
		});
	});

	it("evaporates older mcp__agent_desktop__desktop_screenshot frames keeping only latest 3", () => {
		const makeFrame = (idx: number) => ({
			role: "toolResult",
			toolName: "mcp__agent_desktop__desktop_screenshot",
			content: [
				{ type: "text", text: `frame-${idx}` },
				{ type: "image", mimeType: "image/png", data: Buffer.from(`png-bytes-${idx}`).toString("base64") },
			],
		});
		const messages = [1, 2, 3, 4, 5].map(makeFrame);
		const result = evaporateMcpImages(messages);
		expect(result.modified).toBe(true);
		expect(result.totalFrames).toBe(5);
		expect(result.keptFrames).toBe(3);
		expect(result.evaporatedFrames).toBe(2);
		expect(result.messages[0]?.content.some((b) => (b as { type?: string }).type === "image")).toBe(false);
		expect(result.messages[1]?.content.some((b) => (b as { type?: string }).type === "image")).toBe(false);
		expect(result.messages[2]?.content.some((b) => (b as { type?: string }).type === "image")).toBe(true);
		expect(result.messages[4]?.content.some((b) => (b as { type?: string }).type === "image")).toBe(true);
	});
});
