import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	createAgentSession,
	createMcpExtension,
	createToolSearchExtension,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { McpService } from "../src/mcp/service";

const FIXTURE = resolve(__dirname, "fixtures/mcp/echo-server.mjs");
const MCP_MARKER = "DRONE-MCP-001";

async function openMcpSession(cwd: string, agentDir: string) {
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		extensionFactories: [
			createToolSearchExtension(),
			{ name: "mcp", builtin: true, factory: createMcpExtension() },
		],
	});
	await resourceLoader.reload();
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(agentDir, "models-cache.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader,
		modelRuntime: runtime,
		sessionManager: SessionManager.inMemory(cwd),
	});
	const notify = vi.fn();
	await session.bindExtensions({ mode: "rpc", uiContext: { notify } });
	await session.prompt("/mcp");
	expect(notify).toHaveBeenCalledWith(expect.stringContaining("echo_marker"), "info");
	return session;
}

describe("remaining pluginization gates", () => {
	it("MCP-01 enables a real local marker call via native MCP, then becomes unavailable after disable and reload", async () => {
		await mkdir("/tmp/T778", { recursive: true });
		const root = await realpath(await mkdtemp(join("/tmp/T778", "drone-mcp-gate-")));
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		const homeDir = join(root, "home");
		vi.stubEnv("HOME", homeDir);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		let firstSession: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
		let secondSession: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
		try {
			await Promise.all([
				mkdir(cwd, { recursive: true }),
				mkdir(agentDir, { recursive: true }),
				mkdir(homeDir, { recursive: true }),
			]);
			await writeFile(
				join(agentDir, "mcp.json"),
				JSON.stringify({
					mcpServers: { echo_marker: { command: process.execPath, args: [FIXTURE], exposure: "direct" } },
				}),
			);

			firstSession = await openMcpSession(cwd, agentDir);
			const enabledTool = firstSession.agent.state.tools.find(
				(tool) => tool.name === "mcp__echo_marker__echo",
			);
			const enabledCall = await enabledTool?.execute("mcp-marker", { text: MCP_MARKER });
			expect(JSON.stringify(enabledCall?.content)).toContain(MCP_MARKER);

			firstSession.dispose();
			await new McpService({ agentDir, homeDir }).setServerEnabled("echo_marker", false);
			const disabledConfig = JSON.parse(await readFile(join(agentDir, "mcp.json"), "utf8"));
			expect(disabledConfig.mcpServers.echo_marker.enabled).toBe(false);

			secondSession = await openMcpSession(cwd, agentDir);
			expect(secondSession.getAllTools().some((tool) => tool.name === "mcp__echo_marker__echo")).toBe(false);
		} finally {
			firstSession?.dispose?.();
			secondSession?.dispose?.();
			vi.unstubAllEnvs();
			await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }).catch((error) => {
				if (process.platform !== "win32") throw error;
			});
		}
	}, 60_000);
});
