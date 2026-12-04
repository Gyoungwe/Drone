import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { McpStatus } from "@drone/shared";
import {
	createAgentSession,
	createToolSearchExtension,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createNativeMcpExtension, MCP_STATUS_EVENT } from "../src/mcp/native-extension";
import { McpService } from "../src/mcp/service";

const FIXTURE = resolve(__dirname, "fixtures/mcp/echo-server.mjs");
const MCP_MARKER = "DRONE-MCP-001";

async function waitFor(
	statuses: readonly McpStatus[],
	predicate: (status: McpStatus) => boolean,
	timeoutMs = 20_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline && !statuses.some(predicate))
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
}

async function openMcpSession(input: { cwd: string; agentDir: string; statuses: McpStatus[] }) {
	const { cwd, agentDir, statuses } = input;
	const settingsManager = SettingsManager.create(cwd, agentDir);
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		extensionFactories: [
			createToolSearchExtension(),
			createNativeMcpExtension({ agentDir }),
			(pi) => {
				pi.events.on(MCP_STATUS_EVENT, (payload: unknown) => {
					statuses.push(payload as McpStatus);
				});
			},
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
	await session.bindExtensions({});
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

			const enabledStatuses: McpStatus[] = [];
			firstSession = await openMcpSession({ cwd, agentDir, statuses: enabledStatuses });
			await waitFor(enabledStatuses, (status) =>
				status.servers.some((server) => server.name === "echo_marker" && server.toolCount === 1),
			);
			const connected = enabledStatuses
				.flatMap((status) => status.servers)
				.find((server) => server.name === "echo_marker" && server.toolCount === 1);
			expect(connected?.status, JSON.stringify(enabledStatuses)).toBe("connected");
			const enabledTool = firstSession.agent.state.tools.find(
				(tool) => tool.name === "mcp__echo_marker__echo",
			);
			const enabledCall = await enabledTool?.execute("mcp-marker", { text: MCP_MARKER });
			expect(JSON.stringify(enabledCall?.content)).toContain(MCP_MARKER);

			firstSession.dispose();
			await new McpService({ agentDir, homeDir }).setServerEnabled("echo_marker", false);
			const disabledConfig = JSON.parse(await readFile(join(agentDir, "mcp.json"), "utf8"));
			expect(disabledConfig.mcpServers.echo_marker.enabled).toBe(false);

			const disabledStatuses: McpStatus[] = [];
			secondSession = await openMcpSession({ cwd, agentDir, statuses: disabledStatuses });
			await waitFor(disabledStatuses, (status) =>
				status.servers.some((server) => server.name === "echo_marker" && server.status === "disabled"),
			);
			const disabled = disabledStatuses
				.flatMap((status) => status.servers)
				.find((server) => server.name === "echo_marker");
			expect(disabled?.status, JSON.stringify(disabledStatuses)).toBe("disabled");
			expect(disabled?.toolCount).toBe(0);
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
