import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { buildAgySpawnSpec } from "./antigravity-cli-helpers";
import {
	ANTIGRAVITY_PROVIDER_ID,
	buildDroneAgyEnv,
	formatAntigravityCliLoginError,
	hasDroneAgyLogin,
	isAntigravityAuthErrorOutput,
	readAmbientAntigravityNoBrowser,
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

const execFileAsync = promisify(execFile);
const AGY_MODELS_FALLBACK_TIMEOUT_MS = 25_000;
const AGY_MODEL_ID_RE = /^[\w./:-]+$/u;
const AGY_HEADER_IDS = new Set(["id", "model", "models", "name"]);

type ProviderModel = NonNullable<ProviderConfig["models"]>[number];
type Login = NonNullable<ProviderConfig["oauth"]>["login"];

export interface FetchDroneAgyModelsDeps {
	resolveAgyBinary?: () => string | null;
	execAgyModels?: (
		agyBin: string,
		env: NodeJS.ProcessEnv,
		signal?: AbortSignal,
	) => Promise<{ stdout: string; stderr: string }>;
}

function isPlaceholderAgyCatalog(models: readonly ProviderModel[]): boolean {
	return models.length === 0 || (models.length === 1 && models[0]?.id === "default");
}

export function parseAgyModelsOutput(stdout: string): ProviderModel[] {
	const seen = new Set<string>();
	const parsed: ProviderModel[] = [];
	for (const rawLine of stdout.split(/\r?\n/u)) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		const tabCols = trimmed
			.split("\t")
			.map((col) => col.trim())
			.filter(Boolean);
		const cols =
			tabCols.length >= 2
				? tabCols
				: trimmed
						.split(/\s{2,}/u)
						.map((col) => col.trim())
						.filter(Boolean);
		const id = cols[0] ?? "";
		if (
			!id ||
			id === "default" ||
			seen.has(id) ||
			!AGY_MODEL_ID_RE.test(id) ||
			AGY_HEADER_IDS.has(id.toLowerCase()) ||
			/^-+$/u.test(id)
		) {
			continue;
		}
		seen.add(id);
		parsed.push({
			id,
			name: cols[1] || id,
			reasoning: true,
			input: ["text", "image"],
			contextWindow: /claude/i.test(id) ? 200_000 : 1_000_000,
			maxTokens: 65_536,
			cost: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
		});
	}
	return parsed;
}

const lastAgyModelsErrors = new Map<string, string>();

export function readLastAgyModelsError(agentDir: string): string | undefined {
	return lastAgyModelsErrors.get(agentDir);
}

export function clearLastAgyModelsError(agentDir: string): void {
	lastAgyModelsErrors.delete(agentDir);
}

export async function fetchDroneAgyModelsFallback(
	agentDir: string,
	signal?: AbortSignal,
	deps: FetchDroneAgyModelsDeps = {},
): Promise<ProviderModel[]> {
	if (signal?.aborted) return [];
	const agyBin = (deps.resolveAgyBinary ?? resolveLocalAgyBinary)();
	if (!agyBin) return [];
	const env: NodeJS.ProcessEnv = {
		...buildDroneAgyEnv(process.env, agentDir),
		AGY_CLI_DISABLE_AUTO_UPDATE: "1",
	};
	const run =
		deps.execAgyModels ??
		((bin, runEnv, runSignal) => {
			const spec = buildAgySpawnSpec(bin, ["models"], process.platform, runEnv);
			return execFileAsync(spec.cmd, spec.args, {
				env: runEnv,
				timeout: AGY_MODELS_FALLBACK_TIMEOUT_MS,
				signal: runSignal,
				maxBuffer: 1024 * 1024,
				windowsHide: true,
				...(spec.options.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
			});
		});
	for (let attempt = 0; attempt < 2; attempt += 1) {
		if (signal?.aborted) return [];
		try {
			const { stdout, stderr } = await run(agyBin, env, signal);
			const models = parseAgyModelsOutput(stdout);
			if (models.length > 0) {
				lastAgyModelsErrors.delete(agentDir);
				return models;
			}
			const diag = `${stdout}\n${stderr}`;
			if (isAntigravityAuthErrorOutput(diag)) {
				lastAgyModelsErrors.set(agentDir, formatAntigravityCliLoginError(diag));
				return [];
			}
		} catch (error) {
			if (signal?.aborted) return [];
			const rec = error as { stdout?: unknown; stderr?: unknown; message?: unknown } | null;
			const diag = `${typeof rec?.stdout === "string" ? rec.stdout : ""}\n${typeof rec?.stderr === "string" ? rec.stderr : ""}\n${typeof rec?.message === "string" ? rec.message : ""}`;
			if (isAntigravityAuthErrorOutput(diag)) {
				lastAgyModelsErrors.set(agentDir, formatAntigravityCliLoginError(diag));
				return [];
			}
		}
	}
	return [];
}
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
		const ambientNoBrowser = readAmbientAntigravityNoBrowser();
		reply(
			runAntigravityCliLogin({
				agyBin,
				agentDir,
				...(ambientNoBrowser !== undefined ? { noBrowser: ambientNoBrowser } : {}),
				interaction: {
					signal: callbacks.signal,
					prompt: (options) => callbacks.onPrompt(options),
					notify: (event) =>
						event.type === "auth_url"
							? callbacks.onAuth({
									url: event.url,
									...(event.nativeBrowser
										? { instructions: "如果浏览器未自动打开，请点击此链接完成登录" }
										: {}),
								})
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
			let updated: ProviderModel[] = [];
			try {
				updated = await refresh.call(config, context);
			} catch (error) {
				if (!isAgy || context.signal.aborted) throw error;
			}
			if (isAgy && isPlaceholderAgyCatalog(updated)) {
				const fallback = await fetchDroneAgyModelsFallback(agentDir, context.signal);
				if (fallback.length > 0) updated = fallback;
				else if (!isPlaceholderAgyCatalog(models)) updated = models;
			}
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
