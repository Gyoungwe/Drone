import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Api, Provider } from "@earendil-works/pi-ai";
import { atomicWriteFile } from "../atomic-write";
import {
	type AntigravityCliLoginInteraction,
	DRONE_AGY_CLI_LOGIN_MARKER,
	hasDroneAgyLogin,
	runAntigravityCliLogin,
} from "./antigravity-cli-login";
import { type AntigravityDetectedStatus, hasProfileOAuthToken } from "./antigravity-local";
import {
	type AntigravityOAuthBrowserCapture,
	createAntigravityOAuthBrowserCapture,
} from "./antigravity-oauth-browser";

export const ANTIGRAVITY_ACP_PROVIDER_ID = "antigravity-acp";
/** Must stay prefixed with upstream `MANAGED_AUTH_MARKER` (`pi-antigravity-acp:managed-by-antigravity:`). */
export const LOCAL_AGY_LOGIN_MARKER = "pi-antigravity-acp:managed-by-antigravity:local-agy";
/** Legacy marker emitted before upstream aligned on `MANAGED_AUTH_MARKER`; upgraded transparently. */
export const LEGACY_LOCAL_AGY_LOGIN_MARKER = "pi-antigravity-acp-google-login:local-agy";

const LOCAL_LOGIN_MISSING_MSG = "未检测到 Google Antigravity 登录状态，请点击「重新登录」完成授权";

const loginQueueState = {
	tail: Promise.resolve(),
};

const interactiveLoginState = {
	active: false,
	capture: null as AntigravityOAuthBrowserCapture | null,
};

export interface AntigravityAuthWrapOptions {
	ensureReady?: (onProgress?: (message: string) => void) => Promise<void>;
	createBrowserCapture?: typeof createAntigravityOAuthBrowserCapture;
	resolveLocalAgy?: () => string | null;
	runCliLogin?: typeof runAntigravityCliLogin;
	onCredentialsChanged?: () => Promise<void> | void;
}

type AuthNotifyEvent = { type: "progress"; message: string } | { type: "auth_url"; url: string };
type AuthNotifyFn = (event: AuthNotifyEvent) => void;

export function isAntigravityInteractiveLoginActive(): boolean {
	return interactiveLoginState.active;
}

export function applyAntigravityInteractiveLoginEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return interactiveLoginState.capture ? interactiveLoginState.capture.applyEnv(env) : env;
}

export const profileCredentialDir = (agentDir: string) =>
	join(agentDir, "antigravity-acp-provider", "gemini", "antigravity-acp");

function isLocalLoginMarker(value: string | undefined): boolean {
	return (
		value === LOCAL_AGY_LOGIN_MARKER ||
		value === LEGACY_LOCAL_AGY_LOGIN_MARKER ||
		value === DRONE_AGY_CLI_LOGIN_MARKER
	);
}

function localAuthSourceLabel(status: Pick<AntigravityDetectedStatus, "account">): string {
	return status.account ? `本机已登录 (${status.account})` : "本机 Antigravity 登录";
}

/**
 * 重新登录 / 切换账号前移走旧 `acp_token.json`，强制拉起全新 Google 授权；
 * 返回失败回滚：授权取消或出错且未生成新 token 时，原子恢复原登录态（0600）。
 */
async function stashProfileToken(agentDir: string): Promise<() => Promise<void>> {
	const tokenPath = join(profileCredentialDir(agentDir), "acp_token.json");
	if (!existsSync(tokenPath)) return async () => undefined;
	const backup = await readFile(tokenPath);
	await rm(tokenPath, { force: true });
	return async () => {
		if (existsSync(tokenPath)) return;
		await atomicWriteFile(tokenPath, backup, { mode: 0o600, dirMode: 0o700 });
	};
}

/** Serialize interactive Antigravity OAuth relogins so a cancelled login restores before the next stashes. */
function enqueueInteractiveLogin<T>(work: () => Promise<T>): Promise<T> {
	const next = loginQueueState.tail.then(work, work);
	loginQueueState.tail = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}

function extractSignal(interaction: unknown): AbortSignal | undefined {
	if (interaction && typeof interaction === "object" && "signal" in interaction) {
		return (interaction as { signal?: AbortSignal }).signal;
	}
	return undefined;
}

function extractNotify(interaction: unknown): AuthNotifyFn | undefined {
	if (
		interaction &&
		typeof interaction === "object" &&
		"notify" in interaction &&
		typeof (interaction as { notify?: unknown }).notify === "function"
	) {
		return (interaction as { notify: AuthNotifyFn }).notify.bind(interaction);
	}
	return undefined;
}

function raceWithAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return work;
	if (signal.aborted) return Promise.reject(new Error("Login cancelled"));
	return new Promise<T>((resolve, reject) => {
		const onAbort = () => reject(new Error("Login cancelled"));
		signal.addEventListener("abort", onAbort, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	});
}

async function runInteractiveAntigravityLogin<TApi extends Api>(
	baseOAuth: NonNullable<NonNullable<Provider<TApi>["auth"]>["oauth"]>,
	agentDir: () => string,
	options: AntigravityAuthWrapOptions,
	interaction: Parameters<typeof baseOAuth.login>[0],
) {
	const signal = extractSignal(interaction);
	const notify = extractNotify(interaction);
	if (signal?.aborted) throw new Error("Login cancelled");
	const cliInteraction = interaction as AntigravityCliLoginInteraction | undefined;
	const agyBin = options.resolveLocalAgy?.() ?? null;
	if (agyBin && typeof cliInteraction?.prompt === "function") {
		const runCli = options.runCliLogin ?? runAntigravityCliLogin;
		const result = await runCli({
			agyBin,
			agentDir: agentDir(),
			interaction: { signal, notify, prompt: cliInteraction.prompt.bind(cliInteraction) },
		});
		await options.onCredentialsChanged?.();
		return result;
	}
	if (options.ensureReady) {
		await raceWithAbort(
			options.ensureReady((message) => notify?.({ type: "progress", message })),
			signal,
		);
	}
	if (signal?.aborted) throw new Error("Login cancelled");
	const restore = await stashProfileToken(agentDir());
	const captureFactory = options.createBrowserCapture ?? createAntigravityOAuthBrowserCapture;
	let capture: AntigravityOAuthBrowserCapture | null = null;
	try {
		capture = notify
			? captureFactory({ signal, onAuthUrl: (url) => notify({ type: "auth_url", url }) })
			: null;
		interactiveLoginState.active = true;
		interactiveLoginState.capture = capture;
		const result = await baseOAuth.login(interaction);
		await options.onCredentialsChanged?.();
		return result;
	} catch (error) {
		await restore();
		if (signal?.aborted) throw new Error("Login cancelled");
		throw error;
	} finally {
		interactiveLoginState.active = false;
		interactiveLoginState.capture = null;
		capture?.dispose();
	}
}

function wrapAntigravityOAuth<TApi extends Api>(
	baseOAuth: NonNullable<NonNullable<Provider<TApi>["auth"]>["oauth"]>,
	detectStatus: () => Promise<AntigravityDetectedStatus>,
	agentDir: () => string,
	options: AntigravityAuthWrapOptions,
) {
	return {
		...baseOAuth,
		login(interaction: Parameters<typeof baseOAuth.login>[0]) {
			return enqueueInteractiveLogin(() =>
				runInteractiveAntigravityLogin(baseOAuth, agentDir, options, interaction),
			);
		},
		...(baseOAuth.toAuth
			? {
					async toAuth(credential: Parameters<NonNullable<typeof baseOAuth.toAuth>>[0]) {
						if (credential.access === DRONE_AGY_CLI_LOGIN_MARKER) {
							if (hasDroneAgyLogin(agentDir())) return { apiKey: DRONE_AGY_CLI_LOGIN_MARKER };
							const status = await detectStatus();
							if (status.loggedIn) return { apiKey: LOCAL_AGY_LOGIN_MARKER };
							throw new Error(LOCAL_LOGIN_MISSING_MSG);
						}
						if (isLocalLoginMarker(credential.access)) {
							const status = await detectStatus();
							if (!status.loggedIn) throw new Error(LOCAL_LOGIN_MISSING_MSG);
							return { apiKey: LOCAL_AGY_LOGIN_MARKER };
						}
						if (!hasProfileOAuthToken(agentDir())) {
							const status = await detectStatus();
							if (status.authMode === "local-cli") {
								if (!status.loggedIn) throw new Error(LOCAL_LOGIN_MISSING_MSG);
								return { apiKey: LOCAL_AGY_LOGIN_MARKER };
							}
						}
						return baseOAuth.toAuth(credential);
					},
				}
			: {}),
	};
}

function wrapAntigravityApiKey<TApi extends Api>(
	baseApiKey: NonNullable<NonNullable<Provider<TApi>["auth"]>["apiKey"]>,
	detectStatus: () => Promise<AntigravityDetectedStatus>,
) {
	return {
		...baseApiKey,
		async check(params: Parameters<NonNullable<typeof baseApiKey.check>>[0]) {
			const existing = baseApiKey.check ? await baseApiKey.check(params) : undefined;
			if (existing) return existing;
			const status = await detectStatus();
			if (status.authMode !== "local-cli") return undefined;
			return { type: "api_key" as const, source: localAuthSourceLabel(status) };
		},
		async resolve(params: Parameters<NonNullable<typeof baseApiKey.resolve>>[0]) {
			const existing = baseApiKey.resolve ? await baseApiKey.resolve(params) : undefined;
			if (existing) {
				if (existing.auth.apiKey === LEGACY_LOCAL_AGY_LOGIN_MARKER) {
					return { ...existing, auth: { ...existing.auth, apiKey: LOCAL_AGY_LOGIN_MARKER } };
				}
				return existing;
			}
			const status = await detectStatus();
			if (status.authMode !== "local-cli") return undefined;
			return { auth: { apiKey: LOCAL_AGY_LOGIN_MARKER }, source: localAuthSourceLabel(status) };
		},
	};
}

export function wrapAntigravityAuthAndRefresh<TApi extends Api>(
	provider: Provider<TApi>,
	detectStatus: () => Promise<AntigravityDetectedStatus>,
	agentDir: () => string,
	options: AntigravityAuthWrapOptions = {},
): Pick<Provider<TApi>, "auth" | "refreshModels"> {
	const baseOAuth = provider.auth?.oauth;
	const baseApiKey = provider.auth?.apiKey;
	const baseRefresh = provider.refreshModels;
	const wrappedOAuth = baseOAuth
		? wrapAntigravityOAuth(baseOAuth, detectStatus, agentDir, options)
		: undefined;
	const wrappedApiKey = baseApiKey ? wrapAntigravityApiKey(baseApiKey, detectStatus) : undefined;

	return {
		auth: {
			...provider.auth,
			...(wrappedOAuth ? { oauth: wrappedOAuth } : {}),
			...(wrappedApiKey ? { apiKey: wrappedApiKey } : {}),
		},
		...(baseRefresh
			? {
					async refreshModels(context) {
						if (context.allowNetwork) {
							const cred = context.credential;
							if (cred?.type === "api_key" && cred.key === LEGACY_LOCAL_AGY_LOGIN_MARKER) {
								return baseRefresh({
									...context,
									credential: { type: "api_key", key: LOCAL_AGY_LOGIN_MARKER },
								});
							}
							if ((!cred || cred.type === "oauth") && !hasProfileOAuthToken(agentDir())) {
								const status = await detectStatus();
								if (status.authMode === "local-cli" && status.loggedIn) {
									return baseRefresh({
										...context,
										credential: { type: "api_key", key: LOCAL_AGY_LOGIN_MARKER },
									});
								}
							}
							if (cred?.type === "oauth" && cred.access === LEGACY_LOCAL_AGY_LOGIN_MARKER) {
								return baseRefresh({
									...context,
									credential: {
										...cred,
										access: LOCAL_AGY_LOGIN_MARKER,
										refresh:
											cred.refresh === LEGACY_LOCAL_AGY_LOGIN_MARKER ? LOCAL_AGY_LOGIN_MARKER : cred.refresh,
									},
								});
							}
						}
						return baseRefresh(context);
					},
				}
			: {}),
	};
}
