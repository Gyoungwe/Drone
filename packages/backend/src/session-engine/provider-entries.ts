import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { buildDroneAgyEnv, runAntigravityCliLogin } from "./antigravity-cli-login";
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
	for (const { name, config } of result.runtime.pendingProviderRegistrations)
		runtime.registerProvider(name, config);
	for (const { provider } of result.runtime.pendingNativeProviderRegistrations)
		runtime.registerNativeProvider(provider);
}
