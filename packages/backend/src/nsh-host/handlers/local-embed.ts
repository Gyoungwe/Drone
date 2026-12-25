import type {
	LocalEmbedStatusSnapshot,
	LocalEmbedUnloadResult,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { unavailableLocalEmbedStatus } from "../../extensions/local-embed-host";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_LOCAL_EMBED_MODELS = new Set(["multilingual-e5-small", "bge-small-zh-v1.5"]);
const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function assertPlainOptions(args: readonly unknown[], allowModelId: boolean): { readonly modelId?: string } {
	if (args.length === 0) return {};
	if (args.length > 1) throw new NshHostError("INVALID_ARGS", "Unexpected extra arguments");
	const raw = args[0];
	if (raw === undefined) return {};
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new NshHostError("INVALID_ARGS", "Expected options object");
	}
	const proto = Object.getPrototypeOf(raw);
	if (proto !== Object.prototype) {
		throw new NshHostError("INVALID_ARGS", "Invalid options prototype");
	}
	for (const key of Reflect.ownKeys(raw)) {
		if (typeof key !== "string") {
			throw new NshHostError("INVALID_ARGS", "Unsupported symbol property");
		}
		if (FORBIDDEN_KEYS.has(key)) {
			throw new NshHostError("INVALID_ARGS", `Forbidden property key: ${key}`);
		}
		if (!allowModelId || key !== "modelId") {
			throw new NshHostError("INVALID_ARGS", `Unsupported parameter: ${key}`);
		}
	}
	if (!allowModelId || !Object.hasOwn(raw, "modelId")) return {};
	const modelId = (raw as Record<string, unknown>).modelId;
	if (modelId === undefined) return {};
	if (typeof modelId !== "string") throw new NshHostError("INVALID_ARGS", "modelId must be a string");
	const trimmed = modelId.trim();
	if (
		!trimmed ||
		FORBIDDEN_KEYS.has(trimmed) ||
		trimmed.includes("..") ||
		trimmed.includes("/") ||
		trimmed.includes("\\") ||
		trimmed.includes("\0") ||
		trimmed.includes("://") ||
		!SAFE_MODEL_ID_RE.test(trimmed) ||
		!ALLOWED_LOCAL_EMBED_MODELS.has(trimmed)
	) {
		throw new NshHostError(
			"INVALID_ARGS",
			`Invalid or unsupported local embed modelId: ${trimmed.slice(0, 64)}`,
		);
	}
	return { modelId: trimmed };
}

function resolveBridge(ctx: NshHostContext) {
	return ctx.backend.localEmbed;
}

/**
 * Registers backward-compatible NSH RPC handlers for the host-managed 384-dim local embedding worker:
 * `settings.localEmbedStatus`, `settings.localEmbedInstall`, `settings.localEmbedUpdate`,
 * and `settings.localEmbedUnload`.
 */
export function createLocalEmbedHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const emitProgress = (status: LocalEmbedStatusSnapshot) => {
		ctx.emitEvent({ type: "local_embed_progress", status });
	};

	return {
		"settings.localEmbedStatus": async (...args): Promise<LocalEmbedStatusSnapshot> => {
			assertPlainOptions(args, false);
			const bridge = resolveBridge(ctx);
			return bridge ? bridge.getStatusSnapshot() : unavailableLocalEmbedStatus("service-unavailable");
		},
		"settings.localEmbedInstall": async (...args): Promise<LocalEmbedStatusSnapshot> => {
			const opts = assertPlainOptions(args, true);
			const bridge = resolveBridge(ctx);
			if (!bridge) return unavailableLocalEmbedStatus("service-unavailable");
			return bridge.install(emitProgress, opts);
		},
		"settings.localEmbedUpdate": async (...args): Promise<LocalEmbedStatusSnapshot> => {
			const opts = assertPlainOptions(args, true);
			const bridge = resolveBridge(ctx);
			if (!bridge) return unavailableLocalEmbedStatus("service-unavailable");
			return bridge.update(emitProgress, opts);
		},
		"settings.localEmbedUnload": async (...args): Promise<LocalEmbedUnloadResult> => {
			assertPlainOptions(args, false);
			const bridge = resolveBridge(ctx);
			if (!bridge) {
				return { unloaded: false, status: unavailableLocalEmbedStatus("service-unavailable") };
			}
			return bridge.unload();
		},
	};
}
