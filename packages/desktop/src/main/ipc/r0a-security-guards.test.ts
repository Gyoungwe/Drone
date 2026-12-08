import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	windows: new Set<unknown>(),
	bootstrapBioEnv: vi.fn(async () => ({ ok: true, startedAt: 1, completedAt: 2, steps: [] })),
	previewSkillUrl: vi.fn(async () => ({ url: "https://example.com/SKILL.md", skills: [] })),
	previewMcpManifest: vi.fn(async () => ({ url: "https://example.com/mcp.json", sha256: "a", servers: [] })),
	installMcpManifest: vi.fn(async () => ({ path: "/tmp/.mcp.json", cwd: null, servers: [] })),
}));

vi.mock("electron", () => ({
	app: {
		getName: () => "Drone",
		getVersion: () => "0.37.0",
		getPath: () => "/tmp",
		getLoginItemSettings: () => ({ wasOpenedAtLogin: false }),
		isPackaged: false,
		setBadgeCount: vi.fn(),
	},
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
			mocks.handlers.set(channel, handler),
		removeHandler: (channel: string) => mocks.handlers.delete(channel),
	},
	BrowserWindow: {
		fromWebContents: (sender: unknown) => (mocks.windows.has(sender) ? {} : null),
		getAllWindows: () => [],
	},
	ClipboardItem: class ClipboardItem {
		constructor(public readonly items: Record<string, unknown>) {}
	},
	clipboard: { clear: vi.fn(), write: vi.fn(async () => undefined), writeText: vi.fn(async () => undefined) },
	dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
	nativeImage: { createFromDataURL: vi.fn() },
	nativeTheme: { themeSource: "system" },
	shell: {
		openExternal: vi.fn(),
		openPath: vi.fn(async () => ""),
		showItemInFolder: vi.fn(),
		trashItem: vi.fn(),
	},
}));

vi.mock("@drone/backend", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@drone/backend")>();
	return {
		...actual,
		previewMcpManifest: mocks.previewMcpManifest,
		installMcpManifest: mocks.installMcpManifest,
	};
});

vi.mock("../updater", () => ({ checkForUpdates: vi.fn(), downloadUpdate: vi.fn(), installUpdate: vi.fn() }));
vi.mock("../host-env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../host-env")>();
	return { ...actual, bootstrapBioEnv: mocks.bootstrapBioEnv };
});
vi.mock("../skill-repository-sources", () => ({ previewSkillUrl: mocks.previewSkillUrl }));

import {
	AppContract,
	BackgroundJobsContract,
	channelOf,
	DecisionModelContract,
	ExtensionCredentialsContract,
	McpContract,
	PackagesContract,
	PermissionsContract,
	ResourceBriefsContract,
	SessionsContract,
	SubagentsContract,
} from "@drone/shared";
import { registerAppIpc } from "./app";
import { registerBackgroundJobsIpc } from "./background-jobs";
import { createMobileCallerEvent } from "./caller-guard";
import { registerDecisionModelIpc } from "./decision-model";
import { registerExtensionCredentialsIpc } from "./extension-credentials";
import { registerMcpIpc } from "./mcp";
import { registerPackagesIpc } from "./packages";
import { registerPermissionSettingsIpc } from "./permissions";
import { registerResourceBriefsIpc } from "./resource-briefs";
import { registerSessionsIpc } from "./sessions";
import { registerSubagentsIpc } from "./subagents";

function makeEvents(id = 1) {
	const mainFrame = {};
	const sender = { id, mainFrame };
	mocks.windows.add(sender);
	return {
		main: { sender, senderFrame: mainFrame },
		subframe: { sender, senderFrame: {} },
		mobile: createMobileCallerEvent(1),
	};
}

function getHandler(channel: string) {
	const handler = mocks.handlers.get(channel);
	if (!handler) throw new Error(`Missing handler for ${channel}`);
	return handler;
}

async function assertSubframeBlocked(
	event: unknown,
	cases: ReadonlyArray<readonly [string, readonly unknown[]]>,
) {
	for (const [channel, args] of cases) {
		await expect(
			getHandler(channel)(event, ...args),
			`expected ${channel} to reject subframe`,
		).rejects.toThrow(/main frame/);
	}
}

describe("R0a IPC main-frame guards across 7 domains", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
		mocks.bootstrapBioEnv.mockClear();
		mocks.previewSkillUrl.mockClear();
	});

	it("guards permissions mutations against non-main frames while allowing main frame and mobile caller", async () => {
		const respondAsk = vi.fn(() => true);
		const respondApproval = vi.fn();
		const setMode = vi.fn(async () => undefined);
		const noop = vi.fn(async () => undefined);
		registerPermissionSettingsIpc({
			sessions: {
				respondAsk,
				setSessionPermissionMode: setMode,
				getSessionPermissionMode: vi.fn(() => "default"),
				getContextManagerConfig: noop,
				setContextManagerMode: noop,
				getChannelWatchConfig: noop,
				setChannelWatchEnabled: noop,
				respondTrust: noop,
				getProjectTrust: noop,
				reviewProjectTrust: noop,
				listProjectAllowed: noop,
				revokeProjectAllowed: noop,
			},
			permissions: {
				getConfig: vi.fn(() => ({ enabled: true })),
			},
			approvals: {
				respond: respondApproval,
			},
		} as never);
		const { main, subframe, mobile } = makeEvents(42);
		await assertSubframeBlocked(subframe, [
			[channelOf(PermissionsContract, "setMode"), ["s1", "fullAccess"]],
			[channelOf(PermissionsContract, "respondPermission"), ["req-1", "allow"]],
			[channelOf(PermissionsContract, "respondAsk"), ["ask-1", { kind: "cancel" }]],
			[channelOf(PermissionsContract, "respondTrust"), ["trust-1", 0]],
			[channelOf(PermissionsContract, "trustReview"), ["/proj"]],
			[channelOf(PermissionsContract, "allowedRevoke"), ["/proj", "bash:*"]],
		]);
		expect(setMode).not.toHaveBeenCalled();
		expect(respondAsk).not.toHaveBeenCalled();
		expect(respondApproval).not.toHaveBeenCalled();

		await expect(
			getHandler(channelOf(PermissionsContract, "setMode"))(main, "s1", "default"),
		).resolves.toBeUndefined();
		await expect(
			getHandler(channelOf(PermissionsContract, "respondAsk"))(mobile, "ask-1", { kind: "cancel" }),
		).resolves.toBe(true);
	});
});

const DM_VIEW = {
	enabled: false,
	points: {
		catalogClassify: true,
		turnRouting: true,
		routineScreening: true,
		recallGate: true,
		recallRerank: true,
		memoryWriteGate: true,
	},
	apiKeySet: false,
	corpusCaptureEnabled: false,
};

describe("R0a IPC main-frame guards: credentials and decision-model", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
	});

	it("guards extension-credentials and decision-model mutations against non-main frames", async () => {
		const status = { zotero: { configured: false }, webdav: [] };
		const saveZotero = vi.fn(async () => undefined);
		registerExtensionCredentialsIpc({
			extensionCredentials: {
				status: vi.fn(async () => status),
				saveZotero,
				saveWebdav: vi.fn(),
				clearWebdav: vi.fn(),
			} as never,
			zotero: { getStatus: vi.fn(async () => ({ configured: false })) } as never,
		});
		const setApiKey = vi.fn(async () => ({ ...DM_VIEW, apiKeySet: true }));
		const exportCorpus = vi.fn();
		const clearCorpus = vi.fn();
		const resolveDecisionOutcome = vi.fn(async () => true);
		registerDecisionModelIpc({
			decisionModel: {
				getSettings: vi.fn(async () => DM_VIEW),
				saveSettings: vi.fn(),
				setApiKey,
				clearApiKey: vi.fn(),
				testConnection: vi.fn(),
				getCorpusStats: vi.fn(),
				exportCorpus,
				clearCorpus,
			} as never,
			decisionFeedback: { listPendingMemoryProposals: vi.fn(() => []), resolveDecisionOutcome },
		});

		const { main, subframe } = makeEvents();
		await assertSubframeBlocked(subframe, [
			[channelOf(ExtensionCredentialsContract, "saveZotero"), [{ apiKey: "k", userId: "1" }]],
			[
				channelOf(ExtensionCredentialsContract, "saveWebdav"),
				[{ endpoint: "https://dav.example", username: "u", password: "p" }],
			],
			[channelOf(ExtensionCredentialsContract, "clearWebdav"), ["https://dav.example"]],
			[channelOf(DecisionModelContract, "saveDecisionModelSettings"), [{ enabled: true }]],
			[channelOf(DecisionModelContract, "setDecisionModelApiKey"), ["sk"]],
			[channelOf(DecisionModelContract, "clearDecisionModelApiKey"), []],
			[channelOf(DecisionModelContract, "testDecisionModelConnection"), []],
			[channelOf(DecisionModelContract, "exportDecisionCorpus"), ["all"]],
			[channelOf(DecisionModelContract, "clearDecisionCorpus"), []],
			[
				channelOf(DecisionModelContract, "resolveDecisionOutcome"),
				[{ question: "memory-write-gate.v1", traceId: "trace-1", userAction: "accepted" }],
			],
			[channelOf(DecisionModelContract, "installLocalLayaModel"), []],
			[channelOf(DecisionModelContract, "cancelLocalLayaInstall"), []],
			[channelOf(DecisionModelContract, "uninstallLocalLayaModel"), []],
			[channelOf(DecisionModelContract, "importLocalLayaModel"), ["/tmp/model"]],
		]);
		for (const fn of [saveZotero, setApiKey, exportCorpus, clearCorpus, resolveDecisionOutcome])
			expect(fn).not.toHaveBeenCalled();
		const res = await getHandler(channelOf(DecisionModelContract, "setDecisionModelApiKey"))(main, "sk");
		expect(res).toEqual({ ...DM_VIEW, apiKeySet: true });
	});
});

describe("R0a IPC main-frame guards: sessions, subagents, background-jobs, resource-briefs", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
	});

	it("guards sessions, subagents, background-jobs, and resource-briefs mutations against non-main frames", async () => {
		const sessionMethods: Record<string, unknown> = {};
		for (const method of Object.keys(SessionsContract.methods))
			sessionMethods[method] = vi.fn(async () => undefined);
		sessionMethods.prompt = vi.fn(async () => ({ kind: "agent" }));
		sessionMethods.listSessions = vi.fn(async () => []);
		registerSessionsIpc(sessionMethods as never);

		const dispatch = vi.fn(async () => ({ dispatchId: "d1", runs: [] }));
		registerSubagentsIpc({
			sessions: {},
			subagents: {
				listSession: vi.fn(),
				dispatch,
				abort: vi.fn(),
				listRuns: vi.fn(),
				listAvailable: vi.fn(),
			},
		} as never);
		const bgStatus = {
			enabled: false,
			dailyTokenLimit: 100,
			usedTokens: 0,
			exhausted: false,
			unknownUsage: false,
		};
		const setEnabled = vi.fn(async () => ({ ...bgStatus, enabled: true }));
		registerBackgroundJobsIpc({
			backgroundJobs: {
				getStatus: vi.fn(async () => bgStatus),
				setEnabled,
				setDailyTokenLimit: vi.fn(),
			} as never,
		});
		const generate = vi.fn(async () => ({ status: "unavailable" as const }));
		registerResourceBriefsIpc(
			{ sessionEngine: {}, models: {} } as never,
			{ get: vi.fn(async () => ({})), generate, set: vi.fn() } as never,
		);

		const { main, subframe, mobile } = makeEvents();
		await assertSubframeBlocked(subframe, [
			[channelOf(SessionsContract, "prompt"), ["s1", "hi"]],
			[channelOf(SessionsContract, "deleteSession"), ["s1"]],
			[channelOf(SubagentsContract, "dispatch"), ["s1", { tasks: [{ agent: "a", task: "t" }] }]],
			[channelOf(SubagentsContract, "abort"), ["r1"]],
			[channelOf(BackgroundJobsContract, "setBackgroundJobsEnabled"), ["/proj", true]],
			[channelOf(ResourceBriefsContract, "generateResourceBriefs"), [[]]],
			[channelOf(ResourceBriefsContract, "setResourceBrief"), ["skill:a", "简介"]],
		]);
		expect(dispatch).not.toHaveBeenCalled();
		expect(setEnabled).not.toHaveBeenCalled();
		expect(generate).not.toHaveBeenCalled();

		await expect(getHandler(channelOf(SessionsContract, "listSessions"))(subframe)).resolves.toEqual([]);
		await expect(getHandler(channelOf(SessionsContract, "prompt"))(mobile, "s1", "hi")).resolves.toEqual({
			kind: "agent",
		});
		await expect(
			getHandler(channelOf(BackgroundJobsContract, "setBackgroundJobsEnabled"))(main, "/proj", true),
		).resolves.toMatchObject({ enabled: true });
	});
});

describe("R0a tightened MUTATIONS sets for packages, mcp, and app", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
		mocks.bootstrapBioEnv.mockClear();
		mocks.previewSkillUrl.mockClear();
	});

	it("blocks non-main frames on newly added packages, mcp, and app mutation channels", async () => {
		registerPackagesIpc({
			packages: {
				searchPackages: vi.fn(),
				installPackage: vi.fn(),
				updatePackage: vi.fn(),
				rollbackPackage: vi.fn(),
				removePackage: vi.fn(),
				listConfiguredPackages: vi.fn(),
				previewPluginSource: vi.fn(),
				installPluginSource: vi.fn(),
				listPluginSources: vi.fn(),
			},
		} as never);
		registerMcpIpc({
			sessions: {},
			mcp: {
				getStatus: vi.fn(),
				getConfig: vi.fn(async () => ({ path: "/tmp/.mcp.json", cwd: null, servers: [] })),
				setServerEnabled: vi.fn(),
				addPreset: vi.fn(),
				removeServer: vi.fn(),
				removeUserSkill: vi.fn(),
			},
		} as never);
		registerAppIpc();

		const { subframe } = makeEvents();
		await assertSubframeBlocked(subframe, [
			[channelOf(PackagesContract, "installPackage"), ["pkg"]],
			[channelOf(PackagesContract, "updatePackage"), ["pkg"]],
			[channelOf(PackagesContract, "rollbackPackage"), ["pkg", "1.0.0"]],
			[channelOf(PackagesContract, "removePackage"), ["npm:pkg", "user"]],
			[channelOf(PackagesContract, "previewPluginSource"), [{ kind: "local", path: "/tmp" }]],
			[channelOf(PackagesContract, "installPluginSource"), [{ kind: "local", path: "/tmp" }, "sha"]],
			[channelOf(McpContract, "addFromManifest"), ["https://example.com/mcp.json", "sha"]],
			[channelOf(McpContract, "addPreset"), ["pubmed"]],
			[channelOf(McpContract, "setServerEnabled"), ["docs", true]],
			[channelOf(McpContract, "openConfig"), [undefined]],
			[channelOf(McpContract, "previewManifest"), ["https://example.com/mcp.json"]],
			[channelOf(AppContract, "bootstrapBioEnv"), [{ mode: "auto" }]],
			[channelOf(AppContract, "previewSkillUrl"), ["https://example.com/SKILL.md"]],
		]);
		expect(mocks.bootstrapBioEnv).not.toHaveBeenCalled();
		expect(mocks.previewSkillUrl).not.toHaveBeenCalled();
	});
});
