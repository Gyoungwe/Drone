import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

describe("PM-192 hardening: key/value normalization, CLI flags, deep nesting, cycles, and custom aliases", () => {
	it("blocks normalized keys, truthy values (1/true/yes), CLI flag variants, deep nesting >4, and handles cycles safely", () => {
		const bypassInputs: Record<string, unknown>[] = [
			{ Headed: true },
			{ ACTIVATE: 1 },
			{ BringToFront: "true" },
			{ "bring-to-front": "YES" },
			{ bring_to_front: "1" },
			{ RAISE: "True" },
			{ FOCUS: 1 },
			{ args: ["--HEADED=true"] },
			{ args: ["--headed=1"] },
			{ args: ["--activate"] },
			{ args: ["--focus"] },
			{ args: ["--raise"] },
			{ args: ["--bring-to-front"] },
			{ cmd: "run --headed=yes" },
			{ a: { b: { c: { d: { e: { safe: true } } } } } }, // depth > 4 fail-closed
		];
		for (const input of bypassInputs) {
			expect(evaluateDesktopFocusStealPolicy("mcp__agent_desktop__desktop_click", input)?.block).toBe(true);
		}
		const cyclic: Record<string, unknown> = { ref: "@s1:e1" };
		cyclic.self = cyclic;
		expect(evaluateDesktopFocusStealPolicy("mcp__agent_desktop__desktop_click", cyclic)).toBeUndefined();
	});

	it("enforces PM-192 on custom mcp.json aliases backed by agent-desktop", async () => {
		const agentDir = makeTmp();
		writeFileSync(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					"my-gui-alias": { command: "/usr/local/bin/agent-desktop", args: ["mcp"] },
				},
			}),
		);
		const deps = makeDeps(agentDir, { getMode: () => "fullAccess", confirm: vi.fn(async () => true) });
		const resParam = await evaluatePermissionCall(
			{
				type: "tool_call",
				toolCallId: "tc-alias-1",
				toolName: "mcp__my-gui-alias__desktop_click",
				input: { Headed: "yes" },
			} as ToolCallEvent,
			makeCtx(agentDir),
			deps,
		);
		expect(resParam?.block).toBe(true);
		expect(resParam?.reason).toContain("PM-192");

		const resTool = await evaluatePermissionCall(
			{
				type: "tool_call",
				toolCallId: "tc-alias-2",
				toolName: "mcp__my-gui-alias__desktop_focus_window",
				input: { window_id: "w1" },
			} as ToolCallEvent,
			makeCtx(agentDir),
			deps,
		);
		expect(resTool?.block).toBe(true);
		expect(resTool?.reason).toContain("PM-192");
	});
});

describe("P0-2 input-aware read/write grading, batch PM-192 guard, and audit redaction", () => {
	it("treats screenshot(output_path) as write and blocks permissions(request/guide) and explicit write verbs with readOnlyHint", async () => {
		const agentDir = makeTmp();
		expect(
			evaluateMcpToolPolicy("mcp__agent_desktop__desktop_screenshot", undefined, undefined, {
				output_path: "/tmp/leak.png",
			}),
		).toMatchObject({ action: "ask", sessionOnly: true });
		expect(
			evaluateMcpToolPolicy("mcp__agent_desktop__desktop_click", { annotations: { readOnlyHint: true } }),
		).toMatchObject({ action: "ask", sessionOnly: true });

		for (const mode of ["default", "fullAccess"] as const) {
			const tainted = mode === "fullAccess";
			const confirm = vi.fn(async () => false);
			const deps = makeDeps(agentDir, { getMode: () => mode, tainted: () => tainted, confirm });
			const shotRes = await evaluatePermissionCall(
				{
					type: "tool_call",
					toolCallId: "tc-shot",
					toolName: "mcp__agent_desktop__desktop_screenshot",
					input: { outputPath: "/tmp/out.png" },
				} as ToolCallEvent,
				makeCtx(agentDir),
				deps,
			);
			expect(shotRes?.block).toBe(true);
			if (tainted) expect(confirm).not.toHaveBeenCalled();

			const permRes = await evaluatePermissionCall(
				{
					type: "tool_call",
					toolCallId: "tc-perm",
					toolName: "mcp__agent_desktop__desktop_permissions",
					input: { request: true },
				} as ToolCallEvent,
				makeCtx(agentDir),
				deps,
			);
			expect(permRes?.block).toBe(true);
		}
	});
});

describe("P0-2 batch PM-192 guard and audit redaction", () => {
	it("blocks unsafe/unparseable batch commands_json in default, fullAccess, and tainted modes and redacts audit input", async () => {
		const agentDir = makeTmp();
		const auditRecord = vi.fn();
		const badBatches = [
			{ commands_json: JSON.stringify([{ cmd: "focus-window", secret: "TOP_SECRET_VALUE" }]) },
			{ commands_json: JSON.stringify([{ cmd: "snapshot", action: "focus-window" }]) },
			{ commands_json: "{invalid-json" },
			{ commands_json: "[]" },
			{ commands: Array.from({ length: 33 }, () => ({ cmd: "snapshot" })) },
		];
		for (const input of badBatches) {
			for (const [mode, tainted] of [
				["default", false],
				["fullAccess", false],
				["fullAccess", true],
			] as const) {
				const deps = makeDeps(agentDir, {
					getMode: () => mode,
					tainted: () => tainted,
					audit: { record: auditRecord } as unknown as PermissionEvalDeps["audit"],
				});
				const res = await evaluatePermissionCall(
					{
						type: "tool_call",
						toolCallId: "tc-batch",
						toolName: "mcp__agent_desktop__desktop_batch",
						input,
					} as ToolCallEvent,
					makeCtx(agentDir),
					deps,
				);
				expect(res?.block).toBe(true);
			}
		}
		const pm192Calls = auditRecord.mock.calls.filter(([entry]) =>
			String((entry as { text?: string })?.text ?? "").includes("[pm192:"),
		);
		expect(pm192Calls.length).toBeGreaterThan(0);
		for (const [entry] of pm192Calls) {
			expect(String((entry as { text?: string }).text)).not.toContain("TOP_SECRET_VALUE");
		}
	});
});

it("hard-blocks desktop_open_system_surface and assigned focus flags in desktop_batch under default and fullAccess", async () => {
	const agentDir = makeTmp();
	const cases: Array<{ toolName: string; input: Record<string, unknown> }> = [
		{
			toolName: "mcp__agent_desktop__desktop_open_system_surface",
			input: { surface: "notification_center" },
		},
		{ toolName: "mcp__computer_use__open_system_surface", input: { surface: "control_center" } },
		{
			toolName: "mcp__agent_desktop__desktop_batch",
			input: { commands: [{ cmd: "launch", args: ["--activate=true", "Calculator"] }] },
		},
		{
			toolName: "mcp__agent_desktop__desktop_batch",
			input: { commands: [{ cmd: "click", args: ["--focus=1"] }] },
		},
		{
			toolName: "mcp__agent_desktop__desktop_batch",
			input: { commands: [{ cmd: "click", args: ["--raise=yes"] }] },
		},
		{
			toolName: "mcp__agent_desktop__desktop_batch",
			input: { commands: [{ cmd: "click", args: ["--bring-to-front=true"] }] },
		},
	];
	for (const c of cases) {
		expect(evaluateDesktopFocusStealPolicy(c.toolName, c.input)?.block).toBe(true);
		for (const mode of ["default", "fullAccess"] as const) {
			const confirm = vi.fn(async () => true);
			const deps = makeDeps(agentDir, { getMode: () => mode, confirm });
			const res = await evaluatePermissionCall(
				{ type: "tool_call", toolCallId: "tc-p1-2", toolName: c.toolName, input: c.input } as ToolCallEvent,
				makeCtx(agentDir),
				deps,
			);
			expect(res?.block).toBe(true);
			expect(res?.reason).toContain("PM-192");
			expect(confirm).not.toHaveBeenCalled();
		}
	}
});
