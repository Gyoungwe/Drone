import { expect, it, vi } from "vitest";
import type { NshHostContext } from "../types";
import { modelHandlers } from "./models";
import * as nativeAuth from "./native-auth";

it("auto-enables top vision-capable models when a provider has no enabled models after authorization", async () => {
	let connected = false;
	const prefs = {
		hiddenProviders: [] as string[],
		hiddenModels: {} as Record<string, string[]>,
		shownModels: [] as string[],
		subagentModels: {} as Record<string, string>,
	};
	const setModelsHidden = vi.fn(async (provider: string, ids: string[], hidden: boolean) => {
		if (!hidden) {
			if (!prefs.hiddenProviders.includes(provider)) prefs.hiddenProviders.push(provider);
			prefs.shownModels = ids.map((id) => `${provider}/${id}`);
		}
		return prefs;
	});

	const authSpy = vi.spyOn(nativeAuth, "authorize").mockImplementation(async () => {
		connected = true;
	});
	try {
		const ctx: NshHostContext = {
			backend: {
				settings: {
					listProviders: async () => [
						{
							id: "antigravity",
							name: "Google Antigravity",
							oauth: true,
							configured: connected,
							models: [
								{ id: "text-fast", name: "Text Fast", contextWindow: 128000, imageInput: false },
								{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", contextWindow: 1000000, imageInput: true },
								{ id: "claude-sonnet-4", name: "Claude Sonnet 4", contextWindow: 200000, imageInput: true },
								{
									id: "gemini-2.5-flash",
									name: "Gemini 2.5 Flash",
									contextWindow: 1000000,
									imageInput: true,
								},
							],
						},
					],
				} as unknown as NonNullable<NshHostContext["backend"]["settings"]>,
				models: {
					getPrefs: async () => prefs,
					setModelsHidden,
				} as unknown as NonNullable<NshHostContext["backend"]["models"]>,
			},
			agentDir: "/tmp/agent",
			defaultCwd: "/tmp",
			workspaceRoots: new Set(["/tmp"]),
			emitEvent: () => undefined,
		};

		const handlers = modelHandlers(ctx);
		const result = await handlers["settings.authorizeProvider"]("antigravity", "oauth");
		expect(result).toMatchObject({ provider: "antigravity", connected: true });
		expect(setModelsHidden).toHaveBeenCalledWith("antigravity", ["gemini-2.5-pro", "claude-sonnet-4"], false);

		const listed = await handlers["settings.listModels"]();
		expect(listed.filter((m) => m.enabled).map((m) => m.id)).toEqual(["gemini-2.5-pro", "claude-sonnet-4"]);
	} finally {
		authSpy.mockRestore();
	}
});

it("preserves existing enabled models when re-authorizing a provider", async () => {
	const setModelsHidden = vi.fn();
	const authSpy = vi.spyOn(nativeAuth, "authorize").mockResolvedValue(undefined);
	try {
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
								{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", contextWindow: 1000000, imageInput: true },
								{ id: "claude-sonnet-4", name: "Claude Sonnet 4", contextWindow: 200000, imageInput: true },
							],
						},
					],
				} as unknown as NonNullable<NshHostContext["backend"]["settings"]>,
				models: {
					getPrefs: async () => ({
						hiddenProviders: ["antigravity"],
						hiddenModels: {},
						shownModels: ["antigravity/claude-sonnet-4"],
						subagentModels: {},
					}),
					setModelsHidden,
				} as unknown as NonNullable<NshHostContext["backend"]["models"]>,
			},
			agentDir: "/tmp/agent",
			defaultCwd: "/tmp",
			workspaceRoots: new Set(["/tmp"]),
			emitEvent: () => undefined,
		};

		const handlers = modelHandlers(ctx);
		await handlers["settings.authorizeProvider"]("antigravity", "oauth");
		expect(setModelsHidden).not.toHaveBeenCalled();

		// Omitting optional kind matches the provider's own authKind; mismatched kind is still rejected
		const omittedKindRes = await handlers["settings.authorizeProvider"]("antigravity");
		expect(omittedKindRes).toMatchObject({ provider: "antigravity", connected: true });
		await expect(handlers["settings.authorizeProvider"]("antigravity", "api-key")).rejects.toMatchObject({
			code: "INVALID_ARGS",
		});
	} finally {
		authSpy.mockRestore();
	}
});

function makeForceNetworkAuthFixture() {
	let connected = false;
	let discovered = false;
	const prefs = {
		hiddenProviders: [] as string[],
		hiddenModels: {} as Record<string, string[]>,
		shownModels: [] as string[],
		subagentModels: {} as Record<string, string>,
	};
	const setModelsHidden = vi.fn(async (provider: string, ids: string[], hidden: boolean) => {
		if (!hidden) {
			if (!prefs.hiddenProviders.includes(provider)) prefs.hiddenProviders.push(provider);
			prefs.shownModels = ids.map((id) => `${provider}/${id}`);
		}
		return prefs;
	});
	const listProviders = vi.fn(async (options?: { forceNetwork?: boolean }) => {
		if (options?.forceNetwork && connected) discovered = true;
		const models = discovered
			? [
					{
						id: "gemini-4-neon-medium",
						name: "Gemini 4 Neon Medium",
						contextWindow: 1_000_000,
						imageInput: false,
					},
					{
						id: "gemini-4-neon-high",
						name: "Gemini 4 Neon High",
						contextWindow: 1_000_000,
						imageInput: false,
					},
				]
			: [{ id: "default", name: "Antigravity · agy 默认模型", contextWindow: 1_000_000, imageInput: false }];
		return [{ id: "antigravity", name: "Google Antigravity", oauth: true, configured: connected, models }];
	});
	const ctx: NshHostContext = {
		backend: {
			settings: { listProviders } as unknown as NonNullable<NshHostContext["backend"]["settings"]>,
			models: { getPrefs: async () => prefs, setModelsHidden } as unknown as NonNullable<
				NshHostContext["backend"]["models"]
			>,
		},
		agentDir: "/tmp/agent",
		defaultCwd: "/tmp",
		workspaceRoots: new Set(["/tmp"]),
		emitEvent: () => undefined,
	};
	return {
		ctx,
		listProviders,
		setModelsHidden,
		markConnected: () => {
			connected = true;
		},
	};
}

it("triggers forceNetwork catalog refresh after antigravity OAuth login and enables freshly discovered models", async () => {
	const fixture = makeForceNetworkAuthFixture();
	const authSpy = vi.spyOn(nativeAuth, "authorize").mockImplementation(async () => {
		fixture.markConnected();
	});
	try {
		const handlers = modelHandlers(fixture.ctx);
		const result = await handlers["settings.authorizeProvider"]("antigravity", "oauth");
		expect(result).toMatchObject({ provider: "antigravity", connected: true });
		expect(fixture.listProviders).toHaveBeenCalledWith({ forceNetwork: true });
		expect(fixture.setModelsHidden).toHaveBeenCalledWith(
			"antigravity",
			["gemini-4-neon-medium", "gemini-4-neon-high"],
			false,
		);
	} finally {
		authSpy.mockRestore();
	}
});

it("prefers targeted syncProviderModels over full listProviders forceNetwork after antigravity login", async () => {
	let connected = false;
	let discovered = false;
	const prefs = {
		hiddenProviders: [] as string[],
		hiddenModels: {} as Record<string, string[]>,
		shownModels: [] as string[],
		subagentModels: {} as Record<string, string>,
	};
	const setModelsHidden = vi.fn(async (provider: string, ids: string[], hidden: boolean) => {
		if (!hidden) {
			if (!prefs.hiddenProviders.includes(provider)) prefs.hiddenProviders.push(provider);
			prefs.shownModels = ids.map((id) => `${provider}/${id}`);
		}
		return prefs;
	});
	const syncProviderModels = vi.fn(async ({ providerId }: { providerId: string }) => {
		if (providerId === "antigravity" && connected) discovered = true;
		return { synced: 2, total: 2 };
	});
	const listProviders = vi.fn(async () => [
		{
			id: "antigravity",
			name: "Google Antigravity",
			oauth: true,
			configured: connected,
			models: discovered
				? [
						{
							id: "gemini-4-neon-high",
							name: "Gemini 4 Neon High",
							contextWindow: 1_000_000,
							imageInput: true,
						},
						{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", contextWindow: 200_000, imageInput: true },
					]
				: [
						{
							id: "default",
							name: "Antigravity · agy 默认模型",
							contextWindow: 1_000_000,
							imageInput: false,
						},
					],
		},
	]);
	const ctx: NshHostContext = {
		backend: {
			settings: {
				listProviders,
				syncProviderModels,
			} as unknown as NonNullable<NshHostContext["backend"]["settings"]>,
			models: { getPrefs: async () => prefs, setModelsHidden } as unknown as NonNullable<
				NshHostContext["backend"]["models"]
			>,
		},
		agentDir: "/tmp/agent",
		defaultCwd: "/tmp",
		workspaceRoots: new Set(["/tmp"]),
		emitEvent: () => undefined,
	};
	const authSpy = vi.spyOn(nativeAuth, "authorize").mockImplementation(async () => {
		connected = true;
	});
	try {
		const handlers = modelHandlers(ctx);
		const result = await handlers["settings.authorizeProvider"]("antigravity", "oauth");
		expect(result).toMatchObject({ provider: "antigravity", connected: true });
		expect(syncProviderModels).toHaveBeenCalledWith({ providerId: "antigravity" });
		expect(listProviders).not.toHaveBeenCalledWith({ forceNetwork: true });
		expect(setModelsHidden).toHaveBeenCalledWith(
			"antigravity",
			["gemini-4-neon-high", "claude-sonnet-4-6"],
			false,
		);
	} finally {
		authSpy.mockRestore();
	}
});
