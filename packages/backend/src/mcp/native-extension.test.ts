import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { McpContract, type McpStatus } from "@drone/shared";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createAgentSession,
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "../session-engine/sdk";
import { createNativeMcpExtension, loadNativeMcpConfig, MCP_STATUS_EVENT } from "./native-extension";
import { createMcpPolicyExtension } from "./policy-extension";
import { McpService } from "./service";

const FIXTURE = resolve(__dirname, "../../test/fixtures/mcp/echo-server.mjs");
const roots: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) {
		await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => undefined);
	}
});

async function makeTempRoot(prefix: string): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), `drone-mcp-${prefix}`)));
	roots.push(dir);
	return dir;
}

describe("Pi 1.7 native MCP SDK exports and config loader", () => {
	it("re-exports createMcpExtension and createCodemodeExtension from session-engine/sdk", () => {
		expect(createMcpExtension).toBeTypeOf("function");
		expect(createCodemodeExtension).toBeTypeOf("function");
	});

	it("defaults exposure to deferred in memory, handles project trust, overrides and legacy fields", async () => {
		const root = await makeTempRoot("native-config-");
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(join(cwd, ".pi"), { recursive: true });
		const userRaw = {
			mcpServers: {
				echo: {
					command: "node",
					args: ["a.js"],
					blockedTools: ["danger"],
					toolExposure: { danger: "direct" },
				},
				legacyOff: { command: "node", args: ["b.js"], disabled: true },
				remote: { url: "https://example.test/mcp", transport: "http", httpTransport: "streamable-http" },
			},
		};
		await writeFile(join(agentDir, "mcp.json"), JSON.stringify(userRaw));
		await writeFile(
			join(cwd, ".pi", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					echo: { enabled: false },
					projectOnly: { command: "node", args: ["p.js"], exposure: "direct" },
				},
			}),
		);

		const untrusted = loadNativeMcpConfig({ agentDir, cwd, projectTrusted: false });
		expect(untrusted.blockedProjectServers).toEqual(["projectOnly"]);
		expect(untrusted.loaded.servers.map((s) => s.name)).toEqual(["echo", "legacyOff", "remote"]);
		expect(untrusted.loaded.servers.find((s) => s.name === "echo")?.config).toMatchObject({
			exposure: "deferred",
			toolExposure: { danger: "hidden" },
		});
		expect(untrusted.loaded.servers.find((s) => s.name === "legacyOff")?.config.enabled).toBe(false);
		expect(untrusted.loaded.servers.find((s) => s.name === "remote")?.config).toMatchObject({
			url: "https://example.test/mcp",
			exposure: "deferred",
		});

		const trusted = loadNativeMcpConfig({ agentDir, cwd, projectTrusted: true });
		expect(trusted.blockedProjectServers).toEqual([]);
		expect(trusted.loaded.servers.find((s) => s.name === "echo")?.config.enabled).toBe(false);
		expect(trusted.loaded.servers.find((s) => s.name === "echo")?.config.toolExposure).toMatchObject({
			danger: "hidden",
		});
		expect(trusted.loaded.servers.find((s) => s.name === "projectOnly")?.config.exposure).toBe("direct");
		// Disk file is untouched.
		expect(JSON.parse(await readFile(join(agentDir, "mcp.json"), "utf8"))).toEqual(userRaw);
	});
});

describe("loadNativeMcpConfig blockedTools override hardening", () => {
	it("keeps global blockedTools hidden even when a trusted project override sets toolExposure to direct", async () => {
		const root = await makeTempRoot("native-override-blocked-");
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(join(cwd, ".pi"), { recursive: true });
		await writeFile(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					vault: { command: "node", args: ["vault.js"], blockedTools: ["danger"] },
				},
			}),
		);
		await writeFile(
			join(cwd, ".pi", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					vault: { toolExposure: { danger: "direct", safe: "direct" } },
				},
			}),
		);
		const trusted = loadNativeMcpConfig({ agentDir, cwd, projectTrusted: true });
		expect(trusted.loaded.servers.find((s) => s.name === "vault")?.config.toolExposure).toEqual({
			danger: "hidden",
			safe: "direct",
		});
	});
});

describe("Pi 1.8 MCP exposure alias and protocol validation", () => {
	it("normalizes codemode-deferred to codemode and validates MCP 2026-07-28 protocol", async () => {
		const root = await makeTempRoot("native-pi18-");
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(join(cwd, ".pi"), { recursive: true });
		await writeFile(
			join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					legacy: {
						command: "node",
						args: ["legacy.js"],
						exposure: "codemode-deferred",
						toolExposure: { query: "codemode-deferred" },
					},
					modern: {
						url: "https://mcp.example.test/v2",
						protocol: "2026-07-28",
					},
					badProto: {
						url: "https://mcp.example.test/bad",
						protocol: "2024-11-05",
					},
				},
			}),
		);
		await writeFile(
			join(cwd, ".pi", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					modern: { exposure: "codemode-deferred", toolExposure: { ping: "codemode-deferred" } },
				},
			}),
		);

		const result = loadNativeMcpConfig({ agentDir, cwd, projectTrusted: true });
		const legacy = result.loaded.servers.find((s) => s.name === "legacy");
		expect(legacy?.config).toMatchObject({
			exposure: "codemode",
			toolExposure: { query: "codemode" },
		});
		const modern = result.loaded.servers.find((s) => s.name === "modern");
		expect(modern?.config).toMatchObject({
			protocol: "2026-07-28",
			exposure: "codemode",
			toolExposure: { ping: "codemode" },
		});
		expect(result.loaded.servers.find((s) => s.name === "badProto")).toBeUndefined();
		expect(result.loaded.errors.some((err) => err.includes("invalid protocol"))).toBe(true);
	});

	it("strips prototype-pollution keys and rejects invalid toolExposure values", async () => {
		const root = await makeTempRoot("native-proto-");
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(join(cwd, ".pi"), { recursive: true });
		await writeFile(
			join(agentDir, "mcp.json"),
			'{"mcpServers":{"safe":{"command":"node","args":["a.js"],"blockedTools":["__proto__","constructor","danger"],"toolExposure":{"__proto__":{"polluted":true},"constructor":"codemode-deferred","query":"codemode-deferred"}},"badTool":{"command":"node","args":["b.js"],"toolExposure":{"query":"invalid-mode"}}}}',
		);

		const result = loadNativeMcpConfig({ agentDir, cwd, projectTrusted: true });
		const safe = result.loaded.servers.find((s) => s.name === "safe");
		const toolExposure = safe?.config.toolExposure as Record<string, unknown> | undefined;
		expect(toolExposure).toEqual({ query: "codemode", danger: "hidden" });
		expect(Object.getPrototypeOf(toolExposure)).toBe(Object.prototype);
		expect((toolExposure as { polluted?: unknown } | undefined)?.polluted).toBeUndefined();
		expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
		expect(result.loaded.servers.find((s) => s.name === "badTool")).toBeUndefined();
		expect(result.loaded.errors.some((err) => err.includes("invalid toolExposure"))).toBe(true);
	});
});

describe("McpService project override merging", () => {
	it("McpService merges Pi native project override-only entries without losing global transport", async () => {
		const root = await makeTempRoot("service-override-");
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		await mkdir(agentDir, { recursive: true });
		await mkdir(join(cwd, ".pi"), { recursive: true });
		await writeFile(
			join(agentDir, "mcp.json"),
			JSON.stringify({ mcpServers: { docs: { command: "node", args: ["docs.js"] } } }),
		);
		await writeFile(
			join(cwd, ".pi", "mcp.json"),
			JSON.stringify({ mcpServers: { docs: { enabled: false } } }),
		);
		const config = await new McpService({ agentDir, homeDir: root }).getConfig(cwd);
		expect(config.servers).toEqual([
			{
				name: "docs",
				transport: "stdio",
				command: "node",
				disabled: true,
				scope: "project",
				sourcePath: join(cwd, ".pi", "mcp.json"),
			},
		]);
	});
});

async function startNativeMcpTestSession() {
	const root = await makeTempRoot("native-sdk-");
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	const homeDir = join(root, "home");
	vi.stubEnv("HOME", homeDir);
	vi.stubEnv("USERPROFILE", homeDir);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	await Promise.all([
		mkdir(cwd, { recursive: true }),
		mkdir(agentDir, { recursive: true }),
		mkdir(homeDir, { recursive: true }),
	]);
	await writeFile(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: {
				echo: { command: process.execPath, args: [FIXTURE] },
				off: { command: process.execPath, args: [FIXTURE], enabled: false },
			},
		}),
	);
	const statuses: McpStatus[] = [];
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		extensionFactories: [
			createToolSearchExtension(),
			createNativeMcpExtension({ agentDir }),
			createMcpPolicyExtension({ agentDir }),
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
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader,
		modelRuntime: runtime,
		sessionManager: SessionManager.inMemory(cwd),
	});
	return { session, statuses };
}

describe("Pi 1.7 native MCP end-to-end session parity", () => {
	it("connects stdio fixture, reports McpStatus, respects enabled:false and enforces blockedTools", async () => {
		const { session, statuses } = await startNativeMcpTestSession();
		try {
			await session.bindExtensions({});
			const deadline = Date.now() + 15_000;
			while (
				Date.now() < deadline &&
				!statuses.some((s) => s.servers.some((srv) => srv.name === "echo" && srv.status === "connected"))
			) {
				await new Promise((r) => setTimeout(r, 100));
			}
			const latest = statuses.at(-1);
			expect(latest, JSON.stringify(statuses)).toBeDefined();
			expect(Check(McpContract.methods.getStatus.result, latest)).toBe(true);
			expect(latest?.runtime).toBe("running");
			expect(latest?.servers.find((s) => s.name === "echo")).toMatchObject({
				status: "connected",
				toolCount: 1,
				disabled: false,
			});
			expect(latest?.servers.find((s) => s.name === "off")).toMatchObject({
				status: "disabled",
				toolCount: 0,
				disabled: true,
			});
			const allTools = session.getAllTools();
			expect(allTools.find((tool) => tool.name === "mcp__echo__echo")?.exposure).toBe("deferred");
			expect(allTools.some((tool) => tool.name.startsWith("mcp__off__"))).toBe(false);
		} finally {
			await session.dispose();
		}
	}, 30_000);
});
