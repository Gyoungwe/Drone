import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import {
	ANTIGRAVITY_PROVIDER_ID,
	buildDroneAgyEnv,
	hasDroneAgyLogin,
	runAntigravityCliLogin,
} from "./antigravity-cli-login";
import { ANTIGRAVITY_FALLBACK_MODELS } from "./antigravity-credential-compat";
import { resolveLocalAgyBinary } from "./antigravity-local";
import {
	createEventBus,
	DefaultResourceLoader,
	getAgentDir,
	type ModelRuntime,
	SettingsManager,
} from "./sdk";

type Login = NonNullable<ProviderConfig["oauth"]>["login"];
function credentials(agentDir: string) {
	const events = createEventBus();
	events.on("pi-lab-tools:agy-profile:v1", (request) => {
		const { reply } = request as { reply: (value: unknown) => void };
		const env = buildDroneAgyEnv({}, agentDir);
		reply({
			home: env.HOME,
			geminiDir: env.GEMINI_HOME,
			appDataDir: env.ANTIGRAVITY_APP_DATA_DIR,
		});
	});
	events.on("pi-lab-tools:agy-login:v1", (request) => {
		const { callbacks, reply } = request as {
			callbacks: Parameters<Login>[0];
			reply: (result: ReturnType<Login>) => void;
		};
		const agyBin = resolveLocalAgyBinary();
		if (!agyBin) throw Error("请先安装 agy CLI");
		reply(
			runAntigravityCliLogin({
				agyBin,
				agentDir,
				interaction: {
					signal: callbacks.signal,
					prompt: (options) => callbacks.onPrompt(options),
					notify: (event) =>
						event.type === "auth_url"
							? callbacks.onAuth({ url: event.url })
							: callbacks.onProgress?.(event.message),
				},
			}),
		);
	});
	return events;
}

// Some CLI providers fetch their catalog even on a cache-only settings read.
function localCatalog(config: ProviderConfig, providerName: string, agentDir: string): ProviderConfig {
	const refresh = config.refreshModels;
	if (!refresh || !config.models) return config;
	const isAgy = providerName === ANTIGRAVITY_PROVIDER_ID;
	const initialModels = config.models;
	const loggedOutModels =
		isAgy && !(initialModels.length === 1 && initialModels[0]?.id === "default")
			? [...ANTIGRAVITY_FALLBACK_MODELS]
			: initialModels;
	let models = isAgy && !hasDroneAgyLogin(agentDir) ? loggedOutModels : initialModels;
	return {
		...config,
		async refreshModels(context) {
			if (isAgy && !hasDroneAgyLogin(agentDir)) {
				models = loggedOutModels;
				return loggedOutModels;
			}
			if (!context.allowNetwork) return models;
			const updated = await refresh.call(config, context);
			const effective = isAgy && updated.length === 0 ? loggedOutModels : updated;
			if (!context.signal.aborted) models = effective;
			return effective;
		},
	};
}

// Settings and child sessions need the same catalog before the first chat exists.
export async function registerProviderEntries(runtime: ModelRuntime, entries: string[]) {
	if (!entries.length) return;
	const agentDir = getAgentDir();
	const loader = new DefaultResourceLoader({
		cwd: agentDir,
		agentDir,
		eventBus: credentials(agentDir),
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true,
		additionalExtensionPaths: entries,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await loader.reload();
	const result = loader.getExtensions();
	if (result.errors.length) throw Error("Bundled provider extension could not load");
	for (const { name, config } of result.runtime.pendingProviderRegistrations) {
		const effective =
			name === ANTIGRAVITY_PROVIDER_ID && (!config.models || config.models.length === 0)
				? { ...config, models: [...ANTIGRAVITY_FALLBACK_MODELS] }
				: config;
		runtime.registerProvider(name, localCatalog(effective, name, agentDir));
	}
	for (const { provider } of result.runtime.pendingNativeProviderRegistrations)
		runtime.registerNativeProvider(provider);
}
