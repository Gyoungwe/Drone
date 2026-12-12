import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	createAgentSession,
	createToolSearchExtension,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { McpService } from "../src/mcp/service";
import { readSessionMcpConfig } from "../src/session-engine/mcp-config";
import { childMcpExtensions } from "../src/tools/subagent/child-mcp";

const FIXTURE = resolve(__dirname, "fixtures/mcp/echo-server.mjs");

describe("enabled-state as Pi 1.9 native MCP reads mcp.json", () => {
	it("honours enabled: false written by McpService", async () => {
		await mkdir("/tmp/T778", { recursive: true });
		const dir = await realpath(await mkdtemp(join("/tmp/T778", "drone-mcp-native-enabled-")));
		try {
			await writeFile(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { docs: { command: "node" } } }));
			const service = new McpService({ agentDir: dir, homeDir: dir });

			await service.setServerEnabled("docs", false);
			const offRaw = JSON.parse(await readFile(join(dir, "mcp.json"), "utf8")).mcpServers.docs;
			expect(offRaw.enabled).toBe(false);
			expect(readSessionMcpConfig(dir, dir, false).servers[0]?.config.enabled).toBe(false);

			await service.setServerEnabled("docs", true);
			const onRaw = JSON.parse(await readFile(join(dir, "mcp.json"), "utf8")).mcpServers.docs;
			expect(onRaw.enabled).toBeUndefined();
			expect(readSessionMcpConfig(dir, dir, false).servers[0]?.config.enabled).toBeUndefined();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("child-mcp excludes unassigned and disabled servers in a real SDK session", async () => {
		await mkdir("/tmp/T778", { recursive: true });
		const root = await realpath(await mkdtemp(join("/tmp/T778", "drone-mcp-enabled-sdk-")));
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
					mcpServers: {
						on: { command: process.execPath, args: [FIXTURE], exposure: "direct" },
						off: { command: process.execPath, args: [FIXTURE], exposure: "direct" },
						unassigned: { command: process.execPath, args: [FIXTURE], exposure: "direct" },
					},
				}),
			);
			await new McpService({ agentDir, homeDir }).setServerEnabled("off", false);

			const settingsManager = SettingsManager.create(cwd, agentDir);
			const resourceLoader = new DefaultResourceLoader({
				cwd,
				agentDir,
				settingsManager,
				noExtensions: true,
				extensionFactories: [createToolSearchExtension(), ...childMcpExtensions(["on", "off"], agentDir)],
			});
			await resourceLoader.reload();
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
			const notify = vi.fn();
			await session.bindExtensions({ mode: "rpc", uiContext: { notify } });
			await session.prompt("/mcp");
			expect(notify).toHaveBeenCalledWith(expect.stringContaining("disabled"), "info");
			expect(notify).not.toHaveBeenCalledWith(expect.stringContaining("unassigned"), "info");
			expect(session.getAllTools().some((tool) => tool.name === "mcp__off__echo")).toBe(false);
			expect(session.getAllTools().some((tool) => tool.name === "mcp__unassigned__echo")).toBe(false);
			const allowedTool = session.agent.state.tools.find((tool) => tool.name === "mcp__on__echo");
			const allowed = await allowedTool?.execute("call-on", { text: "hi" });
			expect(JSON.stringify(allowed?.content)).toContain("echo:hi");
		} finally {
			session?.dispose?.();
			vi.unstubAllEnvs();
			await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }).catch((error) => {
				if (process.platform !== "win32") throw error;
			});
		}
	}, 60_000);
});
