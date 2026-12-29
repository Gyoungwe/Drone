import type { LsCompatCompleter } from "../plugins/ls-compat-shim";
import type { SessionService } from "../session-service";
import { disableThinkingOptions } from "../settings/provider-probe-error";
import { defaultLanEndpointGuard } from "./lan-endpoint-guard";
import type { ModelRuntime } from "./sdk";

type RuntimeModel = Parameters<ModelRuntime["completeSimple"]>[0];

export interface LsCompatHostSessionsLike {
	readonly registry?: Pick<SessionService["registry"], "get" | "list">;
	readonly models?: Pick<SessionService["models"], "getSummaryModel">;
	getModelRuntime(): Promise<
		Pick<ModelRuntime, "getModel" | "completeSimple"> & {
			getAvailable?: () => Promise<readonly RuntimeModel[]> | readonly RuntimeModel[];
		}
	>;
}

const MAX_LS_COMPLETION_TOKENS = 4_096;

function parseProviderModelRef(ref: string | undefined): { provider: string; modelId: string } | null {
	const trimmed = ref?.trim() ?? "";
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash >= trimmed.length - 1) return null;
	return { provider: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
}

async function resolveTargetModel(
	sessions: LsCompatHostSessionsLike,
	runtime: Awaited<ReturnType<LsCompatHostSessionsLike["getModelRuntime"]>>,
	requestedModel: string,
	sessionId?: string,
): Promise<RuntimeModel | undefined> {
	const explicitRef = parseProviderModelRef(requestedModel);
	if (explicitRef) {
		const exact = runtime.getModel(explicitRef.provider, explicitRef.modelId);
		if (exact) return exact as RuntimeModel;
	}
	if (sessionId) {
		const sessionModel = sessions.registry?.get(sessionId)?.session.model;
		if (sessionModel) return sessionModel as RuntimeModel;
	}
	const summaryRef = parseProviderModelRef(await sessions.models?.getSummaryModel().catch(() => undefined));
	if (summaryRef) {
		const summary = runtime.getModel(summaryRef.provider, summaryRef.modelId);
		if (summary) return summary as RuntimeModel;
	}
	for (const entry of sessions.registry?.list() ?? []) {
		if (entry.session.model) return entry.session.model as RuntimeModel;
	}
	const available = (await runtime.getAvailable?.()) ?? [];
	return available[0];
}

/**
 * Bridges `ls-compat-shim` Connect-JSON `GetModelResponse` calls directly onto Drone's host
 * `ModelRuntime.completeSimple` pipeline with zero credential exposure to child processes.
 */
export function createHostLsCompatCompleter(
	sessions: LsCompatHostSessionsLike | undefined,
): LsCompatCompleter | undefined {
	if (!sessions) return undefined;
	return async (prompt, { model, signal, sessionId }) => {
		if (signal.aborted) throw signal.reason ?? new Error("LS compat completion aborted");
		const runtime = await sessions.getModelRuntime();
		const targetModel = await resolveTargetModel(sessions, runtime, model, sessionId);
		if (!targetModel) {
			throw new Error("No active or available model configured for LS compat completion");
		}
		await defaultLanEndpointGuard.assertReachable((targetModel as { readonly baseUrl?: string }).baseUrl, {
			signal,
		});
		const response = await runtime.completeSimple(
			targetModel,
			{ messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
			{
				maxTokens: MAX_LS_COMPLETION_TOKENS,
				maxRetries: 0,
				signal,
				...disableThinkingOptions(targetModel),
			},
		);
		if (response.stopReason === "error" || response.stopReason === "aborted") {
			throw new Error(
				String(response.errorMessage || `LS model completion ${response.stopReason}`).slice(0, 300),
			);
		}
		return response.content
			.flatMap((part) => (part.type === "text" ? [part.text] : []))
			.join("\n")
			.trim();
	};
}
