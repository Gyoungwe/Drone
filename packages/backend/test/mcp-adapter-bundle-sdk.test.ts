import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { MCP_RUNTIME_KIND, McpContract, type McpStatus, normalizeMcpStatus } from "@drone/shared";
import {
	createAgentSession,
	createToolSearchExtension,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { expect, it, vi } from "vitest";
import { createNativeMcpExtension, MCP_STATUS_EVENT } from "../src/mcp/native-extension";

const FIXTURE = resolve(__dirname, "fixtures/mcp/echo-server.mjs");

it("Pi 1.7 native MCP loads in an SDK session, connects a stdio server and reports status", async () => {
	expect(MCP_RUNTIME_KIND).toBe("pi-native");
	await mkdir("/tmp/T778", { recursive: true });
	const root = await realpath(await mkdtemp(join("/tmp/T778", "drone-mcp-native-sdk-")));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	vi.stubEnv("HOME", homeDir);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
	try {
		await Promise.all([
			mkdir(cwd, { recursive: true }),
			mkdir(agentDir, { recursive: true }),
			mkdir(homeDir, { recursive: true }),
		]);
		await writeFile(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: { echo: { command: process.execPath, args: [FIXTURE], exposure: "direct" } },
			}),
		);
		const statuses: McpStatus[] = [];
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
		expect(resourceLoader.getExtensions().errors).toEqual([]);
		const runtime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			modelsStorePath: join(agentDir, "models-cache.json"),
			allowModelNetwork: false,
			refreshOnCreate: false,
		});
		({ session } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager,
			resourceLoader,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
		}));
		await session.bindExtensions({});
		const deadline = Date.now() + 20_000;
		while (Date.now() < deadline && !statuses.some((s) => s.totalTools > 0)) {
			await new Promise((r) => setTimeout(r, 100));
		}
		const seen = statuses.find((s) => s.servers.some((x) => x.name === "echo" && x.toolCount === 1));
		expect(seen?.servers.find((x) => x.name === "echo")?.status, JSON.stringify(statuses.at(-1))).toBe(
			"connected",
		);
		const normalized = normalizeMcpStatus(statuses.at(-1));
		expect(Check(McpContract.methods.getStatus.result, normalized)).toBe(true);
		expect(normalized?.runtime).toBe("running");
		const tool = session.agent.state.tools.find((candidate) => candidate.name === "mcp__echo__echo");
		const result = await tool?.execute("call-1", { text: "hi" });
		expect(JSON.stringify(result?.content)).toContain("echo:hi");
	} finally {
		session?.dispose?.();
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }).catch((error) => {
			if (process.platform !== "win32") throw error;
		});
	}
}, 60_000);
