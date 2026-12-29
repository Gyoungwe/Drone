import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { bundledDigest } from "../bots/catalog";
import { BotHostRuntime } from "../bots/host-runtime";
import { readBundledExtensions } from "../extensions/bundled";
import { makeComputeRerunTool } from "../extensions/compute-rerun-tool";
import { HarnessHost } from "../extensions/harness-host";
import { PiBotsStoreLoader } from "../extensions/pi-bots-store";
import { makeSandboxRunTool } from "../extensions/sandbox-run-tool";
import {
	createAgentSession,
	DefaultResourceLoader,
	parseFrontmatter,
	SessionManager,
	SettingsManager,
} from "../session-engine/sdk";
import { SessionService } from "../session-service";
import {
	activateAllowedDeferredTools,
	childExtensionOptions,
	MAX_DIRECT_CHILD_TOOLS,
} from "../tools/subagent/child-extensions";
import { childMcpExtensions, resolveChildMcpServers } from "../tools/subagent/child-mcp";

const HARNESS_AGENTS_DIR = resolve(import.meta.dirname, "../../../harness/agents");
const EXT_MODULES = resolve(import.meta.dirname, "../../../../extension-packages/node_modules");
const WORKSPACE_MODULES = resolve(import.meta.dirname, "../../../../node_modules");

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

function readAgentTools(botFile: string): string[] {
	const raw = readFileSync(join(HARNESS_AGENTS_DIR, botFile), "utf8");
	const { frontmatter } = parseFrontmatter<{ tools?: unknown }>(raw);
	return Array.isArray(frontmatter.tools)
		? frontmatter.tools.filter((t): t is string => typeof t === "string")
		: [];
}

function bundledDigests(): Record<string, string> {
	const entries: Record<string, string> = {};
	for (const file of ["main.md", "analysis.md", "review.md", "literature.md", "knowledge.md"]) {
		entries[file] = bundledDigest(readFileSync(join(HARNESS_AGENTS_DIR, file), "utf8"));
	}
	return entries;
}

function createMainTestService(cwd: string): SessionService {
	const service = new SessionService({
		defaultCwd: cwd,
		projectTrust: false,
		permissionGates: false,
		hostKeyProtector: {
			isEncryptionAvailable: () => true,
			encryptString: (text) => Buffer.from(text, "utf8"),
			decryptString: (buf) => buf.toString("utf8"),
		},
		bundledBots: { dir: HARNESS_AGENTS_DIR, digests: bundledDigests() },
		desktopIntegration: {
			appendSystemPrompt: [],
			additionalSkillPaths: [],
			// Prefer live workspace harness (matching HARNESS_AGENTS_DIR) over any staged copy in extension-packages.
			extensionPackageRoots: [WORKSPACE_MODULES, EXT_MODULES],
		},
	});
	service.harness.setTools([
		makeComputeRerunTool(
			{ getJob: async () => null, status: async () => ({}) as never, collect: async () => ({}) as never },
			{ resubmitJob: async () => ({ id: "j1" }) as never },
		),
		makeSandboxRunTool({ run: async () => ({}) as never }),
	]);
	return service;
}

function buildReviewDeliverResponses() {
	return [
		fauxAssistantMessage("ok"),
		fauxAssistantMessage(
			fauxToolCall("subagent", {
				bot: "review",
				playbook: "result-review",
				task: "Review analysis-results/run-1/report.md",
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(
			fauxToolCall("bot_report", {
				outcome: "succeeded",
				summary: "Verified analysis outputs and replay hashes.",
				verdict: "pass",
				evidence: [{ kind: "file", path: "analysis-results/run-1/report.md", note: "Checked report" }],
				reviewedFiles: ["analysis-results/run-1/report.md"],
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Review passed."),
		fauxAssistantMessage(
			fauxToolCall("deliver_files", {
				files: [
					{
						path: "analysis-results/run-1/report.md",
						title: "DE Report",
						description: "Differential expression summary",
					},
				],
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Delivered."),
	];
}

function buildToolSearchProbeResponses() {
	return [
		fauxAssistantMessage(
			[
				fauxToolCall("tool_search", { query: "subagent_control" }),
				fauxToolCall("tool_search", { query: "bot_send" }),
				fauxToolCall("tool_search", { query: "bot_reply" }),
				fauxToolCall("tool_search", { query: "bot_report" }),
				fauxToolCall("tool_search", { query: "set_status" }),
			],
			{ stopReason: "toolUse" },
		),
		...buildReviewDeliverResponses(),
	];
}

function assertMainDemotedTools(
	active: readonly string[],
	allTools: readonly { name: string; exposure?: string }[],
) {
	expect(allTools.find((t) => t.name === "compute_rerun")?.exposure).toBe("deferred");
	expect(allTools.find((t) => t.name === "compute_sandbox_run")?.exposure).toBe("deferred");
	for (const demoted of ["subagent_control", "bot_send", "bot_reply"]) {
		expect(active).not.toContain(demoted);
		expect(allTools.find((t) => t.name === demoted)?.exposure).toBe("deferred");
	}
	expect(active).not.toContain("bot_report");
	expect(allTools.find((t) => t.name === "bot_report")?.exposure).not.toBe("deferred");
	expect(allTools.some((t) => t.name === "set_status")).toBe(false);
}

it("main session turn 1 activates 16-20 tools (codemode, grep/find/ls; no set_status/compute_rerun), strips Pi docs, and completes review->deliver_files gate", async () => {
	vi.stubEnv("PI_CORE_TASK_WORKBENCH", "off");
	const cwd = makeTempDir("phase1-main-cwd-");
	const resultsDir = join(cwd, "analysis-results", "run-1");
	mkdirSync(resultsDir, { recursive: true });
	writeFileSync(join(resultsDir, "report.md"), "# Differential expression\np = 0.001\n");

	const faux = fauxProvider({ provider: "phase1-faux", tokensPerSecond: 0 });
	const service = createMainTestService(cwd);
	try {
		const runtime = await service.getModelRuntime();
		runtime.registerNativeProvider(faux.provider);
		vi.spyOn(runtime, "hasConfiguredAuth").mockReturnValue(true);

		const meta = await service.createSession({ cwd });
		const entry = service.registry.get(meta.sessionId);
		if (!entry) throw new Error("expected created session in registry");
		const session = entry.session;
		const active = session.getActiveToolNames();
		expect(active.length).toBeGreaterThanOrEqual(16);
		expect(active.length).toBeLessThanOrEqual(20);
		expect(active).toEqual(
			expect.arrayContaining([
				"codemode",
				"tool_search",
				"grep",
				"find",
				"ls",
				"capability_load",
				"deliver_files",
				"subagent",
			]),
		);
		expect(active).not.toContain("set_status");
		expect(active).not.toContain("task_status");
		expect(active).not.toContain("compute_rerun");
		expect(active).not.toContain("compute_sandbox_run");

		assertMainDemotedTools(active, session.getAllTools());

		await session.setModel(faux.getModel());
		faux.setResponses(buildToolSearchProbeResponses());
		await session.prompt("你好");
		const afterSearchActive = session.getActiveToolNames();
		expect(afterSearchActive).toEqual(expect.arrayContaining(["subagent_control", "bot_send", "bot_reply"]));
		expect(afterSearchActive).not.toContain("bot_report");
		expect(afterSearchActive).not.toContain("set_status");
		const sentSystem = JSON.stringify(session.messages.filter((m) => m.role === "system"));
		expect(sentSystem).not.toContain("Pi documentation (read only when the user asks");
		expect(sentSystem).not.toContain("<docs>");

		await session.prompt("请先让 review 审核 analysis-results/run-1/report.md 再交付");
		const toolResults = session.messages.filter((m) => m.role === "toolResult");
		const deliverResult = toolResults.find((m) => (m as { toolName?: string }).toolName === "deliver_files");
		expect(deliverResult, JSON.stringify(toolResults)).toBeDefined();
		expect((deliverResult as { isError?: boolean }).isError, JSON.stringify(deliverResult)).not.toBe(true);
	} finally {
		await service.dispose();
	}
});

async function openChildBotSession(botId: string, botFile: string) {
	const cwd = makeTempDir(`phase1-${botId}-cwd-`);
	const agentDir = makeTempDir(`phase1-${botId}-agent-`);
	const bundled = readBundledExtensions([WORKSPACE_MODULES, EXT_MODULES]);
	const tools = readAgentTools(botFile);
	const settingsManager = SettingsManager.inMemory();
	const childExt = childExtensionOptions({
		cwd,
		agentDir,
		settings: settingsManager,
		botId,
		tools,
		allow: [],
		bundled,
	});
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		eventBus: createEventBus(),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		...childExt,
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		tools,
		resourceLoader: loader,
		settingsManager,
		sessionManager: SessionManager.inMemory(cwd),
	});
	await session.bindExtensions({});
	activateAllowedDeferredTools(session, tools);
	return { session, tools };
}

it("analysis child bot loads full domain entries, caps turn-1 active tools <= 8, and defers heavy tools", async () => {
	const { session, tools } = await openChildBotSession("analysis", "analysis.md");
	try {
		expect(tools).toEqual(expect.arrayContaining(["bot_report", "subagent", "memory_save"]));
		expect(tools).not.toContain("set_status");
		const active = session.getActiveToolNames();
		expect(active.length).toBeLessThanOrEqual(MAX_DIRECT_CHILD_TOOLS);
		expect(active).toEqual(expect.arrayContaining(["read", "grep", "find", "write", "edit", "bash"]));
		expect(active).not.toContain("analysis_run");
		expect(active).not.toContain("set_status");
		const allTools = session.getAllTools();
		for (const deferredName of [
			"analysis_run",
			"evidence_capture",
			"bio_environment",
			"bio_env_registry",
			"ssh",
		]) {
			expect(allTools.find((t) => t.name === deferredName)?.exposure).toBe("deferred");
		}
	} finally {
		session.dispose();
	}
});

it("review child bot stays physically read-only and blocks all write/exec tools", async () => {
	const { session, tools } = await openChildBotSession("review", "review.md");
	try {
		expect(tools).toContain("bot_report");
		expect(tools).not.toContain("subagent");
		expect(tools).not.toContain("set_status");
		const active = session.getActiveToolNames();
		const allNames = session.getAllTools().map((t) => t.name);
		expect(active).toEqual(
			expect.arrayContaining([
				"evidence_validate_manifest",
				"evidence_validate_capsule",
				"evidence_validate_analysis_plan",
				"evidence_verify_replay",
				"read",
				"grep",
				"find",
				"ls",
			]),
		);
		expect(allNames).toContain("slide_inspect");
		for (const forbidden of [
			"write",
			"edit",
			"bash",
			"analysis_run",
			"evidence_capture",
			"subagent",
			"memory_save",
			"set_status",
			"slide_edit",
		]) {
			expect(allNames).not.toContain(forbidden);
			expect(active).not.toContain(forbidden);
		}
	} finally {
		session.dispose();
	}
});

it("child-mcp mounts only bot-declared mcpServers (default deferred) and mounts nothing when unassigned", async () => {
	const cwd = makeTempDir("phase1-mcp-cwd-");
	const agentDir = makeTempDir("phase1-mcp-agent-");
	const botMd = join(agentDir, "custom-lit.md");
	writeFileSync(
		botMd,
		`---\nid: custom-lit\nname: custom-lit\nmcpServers: ["biomcp"]\ntools: [read]\n---\nLit bot.\n`,
	);
	const resolved = await resolveChildMcpServers(
		{ botId: "custom-lit", canonicalCwd: cwd, sourcePath: botMd },
		{ projectTrusted: true },
	);
	expect(resolved).toEqual(["biomcp"]);
	expect(childMcpExtensions(resolved, agentDir).length).toBe(1);

	const unassigned = await resolveChildMcpServers(
		{ botId: "plain", canonicalCwd: cwd },
		{ projectTrusted: true },
	);
	expect(unassigned).toEqual([]);
	expect(childMcpExtensions(unassigned, agentDir)).toEqual([]);

	const reviewDenied = await resolveChildMcpServers(
		{ botId: "review", canonicalCwd: cwd, mcpServers: ["biomcp"], sourcePath: botMd },
		{ projectTrusted: true },
	);
	expect(reviewDenied).toEqual([]);

	const bundled = readBundledExtensions([WORKSPACE_MODULES, EXT_MODULES]);
	const bots = new BotHostRuntime({
		agentDir: () => agentDir,
		piBots: new PiBotsStoreLoader(() => bundled.find((p) => p.key === "pi-bots")),
	});
	const harness = new HarnessHost({
		agentDir: () => agentDir,
		keyProtector: () => undefined,
		roots: () => [WORKSPACE_MODULES, EXT_MODULES],
	});
	expect(harness.bundled().length).toBeGreaterThan(0);
	const none = await resolveChildMcpServers(
		{ botId: "nonexistent", canonicalCwd: cwd },
		{ bots, projectTrusted: false },
	);
	expect(none).toEqual([]);
});
