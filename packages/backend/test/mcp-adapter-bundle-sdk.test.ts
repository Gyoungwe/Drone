import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { MCP_RUNTIME_KIND } from "@drone/shared";
import {
	createAgentSession,
	createToolSearchExtension,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { builtinMcp } from "../src/session-engine/mcp-config";

const FIXTURE = resolve(__dirname, "fixtures/mcp/echo-server.mjs");

it("Pi 1.9 native MCP loads in an SDK session, connects a stdio server and reports status", async () => {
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
		await mkdir(join(cwd, ".pi"), { recursive: true });
		await writeFile(
			join(cwd, ".pi", "mcp.json"),
			JSON.stringify({
				mcpServers: { untrusted: { command: process.execPath, args: [FIXTURE] } },
			}),
		);
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			extensionFactories: [createToolSearchExtension(), builtinMcp],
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
		const notify = vi.fn();
		const setStatus = vi.fn();
		await session.bindExtensions({ mode: "rpc", uiContext: { notify, setStatus } });
		await session.prompt("/mcp");
		expect(setStatus).toHaveBeenCalledWith("mcp", "MCP 1/1");
		expect(session.getAllTools().some((tool) => tool.name.startsWith("mcp__untrusted__"))).toBe(false);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("connected"), "info");
		expect(resourceLoader.getExtensions().extensions.some((ext) => ext.path === "builtin:mcp")).toBe(true);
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
