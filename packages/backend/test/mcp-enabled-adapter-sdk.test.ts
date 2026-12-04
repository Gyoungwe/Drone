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
import { createNativeMcpExtension, loadNativeMcpConfig, MCP_STATUS_EVENT } from "../src/mcp/native-extension";
import { McpService } from "../src/mcp/service";
import type { PermissionGate } from "../src/permissions/gate";
import { makeUiContext } from "../src/session/ui-context";

const FIXTURE = resolve(__dirname, "fixtures/mcp/echo-server.mjs");

describe("enabled-state as Pi 1.7 native MCP reads mcp.json", () => {
	it("honours enabled: false written by McpService and normalizes legacy disabled: true", async () => {
		await mkdir("/tmp/T778", { recursive: true });
		const dir = await realpath(await mkdtemp(join("/tmp/T778", "drone-mcp-native-enabled-")));
		try {
			await writeFile(join(dir, "mcp.json"), JSON.stringify({ mcpServers: { docs: { command: "node" } } }));
			const service = new McpService({ agentDir: dir, homeDir: dir });

			await service.setServerEnabled("docs", false);
			const offRaw = JSON.parse(await readFile(join(dir, "mcp.json"), "utf8")).mcpServers.docs;
			expect(offRaw.enabled).toBe(false);
			expect(
				loadNativeMcpConfig({ agentDir: dir, cwd: dir, projectTrusted: false }).loaded.servers[0]?.config
					.enabled,
			).toBe(false);

			await service.setServerEnabled("docs", true);
			const onRaw = JSON.parse(await readFile(join(dir, "mcp.json"), "utf8")).mcpServers.docs;
			expect(onRaw.enabled).toBeUndefined();
			expect(
				loadNativeMcpConfig({ agentDir: dir, cwd: dir, projectTrusted: false }).loaded.servers[0]?.config
					.enabled,
			).toBeUndefined();

			// Legacy `disabled: true` is normalized in memory as `enabled: false`.
			await writeFile(
				join(dir, "mcp.json"),
				JSON.stringify({ mcpServers: { legacy: { command: "node", disabled: true } } }),
			);
			expect(
				loadNativeMcpConfig({ agentDir: dir, cwd: dir, projectTrusted: false }).loaded.servers[0]?.config
					.enabled,
			).toBe(false);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("a server disabled through McpService is never started by native Pi MCP", async () => {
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
					},
				}),
			);
			await new McpService({ agentDir, homeDir }).setServerEnabled("off", false);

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
			await session.bindExtensions({
				mode: "rpc",
				uiContext: makeUiContext({ confirm: async () => false } as unknown as PermissionGate),
			});
			const deadline = Date.now() + 20_000;
			const ready = () => statuses.some((s) => s.servers.some((x) => x.name === "on" && x.toolCount === 1));
			while (Date.now() < deadline && !ready()) await new Promise((r) => setTimeout(r, 100));
			expect(ready(), JSON.stringify(statuses.at(-1))).toBe(true);
			const last = statuses.at(-1);
			const off = last?.servers.find((x) => x.name === "off");
			expect(off?.status, JSON.stringify(last)).toBe("disabled");
			expect(off?.toolCount).toBe(0);
			expect(statuses.some((s) => s.servers.some((x) => x.name === "off" && x.status !== "disabled"))).toBe(
				false,
			);
			expect(session.getAllTools().some((tool) => tool.name === "mcp__off__echo")).toBe(false);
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
