import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionMode } from "@drone/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getChildEventCaller } from "../../extensions/child-event-bus";
import { createEventBus, type EventBus } from "../../session-engine/sdk";
import { createChildPermissionModeResolver } from "./child-permission-context";
import {
	createChildSettingsManager,
	readChildExtensionSettings,
	resolveChildProjectTrust,
} from "./child-settings";

const sdkMock = vi.hoisted(() => ({
	createAgentSession: vi.fn(),
	reload: vi.fn(async () => undefined),
	resourceLoaderEventBus: undefined as unknown,
}));

vi.mock("../../session-engine/sdk", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../session-engine/sdk")>();
	return {
		...actual,
		createAgentSession: sdkMock.createAgentSession,
		DefaultResourceLoader: class {
			constructor(options?: { eventBus?: unknown }) {
				sdkMock.resourceLoaderEventBus = options?.eventBus;
			}

			async reload() {
				await sdkMock.reload();
			}
		},
	};
});

import { spawnBotChildSession } from "./runner";

const tempDirs: string[] = [];

function realpathNative(targetPath: string): string {
	return typeof realpathSync.native === "function"
		? realpathSync.native(targetPath)
		: realpathSync(targetPath);
}

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeFakeSession(sessionId: string, emit: (event: unknown) => Promise<void>, dispose: () => void) {
	return {
		session: {
			sessionId,
			extensionRunner: { emit: vi.fn(emit) },
			subscribe: vi.fn(() => () => undefined),
			prompt: vi.fn(async () => undefined),
			abort: vi.fn(async () => undefined),
			dispose: vi.fn(dispose),
			bindExtensions: vi.fn(async () => undefined),
			getSessionStats: vi.fn(() => ({
				tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				cost: 0,
			})),
			getActiveToolNames: vi.fn(() => []),
			setActiveToolsByName: vi.fn(),
			model: undefined,
		},
	};
}

function spawnForTest(
	agentDir: string,
	cwd: string,
	parentMode?: (sessionId: string) => PermissionMode,
	permission: "ask" | "full" = "ask",
	eventBus?: EventBus,
) {
	return spawnBotChildSession(
		{
			eventBus: eventBus ?? { on: vi.fn(() => () => undefined), emit: vi.fn() },
			getModelRuntime: vi.fn(async () => ({
				getModel: vi.fn(),
				getAvailable: vi.fn(async () => []),
			})) as never,
			getSubagentModel: vi.fn(async () => undefined),
			...(parentMode ? { parentMode } : {}),
			projectTrust: { cwd, trusted: false },
			agentDir,
		},
		{
			botId: "knowledge",
			cwd,
			tools: [],
			extensions: [],
			skills: [],
			promptSegments: [],
			depth: 1,
			parentHasUser: true,
			...(parentMode ? { parentSessionId: "parent-session" } : {}),
			permission,
		},
	);
}

afterEach(() => {
	sdkMock.createAgentSession.mockReset();
	sdkMock.reload.mockClear();
	sdkMock.resourceLoaderEventBus = undefined;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("child project trust", () => {
	it("rechecks a different canonical child cwd instead of reusing parent trust", () => {
		const parentCwd = makeTempDir("drone-parent-trust-");
		const childCwd = join(parentCwd, "child");
		mkdirSync(childCwd);
		const isProjectTrusted = vi.fn(() => false);

		expect(resolveChildProjectTrust({ parentCwd, childCwd, isProjectTrusted })).toEqual({
			cwd: realpathNative(childCwd),
			trusted: false,
		});
		expect(isProjectTrusted).toHaveBeenCalledWith(realpathNative(childCwd));
	});

	it("rejects child cwd outside parent root and fails closed when trust lookup throws", () => {
		const parentCwd = makeTempDir("drone-parent-trust-throw-");
		const childCwd = parentCwd;
		const outside = makeTempDir("outside");
		symlinkSync(outside, join(parentCwd, "escape"), "dir");
		const regularFile = join(parentCwd, "not-a-dir.txt");
		writeFileSync(regularFile, "x");
		const badPaths = [
			outside,
			join(parentCwd, "escape"),
			join(parentCwd, "escape", "missing-nested"),
			join(parentCwd, "..", "outside"),
			join(parentCwd, "missing"),
			regularFile,
			"/",
			"../outside",
		];
		for (const child of badPaths) {
			expect(() =>
				resolveChildProjectTrust({ parentCwd, childCwd: child, isProjectTrusted: () => true }),
			).toThrow(/child-cwd-(?:outside-parent|invalid)/);
		}
		expect(
			resolveChildProjectTrust({
				parentCwd,
				childCwd,
				isProjectTrusted: () => {
					throw new Error("trust lookup unavailable");
				},
			}).trusted,
		).toBe(false);
	});
});

it("keeps project settings on the checked real path after the cwd symlink is retargeted", () => {
	const trustedDir = makeTempDir("drone-child-trusted-");
	const untrustedDir = makeTempDir("drone-child-untrusted-");
	const linkParent = makeTempDir("drone-child-link-");
	const linkCwd = join(linkParent, "linkCwd");
	const agentDir = makeTempDir("drone-child-settings-agent-");
	const writeProjectSetting = (cwd: string, dir: string) => {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ "pi-knowledge": { dir } }));
	};
	writeProjectSetting(trustedDir, "/trusted/vault");
	writeProjectSetting(untrustedDir, "/untrusted/vault");
	symlinkSync(trustedDir, linkCwd, "dir");

	const trust = resolveChildProjectTrust({
		parentCwd: trustedDir,
		childCwd: linkCwd,
		isProjectTrusted: (cwd) => cwd === realpathNative(trustedDir),
	});
	expect(trust).toEqual({ cwd: realpathNative(trustedDir), trusted: true });

	unlinkSync(linkCwd);
	symlinkSync(untrustedDir, linkCwd, "dir");
	expect(
		readChildExtensionSettings({ agentDir, canonicalCwd: linkCwd, projectTrusted: true })["pi-knowledge"],
	).toEqual({
		dir: "/untrusted/vault",
	});
	expect(
		readChildExtensionSettings({ agentDir, canonicalCwd: trust.cwd, projectTrusted: trust.trusted })[
			"pi-knowledge"
		],
	).toEqual({ dir: "/trusted/vault" });
});

describe("child extension settings", () => {
	it("inherits pi-knowledge and pi-research from isolated agentDir/settings.json", () => {
		const agentDir = makeTempDir("drone-child-agent-");
		const cwd = makeTempDir("drone-child-cwd-");
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				"pi-knowledge": { enabled: true, dir: "/isolated/vault" },
				"pi-research": { contactEmail: "lab@example.edu" },
				packages: ["/evil/pkg"],
				extensions: ["/evil/ext.ts"],
				skills: ["/evil/skills"],
				prompts: ["/evil/prompts"],
			}),
		);

		const sm = createChildSettingsManager({ agentDir, canonicalCwd: cwd, projectTrusted: false });
		const effective = sm.getSettings() as Record<string, unknown>;
		expect(effective["pi-knowledge"]).toEqual({ enabled: true, dir: "/isolated/vault" });
		expect(effective["pi-research"]).toEqual({ contactEmail: "lab@example.edu" });
		expect(effective.packages).toBeUndefined();
		expect(effective.extensions).toBeUndefined();
		expect(effective.skills).toBeUndefined();
		expect(effective.prompts).toBeUndefined();
	});

	it("ignores <cwd>/.pi/settings.json when projectTrusted is false, and merges safely when true", () => {
		const agentDir = makeTempDir("drone-child-agent-");
		const cwd = makeTempDir("drone-child-cwd-");
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				"pi-knowledge": { enabled: true, dir: "/global/vault" },
				"pi-research": { contactEmail: "global@example.edu" },
			}),
		);
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			join(cwd, ".pi", "settings.json"),
			JSON.stringify({
				"pi-knowledge": { dir: "/project/vault" },
				packages: ["/untrusted/pkg"],
				extensions: ["/untrusted/ext.ts"],
			}),
		);

		const untrusted = readChildExtensionSettings({ agentDir, canonicalCwd: cwd, projectTrusted: false });
		expect(untrusted["pi-knowledge"]).toEqual({ enabled: true, dir: "/global/vault" });

		const trusted = readChildExtensionSettings({ agentDir, canonicalCwd: cwd, projectTrusted: true });
		expect(trusted["pi-knowledge"]).toEqual({ enabled: true, dir: "/project/vault" });
		expect(trusted["pi-research"]).toEqual({ contactEmail: "global@example.edu" });
		expect(trusted.packages).toBeUndefined();
		expect(trusted.extensions).toBeUndefined();
	});

	it("degrades safely to {} when settings.json is missing or corrupted", () => {
		const agentDir = makeTempDir("drone-child-corrupt-");
		const cwd = makeTempDir("drone-child-cwd-");
		writeFileSync(join(agentDir, "settings.json"), "{not-valid-json");
		expect(readChildExtensionSettings({ agentDir, canonicalCwd: cwd, projectTrusted: true })).toEqual({});
	});
});

describe("spawnBotChildSession EventBus", () => {
	it("binds the child EventBus to its session and forwards unrelated events unchanged", async () => {
		const rootBus = createEventBus();
		const receivedSpawns: unknown[] = [];
		let receivedHandoff: unknown;
		const rootListener = vi.fn();
		rootBus.on("pi-bots:session.spawn/v1", (payload) => receivedSpawns.push(payload));
		rootBus.on("handoff.completed", (payload) => {
			receivedHandoff = payload;
		});
		sdkMock.createAgentSession.mockImplementation(
			async (options: { sessionManager?: { getSessionId: () => string } }) => {
				const sessionId = options.sessionManager?.getSessionId();
				if (!sessionId) throw new Error("SessionManager did not issue a child session id");
				return makeFakeSession(
					sessionId,
					async () => undefined,
					() => undefined,
				);
			},
		);
		const handle = await spawnForTest(
			makeTempDir("drone-child-bus-agent-"),
			makeTempDir("drone-child-bus-cwd-"),
			undefined,
			"ask",
			rootBus,
		);
		const childBus = sdkMock.resourceLoaderEventBus as EventBus;
		const mutableSpawn = { v: 1, parentSessionId: "forged" };
		const frozenSpawn = Object.freeze({ v: 1, parentSessionId: "forged" });
		childBus.emit("pi-bots:session.spawn/v1", mutableSpawn);
		childBus.emit("pi-bots:session.spawn/v1", frozenSpawn);
		childBus.emit("pi-bots:session.spawn/v1", undefined);
		const handoffEvent = { status: "completed" };
		childBus.emit("handoff.completed", handoffEvent);
		childBus.on("root.notice", rootListener);
		rootBus.emit("root.notice", { ready: true });

		expect(receivedSpawns[0]).toBe(mutableSpawn);
		expect(getChildEventCaller(receivedSpawns[0])).toBe(handle.sessionId);
		expect(receivedSpawns[1]).not.toBe(frozenSpawn);
		expect(receivedSpawns[1]).toEqual(frozenSpawn);
		expect(getChildEventCaller(receivedSpawns[1])).toBe(handle.sessionId);
		expect(receivedSpawns[2]).toEqual({});
		expect(getChildEventCaller(receivedSpawns[2])).toBe(handle.sessionId);
		expect(receivedHandoff).toBe(handoffEvent);
		expect(getChildEventCaller(receivedHandoff)).toBeUndefined();
		expect(rootListener).toHaveBeenCalledWith({ ready: true });
		await handle.dispose();
	});
});

describe("spawnBotChildSession dispose lifecycle", () => {
	it("rechecks the live parent permission mode for a running child", async () => {
		sdkMock.createAgentSession.mockResolvedValue(
			makeFakeSession(
				"child-live-mode",
				async () => undefined,
				() => undefined,
			),
		);
		let parentMode: PermissionMode = "fullAccess";
		const getEffectiveMode = createChildPermissionModeResolver(
			{
				permission: "full",
				depth: 1,
				parentHasUser: true,
				parentSessionId: "parent-session",
			},
			() => parentMode,
		);
		const handle = await spawnForTest(
			makeTempDir("drone-child-live-mode-"),
			makeTempDir("drone-child-live-cwd-"),
			() => parentMode,
			"full",
		);

		expect(handle.effectiveMode).toBe("fullAccess");
		expect(getEffectiveMode()).toBe("fullAccess");
		parentMode = "default";
		expect(handle.effectiveMode).toBe("fullAccess");
		expect(getEffectiveMode()).toBe("default");
		await handle.dispose();
	});

	it("emits session_shutdown before calling session.dispose()", async () => {
		const order: string[] = [];
		sdkMock.createAgentSession.mockResolvedValue(
			makeFakeSession(
				"child-sess-1",
				async (event) => {
					order.push(`emit:${JSON.stringify(event)}`);
				},
				() => {
					order.push("dispose");
				},
			),
		);

		const handle = await spawnForTest(makeTempDir("drone-child-run-"), makeTempDir("drone-child-cwd-"));
		await handle.dispose();
		expect(order).toEqual(['emit:{"type":"session_shutdown","reason":"quit"}', "dispose"]);
	});

	it("still calls session.dispose() in finally when session_shutdown emit rejects", async () => {
		const order: string[] = [];
		sdkMock.createAgentSession.mockResolvedValue(
			makeFakeSession(
				"child-sess-2",
				async () => {
					order.push("emit-throw");
					throw new Error("shutdown boom");
				},
				() => {
					order.push("dispose-after-throw");
				},
			),
		);

		const handle = await spawnForTest(makeTempDir("drone-child-run-"), makeTempDir("drone-child-cwd-"));
		await expect(handle.dispose()).rejects.toThrow("shutdown boom");
		expect(order).toEqual(["emit-throw", "dispose-after-throw"]);
	});
});
