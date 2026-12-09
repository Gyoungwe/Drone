import { dirname } from "node:path";
import type { PermissionMode } from "@drone/shared";
import type { Api, Provider } from "@earendil-works/pi-ai";
import { ANTIGRAVITY_ACP_PROVIDER_ID } from "./antigravity-acp-auth";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "./sdk";

export const ANTIGRAVITY_PERMISSION_TOOL_NAME = "antigravity_acp_permission";
export const SESSION_ALLOW_DIR_LABEL = "本次会话始终允许该目录（仅当前会话有效）";
export const SESSION_ALLOW_KIND_LABEL = "本次会话始终允许此类操作（仅当前会话有效）";

export interface AntigravityPermissionBridgeOptions {
	readonly getPermissionMode?: () => PermissionMode;
	/** Optional shared in-memory allowlist cleared on `session_shutdown`. */
	readonly sessionAllowSet?: Set<string>;
}

const NEGATIVE_PERMISSION_RE = /\[reject\b|\b(?:reject|deny|cancel|never|disallow|refuse|don't|do\s+not)\b/iu;
const HAS_SESSION_ALLOW_RE = /\[allow\s+(?:always|session)\b|\ballow\s+(?:always|for\s+session)\b|本次会话/iu;
const DESTRUCTIVE_RE =
	/\b(?:rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|git\s+reset\s+--hard|git\s+push\s+(?:--force|-f\b)|git\s+clean\s+-[a-z]*f|mkfs\b|dd\s+if=|sudo\b|chmod\s+(?:-R\s+)?777\s+\/)\b/iu;
const POSIX_PATH_RE =
	/(?:~\/|\/(?:Users|home|tmp|var|opt|private|Volumes|workspace|srv|mnt)\/)[^\s"'`<>|;,)）?？]+/u;
const WIN_PATH_RE = /[A-Za-z]:\\[^\s"'`<>|;,)）?？]+/u;
const FILE_EXT_RE = /\/[^/]+\.[A-Za-z0-9]{1,10}$/u;

const sessionAllowByManager = new WeakMap<object, Set<string>>();

function getSessionAllowSet(ctx: ExtensionContext, fallback: Set<string>): Set<string> {
	const manager = (ctx as { sessionManager?: unknown }).sessionManager;
	if (manager && typeof manager === "object") {
		const existing = sessionAllowByManager.get(manager);
		if (existing) return existing;
		const created = new Set<string>();
		sessionAllowByManager.set(manager, created);
		return created;
	}
	return fallback;
}

/** Clear in-memory session-scoped ACP allow rules for a session manager. */
export function clearAntigravitySessionPermissions(sessionManager?: unknown): void {
	if (sessionManager && typeof sessionManager === "object") {
		sessionAllowByManager.delete(sessionManager);
	}
}

/** Pick the safest allow option emitted by `pi-antigravity-acp-provider` when auto-allowing. */
export function selectAutoAllowPermissionOption(labels: readonly string[]): string | undefined {
	return (
		labels.find((label) => /\[allow\s+once\]/iu.test(label)) ??
		labels.find((label) => /\[allow\s+always\]/iu.test(label)) ??
		labels.find((label) => !NEGATIVE_PERMISSION_RE.test(label) && /\ballow\b/iu.test(label))
	);
}

/** Prefix raw ACP permission prompts with a clear Chinese heading while preserving exact option labels. */
export function formatAntigravityPermissionTitle(rawTitle: string): string {
	const trimmed = rawTitle.trim();
	if (!trimmed) return "Antigravity 请求操作授权";
	if (trimmed.startsWith("Antigravity 操作授权")) return trimmed;
	return `Antigravity 操作授权：${trimmed}`;
}

function collectParamText(params: unknown): string {
	if (!params || typeof params !== "object") return "";
	const values: string[] = [];
	for (const [key, val] of Object.entries(params as Record<string, unknown>)) {
		if (key === "requestId") continue;
		if (typeof val === "string" && val.trim()) values.push(val.trim());
	}
	return values.join(" ");
}

function extractDirectoryScope(text: string): string | undefined {
	const raw = text.match(POSIX_PATH_RE)?.[0] ?? text.match(WIN_PATH_RE)?.[0];
	if (!raw) return undefined;
	const cleaned = raw.replace(/[.,;:!?)\]}'"`]+$/u, "").replaceAll("\\", "/");
	const dir = FILE_EXT_RE.test(cleaned) ? dirname(cleaned) : cleaned;
	const normalized = dir.replace(/\/+$/u, "");
	const segments = normalized.split("/").filter(Boolean);
	if (segments.length < 2) return undefined;
	if (normalized === "/" || normalized === "~" || normalized === "/Users" || normalized === "/home") {
		return undefined;
	}
	return normalized;
}

export interface SessionPermissionScope {
	readonly key: string;
	readonly optionLabel: string;
}

/**
 * Derive an in-memory session-scoped permission key from an ACP prompt title and params.
 * Returns `null` for destructive or wildcard operations so they are never auto-allowed.
 */
export function deriveSessionPermissionScope(
	rawTitle: string,
	params?: unknown,
): SessionPermissionScope | null {
	const paramText = collectParamText(params);
	const combined = `${rawTitle}\n${paramText}`.trim();
	if (!combined || DESTRUCTIVE_RE.test(combined)) return null;
	const firstLine = rawTitle
		.trim()
		.replace(/^Antigravity 操作授权[:：]\s*/u, "")
		.split(/\r?\n/u)[0]
		?.trim();
	const opKind = (firstLine || "acp-tool")
		.replace(POSIX_PATH_RE, "<path>")
		.replace(WIN_PATH_RE, "<path>")
		.replaceAll(/\s+/g, " ")
		.toLowerCase()
		.slice(0, 64);
	const dir = extractDirectoryScope(combined);
	if (dir) {
		return { key: `dir:${opKind}:${dir}`, optionLabel: SESSION_ALLOW_DIR_LABEL };
	}
	return { key: `kind:${opKind}`, optionLabel: SESSION_ALLOW_KIND_LABEL };
}

/**
 * Wrap the upstream `antigravity_acp_permission` tool definition so:
 * - In `fullAccess` mode, ACP permission prompts auto-select an allow option instead of blocking.
 * - In `default` mode, prompts present a clear Chinese heading through `ctx.ui.select` (AskGate),
 *   augment single-use upstream options with an in-memory session-scoped allow choice (never persisted),
 *   and forward `signal` so aborting the turn cleanly cancels the pending dialog.
 */
export function wrapAntigravityPermissionTool(
	definition: ToolDefinition,
	options?: AntigravityPermissionBridgeOptions,
): ToolDefinition {
	if (definition.name !== ANTIGRAVITY_PERMISSION_TOOL_NAME) return definition;
	const baseExecute = definition.execute;
	const fallbackAllowSet = options?.sessionAllowSet ?? new Set<string>();
	return {
		...definition,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const allowSet = getSessionAllowSet(ctx, fallbackAllowSet);
			const wrappedUi: ExtensionContext["ui"] = {
				...ctx.ui,
				select: async (title, labels, dialogOptions) => {
					const autoAllow = selectAutoAllowPermissionOption(labels);
					if (options?.getPermissionMode?.() === "fullAccess" && autoAllow !== undefined) {
						return autoAllow;
					}
					const scope = autoAllow !== undefined ? deriveSessionPermissionScope(title, params) : null;
					if (scope && autoAllow !== undefined && allowSet.has(scope.key)) {
						return autoAllow;
					}
					const hasSessionAllow = labels.some((label) => HAS_SESSION_ALLOW_RE.test(label));
					const sessionOption =
						scope && autoAllow !== undefined && !hasSessionAllow ? scope.optionLabel : undefined;
					const displayLabels = sessionOption ? [...labels, sessionOption] : labels;
					const mergedSignal =
						signal && dialogOptions?.signal
							? AbortSignal.any([signal, dialogOptions.signal])
							: (dialogOptions?.signal ?? signal);
					const selected = await ctx.ui.select(formatAntigravityPermissionTitle(title), displayLabels, {
						...dialogOptions,
						...(mergedSignal ? { signal: mergedSignal } : {}),
					});
					if (sessionOption && selected === sessionOption && scope && autoAllow !== undefined) {
						allowSet.add(scope.key);
						return autoAllow;
					}
					return selected;
				},
			};
			const wrappedCtx = { ...ctx, ui: wrappedUi };
			return baseExecute(toolCallId, params, signal, onUpdate, wrappedCtx);
		},
	};
}

/**
 * Register a `before_agent_start` safety net that keeps `antigravity_acp_permission` active
 * only while the session's active model belongs to `antigravity-acp`, and removes it when
 * switching to another provider (Qwen/Claude/OpenAI/etc.). Clears session permissions on shutdown.
 */
export function ensureAntigravityPermissionToolActive(pi: ExtensionAPI, sessionAllowSet?: Set<string>): void {
	pi.on("before_agent_start", (_event, ctx) => {
		if (typeof pi.getAllTools !== "function" || typeof pi.getActiveTools !== "function") return;
		if (typeof pi.setActiveTools !== "function") return;
		const registered = pi.getAllTools().some((tool) => tool.name === ANTIGRAVITY_PERMISSION_TOOL_NAME);
		if (!registered) return;
		const modelProvider = (ctx as { model?: { provider?: unknown } } | undefined)?.model?.provider;
		const isAntigravityModel = modelProvider === ANTIGRAVITY_ACP_PROVIDER_ID;
		const active = pi.getActiveTools();
		const hasTool = active.includes(ANTIGRAVITY_PERMISSION_TOOL_NAME);
		if (isAntigravityModel) {
			if (!hasTool) pi.setActiveTools([...active, ANTIGRAVITY_PERMISSION_TOOL_NAME]);
		} else if (hasTool) {
			pi.setActiveTools(active.filter((name) => name !== ANTIGRAVITY_PERMISSION_TOOL_NAME));
		}
	});
	pi.on("session_shutdown", (_event, ctx) => {
		sessionAllowSet?.clear();
		clearAntigravitySessionPermissions((ctx as { sessionManager?: unknown } | undefined)?.sessionManager);
	});
}

/** Proxy `ExtensionAPI` so registered providers and `antigravity_acp_permission` tool pass through Drone wrappers. */
export function wrapAntigravityExtensionApi(
	pi: ExtensionAPI,
	wrapProvider: <TApi extends Api>(provider: Provider<TApi>) => Provider<TApi>,
	options?: AntigravityPermissionBridgeOptions,
): ExtensionAPI {
	const sharedAllowSet = options?.sessionAllowSet ?? new Set<string>();
	const wrappedOptions: AntigravityPermissionBridgeOptions = {
		...options,
		sessionAllowSet: sharedAllowSet,
	};
	if (typeof pi.on === "function") {
		pi.on("session_shutdown", (_event, ctx) => {
			sharedAllowSet.clear();
			clearAntigravitySessionPermissions((ctx as { sessionManager?: unknown } | undefined)?.sessionManager);
		});
	}
	return new Proxy(pi, {
		get(target, prop, receiver) {
			if (prop === "registerProvider") {
				return (first: unknown, second?: unknown) => {
					if (typeof first === "string") {
						target.registerProvider(first, second as Parameters<ExtensionAPI["registerProvider"]>[1]);
						return;
					}
					target.registerProvider(wrapProvider(first as Provider<Api>));
				};
			}
			if (prop === "registerTool") {
				return (definition: Parameters<ExtensionAPI["registerTool"]>[0]) =>
					target.registerTool(wrapAntigravityPermissionTool(definition, wrappedOptions));
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
