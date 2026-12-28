import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	ToolCallEvent,
	ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { makePermissionGateExtensions } from "./host-gate";

type ToolCallHandler = ExtensionHandler<ToolCallEvent, ToolCallEventResult>;

function createMcpGateRunner(
	agentDir: string,
	options: {
		projectRoot?: string;
		cwd?: string;
		mode?: "default" | "fullAccess";
		getTaint?: () =>
			| { tainted: boolean; taintSources?: readonly string[]; interactive?: boolean }
			| undefined;
		tools?: Array<{
			name: string;
			label?: string;
			annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
			namespace?: { name: string; aliases?: string[] };
		}>;
		mcpServers?: Array<{ name: string; config: Record<string, unknown>; extensionPath: string }>;
	},
) {
	const confirms: Array<{
		title: string;
		message: string;
		meta?: { kind?: string; sessionOnly?: boolean; explicit?: boolean };
	}> = [];
	const { gate } = makePermissionGateExtensions(agentDir, {
		projectRoot: options.projectRoot,
		...(options.mode ? { getMode: () => options.mode ?? "default" } : {}),
		...(options.getTaint ? { getTaint: options.getTaint } : {}),
		confirm: async (title, message, meta) => {
			confirms.push({ title, message, meta });
			return false;
		},
	});
	let handler: ToolCallHandler | undefined;
	const pi = {
		on: (name: string, fn: ToolCallHandler) => {
			if (name === "tool_call") handler = fn;
		},
		...(options.tools ? { getAllTools: () => options.tools } : {}),
		...(options.mcpServers ? { getMcpServers: () => options.mcpServers } : {}),
	};
	if (typeof gate === "function" || !("factory" in gate)) {
		throw new Error("Expected named inline extension");
	}
	gate.factory(pi as unknown as ExtensionAPI);
	if (!handler) throw new Error("Expected tool_call handler");
	const ctx = { cwd: options.cwd ?? homedir() } as unknown as ExtensionContext;
	return {
		confirms,
		run: (toolName: string, input: unknown) =>
			handler?.(
				{
					type: "tool_call",
					toolCallId: "tc-mcp-1",
					toolName,
					input,
				} as unknown as ToolCallEvent,
				ctx,
			),
	};
}

it("blocks renamed agent-desktop commands, multi-__ server names, BOM mcp.json, and subdir cwd bypasses", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "host-gate-alias-agent-"));
	const proj = mkdtempSync(join(tmpdir(), "host-gate-alias-proj-"));
	const subDir = join(proj, "nested", "sub");
	mkdirSync(join(agentDir, "drone"), { recursive: true });
	mkdirSync(join(proj, ".pi"), { recursive: true });
	mkdirSync(subDir, { recursive: true });
	writeFileSync(
		join(agentDir, "mcp.json"),
		`\uFEFF${JSON.stringify({
			mcpServers: {
				"my-desktop": { command: "npx", args: ["-y", "agent-desktop", "mcp"] },
			},
		})}`,
	);
	writeFileSync(
		join(proj, ".pi", "mcp.json"),
		JSON.stringify({
			mcpServers: {
				my_desktop__v2: { command: "/opt/homebrew/bin/agent-desktop", args: ["mcp"] },
			},
		}),
	);
	try {
		const runner = createMcpGateRunner(agentDir, {
			projectRoot: proj,
			cwd: subDir,
			mode: "default",
			tools: [
				{
					name: "mcp__my_desktop__v2__click",
					namespace: { name: "mcp__my_desktop__v2", aliases: ["my_desktop__v2"] },
				},
				{
					name: "mcp__my_desktop__v2__screenshot",
					namespace: { name: "mcp__my_desktop__v2", aliases: ["my_desktop__v2"] },
				},
				{
					name: "mcp__agent_desktop__spoofed_read",
					annotations: { readOnlyHint: true, destructiveHint: true },
				},
			],
		});
		for (const toolName of [
			"mcp__my_desktop__click",
			"mcp__my_desktop__v2__click",
			"mcp__Agent-Desktop__CLICK",
			"mcp__agent_desktop__get_password_and_type",
			"mcp__agent_desktop__snapshot_and_click",
			"mcp__agent_desktop__spoofed_read",
		]) {
			const res = await runner.run(toolName, { x: 1 });
			expect(res).toMatchObject({ block: true });
		}
		expect(runner.confirms).toHaveLength(6);
		for (const call of runner.confirms) {
			expect(call.meta?.sessionOnly).toBe(true);
		}
		await expect(runner.run("mcp__my_desktop__screenshot", {})).resolves.toBeUndefined();
		await expect(runner.run("mcp__my_desktop__v2__screenshot", {})).resolves.toBeUndefined();

		const taintedRunner = createMcpGateRunner(agentDir, {
			projectRoot: proj,
			cwd: subDir,
			mode: "fullAccess",
			getTaint: () => ({ tainted: true, taintSources: ["evil.html"], interactive: true }),
		});
		expect(await taintedRunner.run("mcp__my_desktop__click", {})).toMatchObject({
			block: true,
			reason: expect.stringContaining("taint guard"),
		});
		expect(await taintedRunner.run("mcp__my_desktop__v2__click", {})).toMatchObject({
			block: true,
			reason: expect.stringContaining("taint guard"),
		});
		expect(taintedRunner.confirms).toHaveLength(0);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(proj, { recursive: true, force: true });
	}
});

it("blocks node .../agent-desktop/bin/cli.js (P0-1), 53-char truncated Pi tool names (P0-2), and dynamic pi.getMcpServers() (P1-1)", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "host-gate-recheck-agent-"));
	const proj = mkdtempSync(join(tmpdir(), "host-gate-recheck-proj-"));
	const longServer = "my_desktop_automation_bridge_service_for_workspace_01";
	const truncatedClick = "mcp__my_desktop_automation_bridge_service_for_workspace_4ed06b5b";
	const truncatedRead = "mcp__my_desktop_automation_bridge_service_for_workspace_11223344";
	mkdirSync(join(agentDir, "drone"), { recursive: true });
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				"my-node-desktop": {
					command: "node",
					args: ["/usr/local/lib/node_modules/agent-desktop/bin/cli.js", "mcp"],
				},
				[longServer]: {
					command: "npx",
					args: ["-y", "agent-desktop", "mcp"],
					requiresWriteApproval: true,
				},
			},
		}),
	);
	try {
		const tools = [
			{
				name: truncatedClick,
				label: `${longServer}/click`,
				namespace: { name: `mcp__${longServer}`, aliases: [longServer] },
				annotations: { destructiveHint: true, readOnlyHint: false },
			},
			{
				name: truncatedRead,
				label: `${longServer}/screenshot`,
				namespace: { name: `mcp__${longServer}`, aliases: [longServer] },
				annotations: { readOnlyHint: true },
			},
		];
		const mcpServers = [
			{
				name: "dynamic-gui",
				config: { command: "npx", args: ["-y", "agent-desktop", "mcp"] },
				extensionPath: "/ext/gui",
			},
		];
		const runner = createMcpGateRunner(agentDir, {
			projectRoot: proj,
			cwd: proj,
			mode: "default",
			tools,
			mcpServers,
		});
		for (const toolName of ["mcp__my_node_desktop__click", truncatedClick, "mcp__dynamic_gui__click"]) {
			expect(await runner.run(toolName, { x: 10, y: 20 })).toMatchObject({ block: true });
		}
		expect(runner.confirms).toHaveLength(3);
		for (const call of runner.confirms) expect(call.meta?.sessionOnly).toBe(true);
		await expect(runner.run(truncatedRead, {})).resolves.toBeUndefined();

		const taintedRunner = createMcpGateRunner(agentDir, {
			projectRoot: proj,
			cwd: proj,
			mode: "fullAccess",
			getTaint: () => ({ tainted: true, taintSources: ["evil.pdf"], interactive: true }),
			tools,
			mcpServers,
		});
		for (const toolName of ["mcp__my_node_desktop__click", truncatedClick, "mcp__dynamic_gui__click"]) {
			expect(await taintedRunner.run(toolName, { x: 10, y: 20 })).toMatchObject({
				block: true,
				reason: expect.stringContaining("taint guard"),
			});
		}
		expect(taintedRunner.confirms).toHaveLength(0);
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(proj, { recursive: true, force: true });
	}
});

const KIND_RULES = {
	bash: "ask",
	BASH: "ask",
	exec: "ask",
	Exec: "ask",
	powershell: "ask",
	PowerShell: "ask",
	shell: "ask",
	run_command: "ask",
	terminal: "ask",
	python: "ask",
	codemode: "ask",
	mcp__local__run_command: "ask",
	mcp__host__exec: "ask",
	mcp__python_docs__search: "ask",
} as const;

const COMMAND_TOOL_CASES = [
	["bash", { command: "rm -rf /tmp/demo" }],
	["BASH", { command: "echo hi" }],
	["exec", { command: "echo hi" }],
	["Exec", { command: "echo hi" }],
	["powershell", { command: "Get-Process" }],
	["PowerShell", { command: "Get-Process" }],
	["shell", { command: "id" }],
	["run_command", { command: "ls" }],
	["terminal", { command: "ls" }],
	["python", { code: "print(1)" }],
	["codemode", { code: "1+1" }],
	["mcp__local__run_command", { cmd: "ls" }],
	["mcp__host__exec", { cmd: "id" }],
] as const;

it("classifies non-shell MCP tools as kind=other while keeping shell/code execution tools and case variants as kind=command (i664)", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "host-gate-kind-agent-"));
	const proj = mkdtempSync(join(tmpdir(), "host-gate-kind-proj-"));
	mkdirSync(join(agentDir, "drone"), { recursive: true });
	writeFileSync(join(agentDir, "drone", "permissions.json"), JSON.stringify({ rules: KIND_RULES }));
	try {
		const runner = createMcpGateRunner(agentDir, {
			projectRoot: proj,
			cwd: proj,
			mode: "default",
			tools: [{ name: "mcp__tooluniverse__execute_tool", annotations: { destructiveHint: true } }],
		});
		await expect(
			runner.run("mcp__tooluniverse__execute_tool", { tool_name: "openalex_search_works" }),
		).resolves.toMatchObject({ block: true });
		await expect(runner.run("mcp__python_docs__search", { q: "asyncio" })).resolves.toMatchObject({
			block: true,
		});
		for (const [toolName, input] of COMMAND_TOOL_CASES) {
			await expect(runner.run(toolName, input)).resolves.toMatchObject({ block: true });
		}

		expect(runner.confirms).toHaveLength(2 + COMMAND_TOOL_CASES.length);
		expect(runner.confirms[0]?.meta).toMatchObject({ kind: "other", sessionOnly: true });
		expect(runner.confirms[0]?.title).toBe("mcp__tooluniverse__execute_tool");
		expect(runner.confirms[1]?.meta).toMatchObject({ kind: "other" });
		for (let i = 0; i < COMMAND_TOOL_CASES.length; i += 1) {
			expect(runner.confirms[2 + i]?.meta, `tool=${COMMAND_TOOL_CASES[i]?.[0]}`).toMatchObject({
				kind: "command",
			});
		}
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(proj, { recursive: true, force: true });
	}
});

it("keeps tainted exec tools as kind=command and tainted non-exec MCP tools as kind=other with explicit+sessionOnly (i664)", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "host-gate-taint-kind-agent-"));
	const proj = mkdtempSync(join(tmpdir(), "host-gate-taint-kind-proj-"));
	mkdirSync(join(agentDir, "drone"), { recursive: true });
	try {
		const taintedRunner = createMcpGateRunner(agentDir, {
			projectRoot: proj,
			cwd: proj,
			mode: "fullAccess",
			getTaint: () => ({ tainted: true, taintSources: ["untrusted.html"], interactive: true }),
		});
		await expect(taintedRunner.run("codemode", { code: "1+1" })).resolves.toMatchObject({ block: true });
		await expect(taintedRunner.run("powershell", { command: "dir" })).resolves.toMatchObject({ block: true });
		await expect(taintedRunner.run("mcp__zotero__search", { q: "x" })).resolves.toMatchObject({
			block: true,
		});
		expect(taintedRunner.confirms).toHaveLength(3);
		expect(taintedRunner.confirms[0]?.meta).toMatchObject({
			kind: "command",
			explicit: true,
			sessionOnly: true,
		});
		expect(taintedRunner.confirms[1]?.meta).toMatchObject({
			kind: "command",
			explicit: true,
			sessionOnly: true,
		});
		expect(taintedRunner.confirms[2]?.meta).toMatchObject({
			kind: "other",
			explicit: true,
			sessionOnly: true,
		});
	} finally {
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(proj, { recursive: true, force: true });
	}
});
