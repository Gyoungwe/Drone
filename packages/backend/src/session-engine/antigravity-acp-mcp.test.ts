import { resolve } from "node:path";
import type { Context, Message, Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAntigravityConnectionFactory } from "./antigravity-acp";
import { prepareAntigravityContext, resetAntigravityContextState } from "./antigravity-acp-context";
import { createPiJiti, resolveAntigravityPackageDir } from "./antigravity-local";

interface FakeInit {
	protocolVersion: number;
	agentInfo?: { name: string; version: string };
	agentCapabilities?: { mcpCapabilities?: { http?: boolean } };
}
interface AcpMcpServerLike {
	type: string;
	name: string;
	url: string;
	headers?: Array<{ name: string; value: string }>;
}
interface PromptPartLike {
	type: string;
	text?: string;
	resource?: { text?: string };
}
type BuildPromptPartsFn = (
	ctx: Context,
	fresh: boolean,
	unseenStart?: number,
) => { prompt: PromptPartLike[] };
type PlanToolProjectionFn = (tools: readonly Tool[]) => Array<{ name: string; reason: string }>;
interface AntigravityRuntimeCtor {
	new (
		factory?: (opts: { cwd: string; [key: string]: unknown }) => unknown,
		permissionMode?: string,
	): {
		stream: (
			model: unknown,
			ctx: Context,
			opts?: Record<string, unknown>,
		) => { stream: AsyncIterable<unknown> };
		snapshot: () => Promise<{
			processes: Array<{ mcpHttp: boolean; omittedTools: Array<{ name: string }> }>;
		}>;
		close: () => Promise<void>;
	};
}

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const TEST_MODEL = {
	id: "gemini-2.5-pro",
	name: "Gemini 2.5 Pro",
	api: "antigravity-acp",
	provider: "antigravity-acp",
	baseUrl: "",
	reasoning: false,
	input: ["text"],
	cost: ZERO_COST,
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

const makeAssistant = (
	content: Extract<Message, { role: "assistant" }>["content"],
	stopReason: "stop" | "toolUse",
	timestamp: number,
): Message => ({
	role: "assistant",
	content,
	api: "antigravity-acp",
	provider: "antigravity-acp",
	model: "gemini-2.5-pro",
	usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: ZERO_COST },
	stopReason,
	timestamp,
});

const userText = (text: string, timestamp: number): Message => ({
	role: "user",
	content: [{ type: "text", text }],
	timestamp,
});

const drain = async (stream: AsyncIterable<unknown>) => {
	for await (const _e of stream) {
		// drain
	}
};

async function loadUpstreamHelpers() {
	const pkgDir = resolveAntigravityPackageDir();
	const jiti = createPiJiti();
	const [r, c, b] = await Promise.all([
		jiti.import(resolve(pkgDir, "src/runtime.ts")) as Promise<{ AntigravityRuntime: AntigravityRuntimeCtor }>,
		jiti.import(resolve(pkgDir, "src/stream/context.ts")) as Promise<{
			buildPromptParts: BuildPromptPartsFn;
		}>,
		jiti.import(resolve(pkgDir, "src/mcp/bridge.ts")) as Promise<{
			planToolProjection: PlanToolProjectionFn;
		}>,
	]);
	return { ...r, ...c, ...b };
}

function makeFakeConnectionCtor(
	initResponse: FakeInit,
	onNewSession?: (servers: AcpMcpServerLike[]) => void,
) {
	return class FakeAcpConnection {
		readonly process = { alive: true, exited: new Promise<never>(() => undefined) };
		closed = false;
		private readonly state = {
			modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
			models: { currentModelId: "gemini-2.5-pro", availableModels: [{ modelId: "gemini-2.5-pro" }] },
		};
		initialize = async () => initResponse;
		newSession = async (_cwd: string, _signal?: AbortSignal, mcpServers: AcpMcpServerLike[] = []) => {
			onNewSession?.(mcpServers);
			return { sessionId: "acp-session-1", ...this.state };
		};
		getSessionState = () => this.state;
		setMode = async (_id: string, modeId: string) => {
			this.state.modes.currentModeId = modeId;
		};
		setModel = async (_id: string, modelId: string) => {
			this.state.models.currentModelId = modelId;
		};
		prompt = async () => ({
			stopReason: "end_turn",
			usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
		});
		cancel = async () => undefined;
		close = async () => {
			this.closed = true;
		};
	};
}

const SAMPLE_DRONE_TOOLS: Tool[] = [
	{
		name: "bot_dispatch",
		description: "Dispatch a task to a specialist bot",
		parameters: Type.Object(
			{
				bot: Type.String({ minLength: 1 }),
				task: Type.String({ minLength: 1 }),
				playbook: Type.Optional(Type.String()),
			},
			{ additionalProperties: false },
		),
	},
	{
		name: "bot_roster",
		description: "List available bots",
		parameters: Type.Object({}, { additionalProperties: false }),
	},
	{
		name: "capability_load",
		description: "Load domain skills and tools",
		parameters: Type.Object(
			{ domains: Type.Array(Type.String({ minLength: 1 })) },
			{ additionalProperties: false },
		),
	},
];

async function listBridgeTools(bridge: AcpMcpServerLike): Promise<string[]> {
	const auth = bridge.headers?.find((h) => h.name === "Authorization")?.value ?? "";
	const resp = await fetch(bridge.url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			authorization: auth,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
	});
	expect(resp.status).toBe(200);
	const text = await resp.text();
	const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
	const jsonText = text.startsWith("{") ? text : (dataLine?.slice(5).trim() ?? "{}");
	const parsed = JSON.parse(jsonText) as { result?: { tools?: Array<{ name: string }> } };
	return (parsed.result?.tools ?? []).map((t) => t.name);
}

function flattenPromptText(parts: readonly PromptPartLike[]): string {
	return parts
		.map((part) => (part.type === "text" ? (part.text ?? "") : (part.resource?.text ?? "")))
		.join("\n\n");
}

afterEach(() => {
	resetAntigravityContextState();
	vi.restoreAllMocks();
});

describe("native agy acp HTTP MCP capability fallback", () => {
	it("backfills mcpCapabilities.http on drone-cli and local-agy branches while preserving explicit opt-out and managed pass-through", async () => {
		const omittedInit: FakeInit = { protocolVersion: 1, agentCapabilities: {} };
		const optOutInit: FakeInit = {
			protocolVersion: 1,
			agentInfo: { name: "agy", version: "1.5.23" },
			agentCapabilities: { mcpCapabilities: { http: false } },
		};
		const baseDeps = {
			resolveLocalAgy: () => "/usr/local/bin/agy",
			hasDroneCliLogin: () => false,
			hasProfileToken: () => false,
			isInteractiveLogin: () => false,
		};
		const initHttp = async (
			init: FakeInit,
			overrides: Partial<Parameters<typeof createAntigravityConnectionFactory>[1]>,
		) => {
			const factory = createAntigravityConnectionFactory(makeFakeConnectionCtor(init), {
				...baseDeps,
				...overrides,
			});
			const conn = factory({ cwd: "/tmp" }) as { initialize: () => Promise<FakeInit> };
			return (await conn.initialize()).agentCapabilities?.mcpCapabilities?.http;
		};

		expect(await initHttp(omittedInit, { hasDroneCliLogin: () => true })).toBe(true);
		expect(await initHttp(omittedInit, {})).toBe(true);
		expect(await initHttp(optOutInit, { hasDroneCliLogin: () => true })).toBe(false);
		expect(
			await initHttp(omittedInit, {
				hasProfileToken: () => true,
				resolveManagedLaunch: () => ({ command: "node", args: ["agy_acp_server.par"], source: "managed" }),
			}),
		).toBeUndefined();
	});
});

describe("native agy acp PiMcpBridge integration", () => {
	it("omits Drone tools when raw connection leaves mcpCapabilities undefined", async () => {
		const { AntigravityRuntime } = await loadUpstreamHelpers();
		const context: Context = {
			systemPrompt: "You are Drone.",
			messages: [{ role: "user", content: "可以让bot来", timestamp: 1 }],
			tools: SAMPLE_DRONE_TOOLS,
		};
		const rawServers: AcpMcpServerLike[][] = [];
		const RawConn = makeFakeConnectionCtor({ protocolVersion: 1, agentCapabilities: {} }, (s) =>
			rawServers.push(s),
		);
		const rawRuntime = new AntigravityRuntime(() => new RawConn(), "default");
		try {
			await drain(rawRuntime.stream(TEST_MODEL, context, { sessionId: "raw-s1" }).stream);
			const snap = await rawRuntime.snapshot();
			expect(rawServers[0]).toEqual([]);
			expect(snap.processes[0]?.mcpHttp).toBe(false);
			expect(snap.processes[0]?.omittedTools.map((t) => t.name)).toContain("bot_dispatch");
		} finally {
			await rawRuntime.close();
		}
	});
});

describe("native agy acp PiMcpBridge live HTTP tools/list", () => {
	it("starts PiMcpBridge and serves pi_bot_dispatch and pi_bot_roster over HTTP MCP via connection factory", async () => {
		const { AntigravityRuntime } = await loadUpstreamHelpers();
		const context: Context = {
			systemPrompt: "You are Drone.",
			messages: [{ role: "user", content: "可以让bot来", timestamp: 1 }],
			tools: SAMPLE_DRONE_TOOLS,
		};
		const fixedServers: AcpMcpServerLike[][] = [];
		const listedTools: string[] = [];
		const FixedConn = makeFakeConnectionCtor({ protocolVersion: 1, agentCapabilities: {} }, (s) =>
			fixedServers.push(s),
		);
		const fixedFactory = createAntigravityConnectionFactory(FixedConn, {
			resolveLocalAgy: () => "/usr/local/bin/agy",
			hasDroneCliLogin: () => true,
			hasProfileToken: () => false,
			isInteractiveLogin: () => false,
		});
		const fixedRuntime = new AntigravityRuntime((opts) => {
			const conn = fixedFactory(opts) as {
				newSession: (cwd: string, signal?: AbortSignal, mcpServers?: AcpMcpServerLike[]) => Promise<unknown>;
			};
			const orig = conn.newSession.bind(conn);
			conn.newSession = async (cwd, signal, mcpServers = []) => {
				const res = await orig(cwd, signal, mcpServers);
				if (mcpServers[0]) listedTools.push(...(await listBridgeTools(mcpServers[0])));
				return res;
			};
			return conn;
		}, "default");
		try {
			await drain(fixedRuntime.stream(TEST_MODEL, context, { sessionId: "fixed-s1" }).stream);
			const snap = await fixedRuntime.snapshot();
			expect(snap.processes[0]?.mcpHttp).toBe(true);
			expect(snap.processes[0]?.omittedTools).toEqual([]);
			expect(fixedServers[0]?.[0]?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/u);
			expect(fixedServers[0]?.[0]?.headers?.[0]?.value).toMatch(/^Bearer /u);
			expect(listedTools).toEqual(
				expect.arrayContaining(["pi_bot_dispatch", "pi_bot_roster", "pi_capability_load"]),
			);
		} finally {
			await fixedRuntime.close();
		}
	});

	it("projects core Drone bot and harness tool schemas with zero omissions", async () => {
		const { planToolProjection } = await loadUpstreamHelpers();
		expect(planToolProjection(SAMPLE_DRONE_TOOLS)).toEqual([]);
	});
});

describe("warm ACP session context preparation", () => {
	it("merges trailing before_agent_start route hints into the real user request without demoting the user prompt", async () => {
		const { buildPromptParts } = await loadUpstreamHelpers();
		const turn1Raw: Context = {
			systemPrompt: "Base system prompt",
			messages: [userText("请帮我查一下这篇文献", 1), userText("Routing suggestion: literature bot.", 2)],
		};
		const p1 = prepareAntigravityContext(turn1Raw, "sess-route");
		expect(turn1Raw.messages).toHaveLength(2);
		expect(p1.messages).toHaveLength(1);
		const t1 = flattenPromptText(buildPromptParts(p1, true, 0).prompt);
		expect(t1).toContain("请帮我查一下这篇文献");
		expect(t1).toContain("Routing suggestion: literature bot.");
		expect(t1).not.toContain("# Prior conversation");

		const turn2Raw: Context = {
			systemPrompt: "Base system prompt",
			messages: [
				...turn1Raw.messages,
				makeAssistant([{ type: "text", text: "好的" }], "stop", 3),
				userText("可以让bot来", 4),
				userText("领域提示：literature-web", 5),
			],
		};
		const p2 = prepareAntigravityContext(turn2Raw, "sess-route");
		expect(p2.messages).toHaveLength(3);
		const t2 = flattenPromptText(buildPromptParts(p2, false, 2).prompt);
		expect(t2).toContain("可以让bot来");
		expect(t2).toContain("literature-web");
		expect(t2).not.toContain("Context added outside the warm Antigravity session");
	});
});

describe("warm ACP session systemPrompt sync", () => {
	it("syncs substantive systemPrompt changes on warm turns while preserving Turn 3 prefix fingerprints and parked tool continuations", async () => {
		const { buildPromptParts } = await loadUpstreamHelpers();
		const u1: Message = { role: "user", content: "Turn 1 question", timestamp: 1 };
		const a1 = makeAssistant([{ type: "text", text: "Turn 1 answer" }], "stop", 2);
		const u2: Message = { role: "user", content: "Turn 2 question", timestamp: 3 };
		const p1 = prepareAntigravityContext({ systemPrompt: "Rule A\n\nRule B", messages: [u1] }, "sess-sys");
		expect(p1.messages[0]).toEqual(u1);

		const p2 = prepareAntigravityContext(
			{ systemPrompt: "Rule A\n\nRule B\n\nNew Skill C unlocked", messages: [u1, a1, u2] },
			"sess-sys",
		);
		const t2 = flattenPromptText(buildPromptParts(p2, false, 2).prompt);
		expect(t2).toContain("Updated Pi session instructions");
		expect(t2).toContain("New Skill C unlocked");
		expect(t2).toContain("Turn 2 question");
		expect(t2).not.toContain("Rule A");

		const tc = makeAssistant(
			[{ type: "toolCall", id: "tc-1", name: "bot_roster", arguments: {} }],
			"toolUse",
			4,
		);
		const tr: Message = {
			role: "toolResult",
			toolCallId: "tc-1",
			toolName: "bot_roster",
			content: [{ type: "text", text: "[]" }],
			isError: false,
			timestamp: 5,
		};
		const p2Parked = prepareAntigravityContext(
			{
				systemPrompt: "Rule A\n\nRule B\n\nNew Skill C unlocked\n\nTransient",
				messages: [u1, a1, u2, tc, tr],
			},
			"sess-sys",
		);
		expect(p2Parked.messages.slice(0, 3)).toEqual(p2.messages);
		expect(p2Parked.messages[4]).toEqual(tr);

		const u3: Message = { role: "user", content: "Turn 3 question", timestamp: 6 };
		const p3 = prepareAntigravityContext(
			{ systemPrompt: "Rule A\n\nRule B\n\nNew Skill C unlocked", messages: [u1, a1, u2, a1, u3] },
			"sess-sys",
		);
		expect(p3.messages.slice(0, 3)).toEqual(p2.messages);
		expect(p3.messages[4]).toEqual(u3);
	});
});
