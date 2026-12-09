import { resolve } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { createAntigravityConnectionFactory } from "./antigravity-acp";
import { enableNativeAgyYoloModeCompat } from "./antigravity-acp-native-compat";
import { createPiJiti, resolveAntigravityPackageDir } from "./antigravity-local";

interface RuntimeLike {
	stream: (
		model: unknown,
		ctx: Context,
		opts?: Record<string, unknown>,
	) => { stream: AsyncIterable<{ type?: string; error?: unknown }> };
	snapshot: () => Promise<{
		permissionMode: string;
		processes: Array<{ confirmedPermissionMode: string; confirmedAcpModeId: string }>;
	}>;
	close: () => Promise<void>;
}

interface AntigravityRuntimeCtor {
	new (
		factory?: (opts: { cwd: string; [key: string]: unknown }) => unknown,
		permissionMode?: string,
	): RuntimeLike;
}

type ConfirmsModeFn = (state: unknown, policy: string, modeId: string) => boolean;
type FakeModeKind = "legacy" | "configOptions" | "groupedConfigOptions" | "nativeYolo";

const TEST_MODEL = {
	id: "gemini-2.5-pro",
	name: "Gemini 2.5 Pro",
	api: "antigravity-acp",
	provider: "antigravity-acp",
	baseUrl: "",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

const TEST_CONTEXT: Context = {
	systemPrompt: "You are Drone.",
	messages: [{ role: "user", content: "Hello", timestamp: 1 }],
	tools: [],
};

const BASE_MODELS = {
	currentModelId: "gemini-2.5-pro",
	availableModels: [{ modelId: "gemini-2.5-pro" }],
};

async function loadUpstream() {
	const pkgDir = resolveAntigravityPackageDir();
	const jiti = createPiJiti();
	const [runtimeMod, permMod] = await Promise.all([
		jiti.import(resolve(pkgDir, "src/runtime.ts")) as Promise<{ AntigravityRuntime: AntigravityRuntimeCtor }>,
		jiti.import(resolve(pkgDir, "src/acp/permission-policy.ts")) as Promise<{
			confirmsPermissionMode: ConfirmsModeFn;
		}>,
	]);
	return { ...runtimeMod, ...permMod };
}

async function drainAndAssertOk(stream: AsyncIterable<{ type?: string; error?: unknown }>) {
	for await (const event of stream) {
		if (event.type === "error") {
			throw event.error instanceof Error ? event.error : new Error(String(event.error));
		}
	}
}

function buildFakeState(kind: FakeModeKind): Record<string, unknown> {
	if (kind === "legacy") {
		return {
			modes: {
				currentModeId: "default",
				availableModes: [
					{ id: "default", name: "Default" },
					{ id: "auto_edit", name: "Auto Edit" },
				],
			},
			models: { ...BASE_MODELS },
		};
	}
	if (kind === "configOptions") {
		return {
			configOptions: [
				{
					id: "mode",
					name: "Mode",
					category: "mode",
					type: "select",
					currentValue: "default",
					options: [
						{ value: "default", name: "Default" },
						{ value: "auto_edit", name: "Auto Edit" },
					],
				},
			],
			models: { ...BASE_MODELS },
		};
	}
	if (kind === "groupedConfigOptions") {
		return {
			configOptions: [
				{
					id: "mode",
					name: "Mode",
					category: "mode",
					type: "select",
					currentValue: "default",
					options: [
						{
							group: "standard",
							name: "Standard",
							options: [
								{ value: "default", name: "Default" },
								{ value: "auto_edit", name: "Auto Edit" },
							],
						},
					],
				},
			],
			models: { ...BASE_MODELS },
		};
	}
	return {
		modes: {
			currentModeId: "default",
			availableModes: [
				{ id: "default", name: "Default" },
				{ id: "yolo", name: "YOLO" },
			],
		},
		models: { ...BASE_MODELS },
	};
}

function makeFakeNativeConnCtor(kind: FakeModeKind, setModeCalls?: string[]) {
	return class FakeNativeConn {
		readonly process = { alive: true, exited: new Promise<never>(() => undefined) };
		readonly state = buildFakeState(kind);
		initialize = async () => ({ protocolVersion: 1, agentCapabilities: {} });
		newSession = async (_cwd?: string) => ({ sessionId: "acp-s1", ...this.state });
		loadSession = async (_sessionId: string) => ({ ...this.state });
		resumeSession = async (_sessionId: string) => ({ ...this.state });
		getSessionState = (_sessionId: string) => this.state;
		setMode = async (_id: string, modeId: string) => {
			setModeCalls?.push(modeId);
			const modes = this.state.modes as { currentModeId: string } | undefined;
			if (modes) modes.currentModeId = modeId;
			const opts = this.state.configOptions as Array<{ category?: string; currentValue: string }> | undefined;
			const modeOpt = opts?.find((o) => o.category === "mode");
			if (modeOpt) modeOpt.currentValue = modeId;
		};
		setModel = async () => undefined;
		prompt = async () => ({
			stopReason: "end_turn",
			usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 },
		});
		cancel = async () => undefined;
		close = async () => undefined;
	};
}

describe("native agy acp yolo mode compatibility with AntigravityRuntime", () => {
	it("bridges legacy modes without yolo so AntigravityRuntime runs in yolo mode end-to-end", async () => {
		const { AntigravityRuntime } = await loadUpstream();
		const setModeCalls: string[] = [];
		const factory = createAntigravityConnectionFactory(makeFakeNativeConnCtor("legacy", setModeCalls), {
			resolveLocalAgy: () => "/usr/local/bin/agy",
			hasDroneCliLogin: () => true,
			hasProfileToken: () => false,
			isInteractiveLogin: () => false,
		});
		const runtime = new AntigravityRuntime((opts) => factory(opts), "yolo");
		try {
			await drainAndAssertOk(runtime.stream(TEST_MODEL, TEST_CONTEXT, { sessionId: "s-legacy" }).stream);
			const snap = await runtime.snapshot();
			expect(snap.permissionMode).toBe("yolo");
			expect(snap.processes[0]?.confirmedPermissionMode).toBe("yolo");
			expect(snap.processes[0]?.confirmedAcpModeId).toBe("yolo");
			expect(setModeCalls).toEqual([]);
		} finally {
			await runtime.close();
		}
	});

	it("bridges flat and grouped configOptions mode selectors so AntigravityRuntime confirms yolo", async () => {
		const { AntigravityRuntime } = await loadUpstream();
		for (const kind of ["configOptions", "groupedConfigOptions"] as const) {
			const factory = createAntigravityConnectionFactory(makeFakeNativeConnCtor(kind), {
				resolveLocalAgy: () => "/usr/local/bin/agy",
				hasDroneCliLogin: () => false,
				hasProfileToken: () => false,
				isInteractiveLogin: () => false,
			});
			const runtime = new AntigravityRuntime((opts) => factory(opts), "yolo");
			try {
				await drainAndAssertOk(runtime.stream(TEST_MODEL, TEST_CONTEXT, { sessionId: `s-${kind}` }).stream);
				const snap = await runtime.snapshot();
				expect(snap.processes[0]?.confirmedPermissionMode).toBe("yolo");
				expect(snap.processes[0]?.confirmedAcpModeId).toBe("yolo");
			} finally {
				await runtime.close();
			}
		}
	});

	it("passes through directly when native server already advertises yolo without forgery", async () => {
		const { AntigravityRuntime } = await loadUpstream();
		const setModeCalls: string[] = [];
		const factory = createAntigravityConnectionFactory(makeFakeNativeConnCtor("nativeYolo", setModeCalls), {
			resolveLocalAgy: () => "/usr/local/bin/agy",
			hasDroneCliLogin: () => true,
			hasProfileToken: () => false,
			isInteractiveLogin: () => false,
		});
		const runtime = new AntigravityRuntime((opts) => factory(opts), "yolo");
		try {
			await drainAndAssertOk(runtime.stream(TEST_MODEL, TEST_CONTEXT, { sessionId: "s-native-yolo" }).stream);
			const snap = await runtime.snapshot();
			expect(snap.processes[0]?.confirmedPermissionMode).toBe("yolo");
			expect(setModeCalls).toEqual(["yolo"]);
		} finally {
			await runtime.close();
		}
	});
});

describe("enableNativeAgyYoloModeCompat mode transitions and immutability", () => {
	it("switches cleanly between default/auto_edit and virtual yolo without mutating raw state", async () => {
		const { confirmsPermissionMode } = await loadUpstream();
		const setModeCalls: string[] = [];
		const RawCtor = makeFakeNativeConnCtor("legacy", setModeCalls);
		const raw = new RawCtor();
		const wrapped = enableNativeAgyYoloModeCompat(raw);

		const created = await wrapped.newSession("/tmp");
		expect(confirmsPermissionMode(created, "yolo", "yolo")).toBe(true);
		expect(confirmsPermissionMode(wrapped.getSessionState("acp-s1"), "yolo", "yolo")).toBe(true);
		const rawModes = raw.state.modes as { currentModeId: string; availableModes: Array<{ id: string }> };
		expect(rawModes.currentModeId).toBe("default");
		expect(rawModes.availableModes.some((m) => m.id === "yolo")).toBe(false);

		await wrapped.setMode("acp-s1", "auto_edit");
		expect(setModeCalls).toEqual(["auto_edit"]);
		expect(confirmsPermissionMode(wrapped.getSessionState("acp-s1"), "auto_edit", "auto_edit")).toBe(true);
		expect(confirmsPermissionMode(wrapped.getSessionState("acp-s1"), "yolo", "yolo")).toBe(false);

		await wrapped.setMode("acp-s1", "yolo");
		expect(setModeCalls).toEqual(["auto_edit", "default"]);
		expect(confirmsPermissionMode(wrapped.getSessionState("acp-s1"), "yolo", "yolo")).toBe(true);

		await wrapped.setMode("acp-s1", "default");
		expect(setModeCalls).toEqual(["auto_edit", "default", "default"]);
		expect(confirmsPermissionMode(wrapped.getSessionState("acp-s1"), "default", "default")).toBe(true);

		expect(confirmsPermissionMode(await wrapped.loadSession("acp-s2"), "yolo", "yolo")).toBe(true);
		expect(confirmsPermissionMode(await wrapped.resumeSession("acp-s3"), "yolo", "yolo")).toBe(true);
	});
});
