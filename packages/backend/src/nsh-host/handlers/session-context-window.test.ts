import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionMessage } from "@drone/shared";
import { afterEach, expect, it, vi } from "vitest";
import type { NshHostContext, SessionDetail } from "../types";
import { resolveSessionContextUsage } from "./context-usage-map";
import { modelHandlers } from "./models";
import {
	readConfiguredContextWindow,
	readPersistedSessionModel,
	resolvePersistedSessionContextWindow,
} from "./session-context-window";
import { createSessionHandlers } from "./sessions";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function make241kMessages(): SessionMessage[] {
	return [
		{
			role: "user",
			text: "分析长上下文实验结果",
			thinking: "",
			tools: [],
			images: [],
			timestamp: 1,
			entryId: "u1",
		},
		{
			role: "assistant",
			text: "汇总完成。",
			thinking: "",
			tools: [],
			images: [],
			timestamp: 2,
			entryId: "a1",
			usage: { id: "r1", input: 120_000, output: 1_000, cacheRead: 120_000, cacheWrite: 0, cost: 0.2 },
		},
	];
}

function makeOfflineCtx(
	agentDir: string,
	sessionId: string,
	sessionFile: string,
	messages: SessionMessage[],
	listProviders?: () => Promise<unknown[]>,
) {
	const sessions = {
		listAllSessions: async () => [
			{
				sessionId,
				sessionFile,
				cwd: "/tmp/ws",
				name: "Offline Session",
				botId: "main",
				createdAt: 1,
				modifiedAt: 2,
				active: false,
				readOnly: false,
			},
		],
		listActiveSessionRuntime: () => [],
		listArchivedSessionIds: async () => [],
		peekSessionMessages: async () => messages,
		getSessionMessages: async () => messages,
		listPendingAsks: () => [],
		getContextUsage: vi.fn(async () => {
			throw new Error("should not wake offline session");
		}),
	} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>;

	const ctx: NshHostContext = {
		backend: {
			sessions,
			...(listProviders
				? {
						settings: { listProviders } as unknown as NonNullable<NshHostContext["backend"]["settings"]>,
					}
				: {}),
		},
		agentDir,
		defaultCwd: "/tmp/ws",
		workspaceRoots: new Set(["/tmp/ws"]),
		emitEvent: () => undefined,
	};
	return { ctx, sessions };
}

function makeConfigureModelFixture() {
	const setProviderModelOverride = vi.fn(async () => undefined);
	const setModel = vi.fn(async () => undefined);
	const ctx: NshHostContext = {
		backend: {
			settings: {
				listProviders: async () => [
					{
						id: "antigravity",
						name: "Google Antigravity",
						oauth: true,
						configured: true,
						models: [
							{
								id: "gemini-4-neon-high",
								name: "Gemini 4 Neon High",
								contextWindow: 1_000_000,
								imageInput: true,
							},
							{
								id: "claude-sonnet-4-6",
								name: "Claude Sonnet 4.6",
								contextWindow: 200_000,
								imageInput: true,
							},
						],
					},
				],
				setProviderModelOverride,
			} as unknown as NonNullable<NshHostContext["backend"]["settings"]>,
			models: {
				getPrefs: async () => ({
					hiddenProviders: ["antigravity"],
					hiddenModels: {},
					shownModels: ["antigravity/gemini-4-neon-high"],
					subagentModels: {},
				}),
			} as unknown as NonNullable<NshHostContext["backend"]["models"]>,
			sessions: {
				listActiveSessionRuntime: () => [
					{ sessionId: "s-match", streaming: false, compacting: false },
					{ sessionId: "s-legacy", streaming: false, compacting: false },
					{ sessionId: "s-other", streaming: false, compacting: false },
				],
				listAllSessions: async () => [
					{
						sessionId: "s-match",
						cwd: "/tmp",
						active: true,
						messageCount: 2,
						createdAt: 1,
						model: { provider: "antigravity", modelId: "gemini-4-neon-high" },
					},
					{
						sessionId: "s-legacy",
						cwd: "/tmp",
						active: true,
						messageCount: 1,
						createdAt: 1,
						model: { provider: "google-antigravity", modelId: "gemini-4-neon-high" },
					},
					{
						sessionId: "s-other",
						cwd: "/tmp",
						active: true,
						messageCount: 1,
						createdAt: 1,
						model: { provider: "antigravity", modelId: "claude-sonnet-4-6" },
					},
				],
				setModel,
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
		},
		agentDir: "/tmp/agent",
		defaultCwd: "/tmp",
		workspaceRoots: new Set(["/tmp"]),
		emitEvent: () => undefined,
	};
	return { ctx, setProviderModelOverride, setModel };
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("reads the last model_change from JSONL and normalizes legacy antigravity provider", async () => {
	const dir = makeTempDir("drone-scw-jsonl-");
	const file = join(dir, "session.jsonl");
	writeFileSync(
		file,
		[
			JSON.stringify({ type: "session", id: "s1" }),
			"{not valid json",
			JSON.stringify({ type: "model_change", provider: "openai", modelId: "gpt-5" }),
			JSON.stringify({
				type: "model_change",
				provider: "google-antigravity",
				modelId: "gemini-4-neon-high",
			}),
		].join("\n"),
		"utf8",
	);

	await expect(readPersistedSessionModel(file)).resolves.toEqual({
		provider: "antigravity",
		modelId: "gemini-4-neon-high",
	});
	await expect(readPersistedSessionModel(join(dir, "missing.jsonl"))).resolves.toBeNull();
});

it("prefers models.json modelOverrides over provider catalog and falls back cleanly", () => {
	const agentDir = makeTempDir("drone-scw-agent-");
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				antigravity: {
					modelOverrides: {
						"gemini-4-neon-high": { contextWindow: 1_000_000 },
						"invalid-model": { contextWindow: -5 },
					},
				},
				custom: { models: [{ id: "my-local", contextWindow: 512_000 }] },
			},
		}),
		"utf8",
	);

	const catalog = [
		{
			id: "antigravity",
			models: [
				{ id: "gemini-4-neon-high", contextWindow: 200_000 },
				{ id: "claude-sonnet-4-6", contextWindow: 256_000 },
			],
		},
	];

	expect(readConfiguredContextWindow(agentDir, "antigravity", "gemini-4-neon-high", catalog)).toBe(1_000_000);
	expect(readConfiguredContextWindow(agentDir, "google-antigravity", "gemini-4-neon-high", catalog)).toBe(
		1_000_000,
	);
	expect(readConfiguredContextWindow(agentDir, "custom", "my-local", catalog)).toBe(512_000);
	expect(readConfiguredContextWindow(agentDir, "antigravity", "claude-sonnet-4-6", catalog)).toBe(256_000);
	expect(readConfiguredContextWindow(agentDir, "antigravity", "invalid-model", catalog)).toBeUndefined();
	expect(readConfiguredContextWindow(agentDir, "antigravity", "unknown-model")).toBeUndefined();
});

it("resolves 1M contextWindow for persisted 241K session instead of truncating to 200K/200K", async () => {
	const agentDir = makeTempDir("drone-scw-offline-");
	const sessionFile = join(agentDir, "s-241k.jsonl");
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: { antigravity: { modelOverrides: { "gemini-4-neon-high": { contextWindow: 1_000_000 } } } },
		}),
		"utf8",
	);
	writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "model_change", provider: "antigravity", modelId: "gemini-4-neon-high" })}\n`,
		"utf8",
	);

	const { ctx, sessions } = makeOfflineCtx(agentDir, "s-241k", sessionFile, make241kMessages());
	const direct = await resolveSessionContextUsage(sessions, "s-241k", () =>
		resolvePersistedSessionContextWindow(ctx, "s-241k"),
	);
	expect(direct).toMatchObject({ maxTokens: 1_000_000, usedTokens: 241_000 });
	expect(direct.ratio).toBeCloseTo(0.241, 4);

	const handlers = createSessionHandlers(ctx);
	const detail = (await handlers["sessions.get"]?.("s-241k")) as SessionDetail;
	expect(detail.context).toMatchObject({ maxTokens: 1_000_000, usedTokens: 241_000 });
	expect(detail.context.ratio).toBeCloseTo(0.241, 4);

	const polled = (await handlers["sessions.contextUsage"]?.("s-241k")) as SessionDetail["context"];
	expect(polled).toMatchObject({ maxTokens: 1_000_000, usedTokens: 241_000 });
});

it("falls back to provider catalog contextWindow and defaults to 200K when unconfigured", async () => {
	const agentDir = makeTempDir("drone-scw-fallback-");
	const sessionFile = join(agentDir, "s-cat.jsonl");
	writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "model_change", provider: "antigravity", modelId: "gemini-4-neon-high" })}\n`,
		"utf8",
	);

	let catalogWindow: number | undefined = 1_000_000;
	const { ctx, sessions } = makeOfflineCtx(agentDir, "s-cat", sessionFile, [], async () => [
		{
			id: "antigravity",
			name: "Google Antigravity",
			configured: true,
			models: [{ id: "gemini-4-neon-high", name: "Gemini 4 Neon High", contextWindow: catalogWindow }],
		},
	]);

	const fromCatalog = await resolveSessionContextUsage(sessions, "s-cat", () =>
		resolvePersistedSessionContextWindow(ctx, "s-cat"),
	);
	expect(fromCatalog.maxTokens).toBe(1_000_000);

	catalogWindow = undefined;
	const fromDefault = await resolveSessionContextUsage(sessions, "s-cat", () =>
		resolvePersistedSessionContextWindow(ctx, "s-cat"),
	);
	expect(fromDefault.maxTokens).toBe(200_000);
});

it("refreshes matching active sessions when settings.configureModel updates contextWindow", async () => {
	const { ctx, setProviderModelOverride, setModel } = makeConfigureModelFixture();
	const handlers = modelHandlers(ctx);
	await handlers["settings.configureModel"]("antigravity/gemini-4-neon-high", { contextWindow: 1_000_000 });

	expect(setProviderModelOverride).toHaveBeenCalledWith({
		providerId: "antigravity",
		modelId: "gemini-4-neon-high",
		imageInput: undefined,
		contextWindow: 1_000_000,
	});
	expect(setModel).toHaveBeenCalledTimes(2);
	expect(setModel).toHaveBeenCalledWith("s-match", "antigravity", "gemini-4-neon-high");
	expect(setModel).toHaveBeenCalledWith("s-legacy", "antigravity", "gemini-4-neon-high");
});

it("applies resolved 1M contextWindow to stale active snapshots and recomputes breakdown ratios", async () => {
	const live = await resolveSessionContextUsage(
		{
			listActiveSessionRuntime: () => [{ sessionId: "s-stale" }],
			getContextUsage: async () => ({ tokens: 200_000, contextWindow: 200_000, percent: 100 }),
			getContextBreakdown: async () => ({
				contextWindow: 200_000,
				usedTokens: 200_000,
				estimatedTokens: 200_000,
				calibrated: false,
				categories: [
					{
						id: "system",
						tokens: 2_500,
						percent: 1.25,
						segments: [{ id: "sys-1", kind: "section", label: "System", tokens: 2_500 }],
					},
				],
			}),
		},
		"s-stale",
		async () => 1_000_000,
	);
	expect(live).toMatchObject({ usedTokens: 200_000, maxTokens: 1_000_000 });
	expect(live.ratio).toBeCloseTo(0.2, 4);
	expect(live.breakdown?.[0]?.ratio).toBeCloseTo(2_500 / 1_000_000, 6);
});

it("does not let defaultModel overwrite an active session's 1M contextWindow when model metadata is absent", async () => {
	const agentDir = makeTempDir("drone-scw-active-1m-");
	writeFileSync(
		join(agentDir, "drone-nsh-prefs.json"),
		JSON.stringify({ defaultModel: "antigravity/claude-sonnet-4-6" }),
		"utf8",
	);
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				antigravity: {
					modelOverrides: { "claude-sonnet-4-6": { contextWindow: 200_000 } },
				},
			},
		}),
		"utf8",
	);
	const ctx: NshHostContext = {
		backend: {
			sessions: {
				listAllSessions: async () => [{ sessionId: "s-live-1m", active: true }],
				listActiveSessionRuntime: () => [{ sessionId: "s-live-1m", streaming: false, compacting: false }],
			} as unknown as NonNullable<NshHostContext["backend"]["sessions"]>,
		},
		agentDir,
		defaultCwd: "/tmp/ws",
		workspaceRoots: new Set(["/tmp/ws"]),
		emitEvent: () => undefined,
	};
	await expect(resolvePersistedSessionContextWindow(ctx, "s-live-1m")).resolves.toBeUndefined();
});
