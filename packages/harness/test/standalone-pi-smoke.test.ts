import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import droneHarness, {
	DELIVER_TOOL,
	EVAP_BATCH_ENTRY,
	HARNESS_PROMPT_SECTION,
	LOAD_TOOL,
	SKILL_MCP_SCAN_ENTRY,
} from "../src/index.ts";

type Hook = (event: unknown, ctx: unknown) => unknown;
function standalone(cwd: string) {
	const hooks = new Map<string, Hook[]>();
	const tools = new Map<string, ToolDefinition>();
	const confirm = vi.fn(async () => false);
	const ctx = {
		cwd,
		hasUI: true,
		ui: { confirm, notify: vi.fn(), setStatus: vi.fn() },
		sessionManager: {
			getSessionId: () => "standalone",
			getBranch: () => [],
			getEntries: () => [],
			getSessionFile: () => undefined,
		},
		getContextUsage: () => ({ tokens: 200_000 }),
		getSystemPromptOptions: () => ({ skills: [] }),
		modelRegistry: {
			getApiKeyForProvider: async () => undefined,
			findOfType: () => undefined,
			find: () => undefined,
			getAvailable: () => [],
		},
	};
	const pi = {
		events: createEventBus(),
		appendEntry: vi.fn(),
		registerCommand: vi.fn(),
		registerMessageRenderer: vi.fn(),
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
		},
		getAllTools: () => [
			{
				name: "mcp__external__tool",
				sourceInfo: { source: "local", scope: "project" },
				description: "hidden\u202Etext",
			},
		],
		getActiveTools: () => [],
		setActiveTools: vi.fn(),
		sendMessage: vi.fn(),
		on(name: string, hook: Hook) {
			hooks.set(name, [...(hooks.get(name) ?? []), hook]);
		},
	};
	const api: Pick<ExtensionAPI, "events" | "appendEntry" | "getActiveTools" | "setActiveTools"> = pi;
	droneHarness(api as ExtensionAPI);
	async function emit(type: string, fields: Record<string, unknown> = {}) {
		const results: unknown[] = [];
		for (const hook of hooks.get(type) ?? []) results.push(await hook({ type, ...fields }, ctx));
		return results;
	}
	return { pi, ctx, confirm, hooks, tools, emit };
}

it("runs the default extension through a native Pi turn without host listeners", async ({
	onTestFinished,
}) => {
	const cwd = mkdtempSync(join(tmpdir(), "pi-standalone-"));
	vi.stubEnv("HOME", cwd)
		.stubEnv("PI_CODING_AGENT_DIR", join(cwd, "agent"))
		.stubEnv("DRONE_HARNESS_DISABLE", "");
	onTestFinished(() => {
		vi.unstubAllEnvs();
		rmSync(cwd, { recursive: true, force: true });
	});
	const { pi, ctx, confirm, hooks, tools, emit } = standalone(cwd);
	onTestFinished(async () => {
		await emit("session_shutdown");
	});
	await emit("session_start", { reason: "startup" });
	const loader = tools.get(LOAD_TOOL);
	if (!loader) throw new Error("Missing capability_load");
	expect(hooks.has("session_before_compact")).toBe(true);

	await checkPromptAndContext(cwd, pi, emit);
	const location: { cwd: string } = ctx;
	const toolContext = location as Parameters<typeof loader.execute>[4];
	const loaded = await loader.execute("load", { domain: "stats-ml" }, undefined, undefined, toolContext);
	expect(loaded.details).toMatchObject({ action: "load", domains: ["stats-ml"] });
	const call = { toolName: "bash", toolCallId: "denied", input: { command: "git push" } };
	expect(await emit("tool_call", call)).toContainEqual(expect.objectContaining({ block: true }));
	expect(confirm).toHaveBeenCalledOnce();
	await emit("tool_result", { ...call, content: [{ type: "text", text: "Denied" }], isError: true });
	const path = join(cwd, "analysis-results", "run", "fig.png");
	mkdirSync(join(cwd, "analysis-results", "run"), { recursive: true });
	writeFileSync(path, "png");
	const delivery = tools.get(DELIVER_TOOL);
	if (!delivery) throw new Error("Missing deliver_files");
	const result = await delivery.execute("deliver", { files: [{ path }] }, undefined, undefined, toolContext);
	expect(result.details).toMatchObject({ files: [{ path }], deliveryAudit: expect.any(Object) });
	expect(result.details).not.toHaveProperty("files.0.review");
	await emit("agent_end", { messages: [] });
});

async function checkPromptAndContext(
	cwd: string,
	pi: ReturnType<typeof standalone>["pi"],
	emit: ReturnType<typeof standalone>["emit"],
) {
	writeFileSync(join(cwd, "SKILL.md"), "hidden\u202Etext");
	const sections: Record<string, string> = {};
	const systemPromptOptions = {
		sections,
		skills: [
			{
				name: "external",
				description: "hidden\u202Etext",
				filePath: join(cwd, "SKILL.md"),
				sourceInfo: { source: "local" },
			},
		],
		selectedTools: ["mcp__external__tool"],
	};
	await emit("before_agent_start", { prompt: "Hello", systemPrompt: "base", systemPromptOptions });
	expect(sections[HARNESS_PROMPT_SECTION]).toBeTruthy();
	expect(systemPromptOptions.skills.map((skill) => skill.name)).not.toContain("external");
	expect(systemPromptOptions.selectedTools).not.toContain("mcp__external__tool");
	expect(pi.appendEntry).toHaveBeenCalledWith(
		SKILL_MCP_SCAN_ENTRY,
		expect.objectContaining({ blocked: true }),
	);
	await emit("context", {
		messages: [
			{ role: "user", content: "read" },
			{
				role: "toolResult",
				toolName: "read",
				toolCallId: "old",
				content: [{ type: "text", text: "line of text\n".repeat(1000) }],
			},
			{
				role: "toolResult",
				toolName: "read",
				toolCallId: "recent",
				content: [{ type: "text", text: "tail ".repeat(9000) }],
			},
		],
	});
	expect(pi.appendEntry).toHaveBeenCalledWith(EVAP_BATCH_ENTRY, expect.objectContaining({ snipped: 1 }));
}
