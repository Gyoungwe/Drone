import { randomUUID } from "node:crypto";
import type { LoginEventPayload } from "@drone/shared";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import { normalizeAntigravityProviderId } from "../../session-engine/antigravity-cli-login";
import {
	type AuthorizeProviderOptions,
	type CancelAuthorizeResult,
	type NshHostContext,
	NshHostError,
	type ProviderAuthInfo,
	type RespondAuthPromptResult,
} from "../types";
import {
	extractAuthUrlState,
	type LoopbackRelayOptions,
	type LoopbackTarget,
	parseLoopbackRedirectTarget,
	sanitizeAuthError,
	sendPinnedLoopbackCallback,
	validateLoopbackCallbackUrl,
} from "./oauth-callback-relay";
import { validateAuthorizationUrl } from "./settings-guards";

export * from "./oauth-callback-relay";

const MAX_PROMPT_VALUE_LEN = 16_384;

interface ActiveOAuthSession {
	readonly loginId: string;
	readonly provider: string;
	readonly manualCallback: boolean;
	readonly controller: AbortController;
	completed: boolean;
	cancelled: boolean;
	relayInFlight: boolean;
	loopbackTarget?: LoopbackTarget;
	expectedState?: string;
	readonly pendingPrompts: Set<string>;
}

export interface OAuthSessionDeps {
	readonly openBrowser?: (url: string, signal?: AbortSignal) => Promise<unknown>;
	readonly relayLoopback?: (
		target: LoopbackTarget,
		search: string,
		options?: LoopbackRelayOptions,
	) => Promise<void>;
}

function clearSessionPrompts(ctx: Pick<NshHostContext, "emitEvent">, session: ActiveOAuthSession): void {
	for (const promptId of session.pendingPrompts) {
		ctx.emitEvent({
			type: "auth_prompt_cleared",
			provider: session.provider,
			loginId: session.loginId,
			promptId,
		});
	}
	session.pendingPrompts.clear();
}

function safeAuthorizationUrl(rawUrl: string): string | null {
	try {
		return validateAuthorizationUrl(rawUrl);
	} catch {
		return null;
	}
}

export interface OAuthSessionManager {
	authorize(provider: ProviderAuthInfo, options?: AuthorizeProviderOptions): Promise<void>;
	respondAuthPrompt(rawInput: unknown, rawValue?: unknown): Promise<RespondAuthPromptResult>;
	cancelAuthorize(rawProvider?: unknown): CancelAuthorizeResult;
}

function parseRespondArgs(rawInput: unknown, rawValue?: unknown) {
	if (typeof rawInput === "string") {
		return { promptId: rawInput.trim() || undefined, value: typeof rawValue === "string" ? rawValue : "" };
	}
	if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
		throw new NshHostError("INVALID_ARGS", "Invalid auth prompt response");
	}
	const rec = rawInput as Record<string, unknown>;
	const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
	const rawProvider = str(rec.provider);
	return {
		provider: rawProvider ? normalizeAntigravityProviderId(rawProvider) : undefined,
		loginId: str(rec.loginId),
		promptId: str(rec.promptId),
		value: typeof rec.value === "string" ? rec.value : "",
	};
}

function emitAuthUrlEvent(
	ctx: Pick<NshHostContext, "emitEvent">,
	session: ActiveOAuthSession,
	ev: { url: string; instructions?: string },
	options: AuthorizeProviderOptions | undefined,
	openBrowser: OAuthSessionDeps["openBrowser"],
	signal: AbortSignal,
): void {
	const safeUrl = safeAuthorizationUrl(ev.url);
	if (!safeUrl) return;
	const loopbackTarget = parseLoopbackRedirectTarget(safeUrl);
	session.loopbackTarget = loopbackTarget;
	session.expectedState = extractAuthUrlState(safeUrl);
	const nativeBrowser = Boolean(ev.instructions?.includes("未自动打开"));
	const mode = session.manualCallback ? "manual" : loopbackTarget ? "loopback" : "manual";
	ctx.emitEvent({
		type: "auth_url",
		provider: session.provider,
		loginId: session.loginId,
		url: safeUrl,
		manualCallbackSupported: mode === "manual" || Boolean(loopbackTarget),
		mode,
		...(ev.instructions ? { instructions: ev.instructions } : {}),
	});
	if (openBrowser && options?.openBrowser !== false && !nativeBrowser) {
		void openBrowser(safeUrl, signal).catch(() => undefined);
	}
}

function dispatchLoginEvent(
	ctx: Pick<NshHostContext, "emitEvent">,
	session: ActiveOAuthSession,
	payload: LoginEventPayload,
	options: AuthorizeProviderOptions | undefined,
	openBrowser: OAuthSessionDeps["openBrowser"],
	signal: AbortSignal,
): void {
	if (session.cancelled || payload.loginId !== session.loginId) return;
	const base = { provider: session.provider, loginId: session.loginId };
	if (payload.kind === "event") {
		const ev = payload.event;
		if (ev.type === "auth_url") {
			emitAuthUrlEvent(ctx, session, ev, options, openBrowser, signal);
			return;
		}
		if (ev.type === "device_code") {
			const verificationUri = safeAuthorizationUrl(ev.verificationUri);
			if (!verificationUri) return;
			ctx.emitEvent({ type: "auth_device_code", ...base, verificationUri, userCode: ev.userCode });
			if (openBrowser && options?.openBrowser !== false) {
				void openBrowser(verificationUri, signal).catch(() => undefined);
			}
		} else if (ev.type === "progress") {
			ctx.emitEvent({ type: "auth_progress", ...base, message: ev.message });
		}
		return;
	}
	if (payload.kind === "prompt-cancel") {
		session.pendingPrompts.delete(payload.promptId);
		ctx.emitEvent({ type: "auth_prompt_cleared", ...base, promptId: payload.promptId });
		return;
	}
	const { prompt, promptId } = payload;
	session.pendingPrompts.add(promptId);
	const inputKind =
		prompt.type === "select"
			? "select"
			: prompt.type === "secret" || String(prompt.type) === "password"
				? "secret"
				: "text";
	ctx.emitEvent({
		type: "auth_prompt",
		...base,
		promptId,
		message: prompt.message,
		...(prompt.type !== "select" && prompt.placeholder ? { placeholder: prompt.placeholder } : {}),
		inputKind,
		...(prompt.type === "select" ? { options: prompt.options } : {}),
	});
}

function findActiveSession(
	active: ReadonlyMap<string, ActiveOAuthSession>,
	args: { loginId?: string; promptId?: string; provider?: string },
): ActiveOAuthSession | undefined {
	const matches = (s: ActiveOAuthSession) => !s.cancelled && (!args.provider || s.provider === args.provider);
	if (args.loginId) {
		const s = active.get(args.loginId);
		return s && matches(s) ? s : undefined;
	}
	if (args.promptId)
		return [...active.values()].find((s) => matches(s) && s.pendingPrompts.has(args.promptId ?? ""));
	if (args.provider) return [...active.values()].reverse().find(matches);
	const live = [...active.values()].filter((s) => !s.cancelled);
	return live.length === 1 ? live[0] : undefined;
}

async function runOAuthAuthorize(
	ctx: Pick<NshHostContext, "backend" | "emitEvent">,
	active: Map<string, ActiveOAuthSession>,
	deps: OAuthSessionDeps,
	p: ProviderAuthInfo,
	options?: AuthorizeProviderOptions,
): Promise<void> {
	const { login, sessions } = ctx.backend;
	if (!login || !sessions) throw new NshHostError("SERVICE_UNAVAILABLE", "Login unavailable");
	const loginId = randomUUID();
	const controller = new AbortController();
	const browserAbort = new AbortController();
	const onCancel = () => browserAbort.abort();
	controller.signal.addEventListener("abort", onCancel, { once: true });
	const session: ActiveOAuthSession = {
		loginId,
		provider: p.provider,
		manualCallback: options?.manualCallback === true,
		controller,
		completed: false,
		cancelled: false,
		relayInFlight: false,
		pendingPrompts: new Set(),
	};
	active.set(loginId, session);
	const off = sessions.onLoginEvent((payload) =>
		dispatchLoginEvent(ctx, session, payload, options, deps.openBrowser, browserAbort.signal),
	);
	try {
		const res =
			options?.manualCallback !== undefined
				? await login.startLogin(loginId, p.provider, { manualCallback: options.manualCallback })
				: await login.startLogin(loginId, p.provider);
		if (!res.ok) {
			throw new NshHostError("AUTH_FAILED", sanitizeAuthError(res.error, "Authorization incomplete"));
		}
		session.completed = true;
	} catch (error) {
		if (error instanceof NshHostError) throw error;
		throw new NshHostError("AUTH_FAILED", sanitizeAuthError(error, "Authorization incomplete"));
	} finally {
		off();
		controller.signal.removeEventListener("abort", onCancel);
		session.cancelled = true;
		browserAbort.abort();
		if (!session.completed) controller.abort();
		clearSessionPrompts(ctx, session);
		active.delete(loginId);
	}
}

async function handleRespondAuthPrompt(
	ctx: Pick<NshHostContext, "backend">,
	active: ReadonlyMap<string, ActiveOAuthSession>,
	relayLoopback: NonNullable<OAuthSessionDeps["relayLoopback"]>,
	rawInput: unknown,
	rawValue?: unknown,
): Promise<RespondAuthPromptResult> {
	const args = parseRespondArgs(rawInput, rawValue);
	const trimmed = args.value.trim();
	if (
		!trimmed ||
		trimmed.length > MAX_PROMPT_VALUE_LEN ||
		hasControlChar(trimmed, { includeLineSeparators: true })
	) {
		throw new NshHostError("INVALID_ARGS", "请输入有效的授权码或回调地址");
	}
	const session = findActiveSession(active, args);
	if (!session) throw new NshHostError("NOT_FOUND", "当前没有进行中的登录会话");
	const promptId = args.promptId
		? session.pendingPrompts.has(args.promptId)
			? args.promptId
			: null
		: [...session.pendingPrompts].at(-1);
	if (promptId === null) throw new NshHostError("NOT_FOUND", "该授权提示已失效或已完成");
	if (promptId) {
		session.pendingPrompts.delete(promptId);
		ctx.backend.login?.respond(session.loginId, promptId, trimmed);
		return { ok: true, via: "prompt" };
	}
	if (!session.loopbackTarget) {
		throw new NshHostError(
			"INVALID_ARGS",
			"当前登录未开启本地回调端口，请切换「手动授权码模式」或粘贴有效回调地址",
		);
	}
	if (session.relayInFlight) throw new NshHostError("INVALID_ARGS", "回调正在提交中，请稍候");
	const { search } = validateLoopbackCallbackUrl(trimmed, session.loopbackTarget, session.expectedState);
	session.relayInFlight = true;
	try {
		await relayLoopback(session.loopbackTarget, search, { signal: session.controller.signal });
	} finally {
		session.relayInFlight = false;
	}
	return { ok: true, via: "loopback" };
}

export function createOAuthSessionManager(
	ctx: Pick<NshHostContext, "backend" | "emitEvent" | "onClose">,
	deps: OAuthSessionDeps = {},
): OAuthSessionManager {
	const active = new Map<string, ActiveOAuthSession>();
	const relayLoopback = deps.relayLoopback ?? sendPinnedLoopbackCallback;
	const cancelAuthorize = (rawProvider?: unknown): CancelAuthorizeResult => {
		const provider =
			typeof rawProvider === "string" && rawProvider.trim()
				? normalizeAntigravityProviderId(rawProvider)
				: undefined;
		const targets = [...active.values()].filter(
			(s) => !s.cancelled && (!provider || s.provider === provider),
		);
		for (const session of targets) {
			session.cancelled = true;
			active.delete(session.loginId);
			session.controller.abort();
			clearSessionPrompts(ctx, session);
			ctx.backend.login?.cancel(session.loginId);
		}
		return { ok: true, cancelled: targets.length > 0 };
	};
	ctx.onClose?.(() => cancelAuthorize());
	return {
		authorize: (p, options) => runOAuthAuthorize(ctx, active, deps, p, options),
		respondAuthPrompt: (rawInput, rawValue) =>
			handleRespondAuthPrompt(ctx, active, relayLoopback, rawInput, rawValue),
		cancelAuthorize,
	};
}
