import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { LoginService } from "../settings/login";
import { SettingsService } from "../settings/settings";
import {
	createEventBus,
	DefaultResourceLoader,
	type ExtensionFactory,
	getAgentDir,
	ModelRuntime,
	SettingsManager,
} from "./sdk";

const GOOGLE_AI_ULTRA_MODELS = [
	"gemini-3.5-flash-lite",
	"gemini-4-carbon",
	"gemini-4-hydrogen",
	"gemini-4-neon",
	"gemini-helium",
];

it("registers Google AI Ultra and its five 1M Gemini models in ModelRuntime.create", async () => {
	const runtime = await ModelRuntime.create();
	try {
		const provider = runtime.getProvider("google-ai-ultra");
		const models = runtime.getModels("google-ai-ultra");
		const settings = new SettingsService(async () => runtime);
		const listedProvider = (await settings.listProviders()).find((item) => item.id === "google-ai-ultra");

		expect(provider?.auth.oauth?.loginLabel).toBe("Sign in with Google (AI Ultra)");
		expect(provider?.auth.oauth?.isSubscription).toBe(true);
		expect(models.map((model) => model.id).toSorted()).toEqual(GOOGLE_AI_ULTRA_MODELS);
		expect(models.every((model) => model.contextWindow === 1_048_576)).toBe(true);
		expect(listedProvider?.oauth?.loginLabel).toBe("Sign in with Google (AI Ultra)");
		expect(listedProvider?.models.map((model) => model.id).toSorted()).toEqual(GOOGLE_AI_ULTRA_MODELS);
	} finally {
		await runtime.dispose();
	}
});

it("uses the native OAuth LoginService path for Google AI Ultra without a live credential", async () => {
	const runtime = await ModelRuntime.create();
	const login = vi.spyOn(runtime, "login").mockResolvedValue({
		type: "oauth",
		access: "test-access",
		refresh: "test-refresh",
		expires: Number.MAX_SAFE_INTEGER,
	});
	const service = new LoginService({ getRuntime: async () => runtime, send: vi.fn() });

	try {
		await expect(service.startLogin("ultra-login", "google-ai-ultra")).resolves.toEqual({ ok: true });
		expect(login).toHaveBeenCalledWith(
			"google-ai-ultra",
			"oauth",
			expect.objectContaining({
				notify: expect.any(Function),
				prompt: expect.any(Function),
			}),
		);
	} finally {
		login.mockRestore();
		await runtime.dispose();
	}
});

it("routes extension paths through the installed host proxy seam", async () => {
	const temporaryDir = await mkdtemp(join(tmpdir(), "drone-t921-host-proxy-"));
	const proxyPath = join(temporaryDir, "extension.ts");
	await writeFile(proxyPath, "export default {};");
	const proxyFactory: ExtensionFactory = async () => undefined;
	const extensionFactoryForPath = vi.fn(async (path: string) =>
		path === proxyPath ? proxyFactory : undefined,
	);
	const loader = new DefaultResourceLoader({
		cwd: process.cwd(),
		agentDir: getAgentDir(),
		settingsManager: SettingsManager.inMemory(),
		eventBus: createEventBus(),
		additionalExtensionPaths: [proxyPath],
		extensionFactoryForPath,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});

	try {
		await loader.reload();
		expect(extensionFactoryForPath).toHaveBeenCalledWith(proxyPath);
		expect(loader.getExtensions().errors).toEqual([]);
		expect(loader.getExtensions().extensions.map((extension) => extension.path)).toContain(proxyPath);
	} finally {
		await rm(temporaryDir, { recursive: true, force: true });
	}
});

it("keeps the 1.12.0 package-manager script guard in the patched install", async () => {
	const packageManager = await readFile(
		new URL(
			"../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/package-manager.js",
			import.meta.url,
		),
		"utf8",
	);
	const resourceTypes = await readFile(
		new URL(
			"../../../../node_modules/@earendil-works/pi-coding-agent/dist/core/resource-loader.d.ts",
			import.meta.url,
		),
		"utf8",
	);

	expect(packageManager).toContain('"install", "--ignore-scripts"');
	expect(packageManager).toContain('"uninstall", "--ignore-scripts"');
	expect(resourceTypes).toContain("extensionFactoryForPath?:");
});
