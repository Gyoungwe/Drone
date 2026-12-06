import { type BackendServices, canonicalProjectId } from "@drone/backend";
import { SubagentsContract } from "@drone/shared";
import { bindContract, type ContractImplementation } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

const SUBAGENTS_MUTATIONS = new Set(["dispatch", "abort"]);

type HostEventPublisher = { publish(topic: string, payload: unknown): void };

function resolveHostEvents(
	sessions: Partial<BackendServices["sessions"]> | undefined,
): HostEventPublisher | undefined {
	if (!sessions || typeof sessions !== "object" || !("hostEvents" in sessions)) return undefined;
	const candidate = sessions.hostEvents;
	return candidate &&
		typeof candidate === "object" &&
		"publish" in candidate &&
		typeof candidate.publish === "function"
		? (candidate as HostEventPublisher)
		: undefined;
}

/**
 * 子智能体面板（会话内专属派发）：可用列表 / 派发 / 中止 / 本会话运行，四条通道全部 1:1 透传
 * `subagents`（校验、排队、结果入会话都在 backend 的 SubagentPanelService）。
 */
export function registerSubagentsIpc(
	services: Pick<BackendServices, "subagents"> & Partial<Pick<BackendServices, "sessions">>,
): void {
	const { subagents } = services;
	const hostEvents = resolveHostEvents(services.sessions);
	const implementation: ContractImplementation<typeof SubagentsContract> = {
		list: (sessionId) => subagents.listSession(sessionId),
		dispatch: async (sessionId, input) => {
			const receipt = await subagents.dispatch(sessionId, input);
			const cwd = receipt.runs[0]?.cwd;
			if (hostEvents && typeof cwd === "string" && cwd.length > 0) {
				try {
					hostEvents.publish("inquiry.decision", {
						id: `subagent-dispatch:${receipt.runs.map((run) => run.runId).join(",") || sessionId}`,
						kind: "subagent-dispatch",
						summary: `Dispatched ${receipt.runs.length} subagent run(s)`,
						basis: receipt.runs.map((run) => run.runId),
						projectId: canonicalProjectId(cwd),
						at: new Date().toISOString(),
					});
				} catch {
					// Host event publishing is advisory and must not fail subagent dispatch.
				}
			}
			return receipt;
		},
		abort: (runId) => subagents.abort(runId),
		runs: (sessionId) => subagents.listRuns(sessionId),
	};
	bindContract(SubagentsContract, implementation, {
		beforeInvoke: (event, _contract, method) => {
			if (SUBAGENTS_MUTATIONS.has(method)) assertMainFrame(event, "Subagents", method);
		},
	});
}
