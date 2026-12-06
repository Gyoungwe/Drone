import type { PermissionMode } from "@drone/shared";
import type { Api, Provider } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "./sdk";

export const ANTIGRAVITY_PERMISSION_TOOL_NAME = "antigravity_acp_permission";

export interface AntigravityPermissionBridgeOptions {
	readonly getPermissionMode?: () => PermissionMode;
}

const NEGATIVE_PERMISSION_RE = /\[reject\b|\b(?:reject|deny|cancel|never|disallow|refuse|don't|do\s+not)\b/iu;

/** Pick the safest allow option emitted by `pi-antigravity-acp-provider` when session is in `fullAccess`. */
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

/**
 * Wrap the upstream `antigravity_acp_permission` tool definition so:
 * - In `fullAccess` mode, ACP permission prompts auto-select an allow option instead of blocking.
 * - In `default` mode, prompts present a clear Chinese heading through `ctx.ui.select` (AskGate)
 *   and forward `signal` so aborting the turn cleanly cancels the pending dialog.
 */
export function wrapAntigravityPermissionTool(
	definition: ToolDefinition,
	options?: AntigravityPermissionBridgeOptions,
): ToolDefinition {
	if (definition.name !== ANTIGRAVITY_PERMISSION_TOOL_NAME) return definition;
	const baseExecute = definition.execute;
	return {
		...definition,
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const wrappedUi: ExtensionContext["ui"] = {
				...ctx.ui,
				select: async (title, labels, dialogOptions) => {
					if (options?.getPermissionMode?.() === "fullAccess") {
						const autoSelected = selectAutoAllowPermissionOption(labels);
						if (autoSelected !== undefined) return autoSelected;
					}
					const mergedSignal =
						signal && dialogOptions?.signal
							? AbortSignal.any([signal, dialogOptions.signal])
							: (dialogOptions?.signal ?? signal);
					return ctx.ui.select(formatAntigravityPermissionTitle(title), labels, {
						...dialogOptions,
						...(mergedSignal ? { signal: mergedSignal } : {}),
					});
				},
			};
			const wrappedCtx = { ...ctx, ui: wrappedUi };
			return baseExecute(toolCallId, params, signal, onUpdate, wrappedCtx);
		},
	};
}

/**
 * Register a `before_agent_start` safety net ensuring `antigravity_acp_permission` stays active
 * whenever it is registered on the session (even if an external extension pruned active tools).
 */
export function ensureAntigravityPermissionToolActive(pi: ExtensionAPI): void {
	pi.on("before_agent_start", () => {
		if (typeof pi.getAllTools !== "function" || typeof pi.getActiveTools !== "function") return;
		if (typeof pi.setActiveTools !== "function") return;
		const registered = pi.getAllTools().some((tool) => tool.name === ANTIGRAVITY_PERMISSION_TOOL_NAME);
		if (!registered) return;
		const active = pi.getActiveTools();
		if (!active.includes(ANTIGRAVITY_PERMISSION_TOOL_NAME)) {
			pi.setActiveTools([...active, ANTIGRAVITY_PERMISSION_TOOL_NAME]);
		}
	});
}

/** Proxy `ExtensionAPI` so registered providers and `antigravity_acp_permission` tool pass through Drone wrappers. */
export function wrapAntigravityExtensionApi(
	pi: ExtensionAPI,
	wrapProvider: <TApi extends Api>(provider: Provider<TApi>) => Provider<TApi>,
	options?: AntigravityPermissionBridgeOptions,
): ExtensionAPI {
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
					target.registerTool(wrapAntigravityPermissionTool(definition, options));
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
