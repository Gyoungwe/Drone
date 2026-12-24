import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import {
	BRIEFS,
	type BriefQuery,
	HARNESS_CONFIG,
	type HarnessConfigQuery,
	RSI_GATE,
	type RsiGateQuery,
	type ServiceRequest,
	SUMMARIZE,
	singleReply,
} from "@gyoungwe/drone-contracts";
import {
	CONFIRM_PERMISSION,
	EVALUATE_PERMISSION,
	type EvaluatePermission,
} from "@gyoungwe/drone-contracts/permissions";
import { type BriefInput, briefsFile, createBriefService, createBriefStore } from "./briefs/index.ts";
import { configStore } from "./custom-override/store.ts";
import { evaluatePermissionCall } from "./permissions/evaluate.ts";
import { createGateEvalOptions } from "./permissions/extension.ts";
import { evaluateHarnessPatchGate } from "./rsi/regression-gate.ts";

/** Explicit entry on an isolated Pi bus, never registered on a normal session bus. */
export default function services(pi: ExtensionAPI) {
	const bus = pi.events;
	async function ask<T>(topic: string, data: unknown) {
		const replies: Promise<unknown>[] = [];
		bus.emit(topic, { data, reply: (result: Promise<unknown>) => replies.push(result) });
		return singleReply<T>(topic, replies);
	}
	function respond<T>(topic: string, handle: (q: T) => unknown) {
		bus.on(topic, (raw) => {
			const { reply, data } = raw as ServiceRequest<T>;
			reply(Promise.resolve().then(() => handle(data)));
		});
	}
	let briefs: ReturnType<typeof createBriefService> | undefined;
	respond(BRIEFS, (q: BriefQuery<BriefInput>) => {
		briefs ??= createBriefService({
			store: createBriefStore(briefsFile(q.agentDir)),
			complete: (...args) => ask<string | null>(SUMMARIZE, args),
		});
		return q.op === "set" ? briefs.set(q.key, q.zh) : briefs[q.op](q.items);
	});
	respond(HARNESS_CONFIG, (q: HarnessConfigQuery) => {
		const store = configStore(q.agentDir, q.projectCwd);
		if (q.op === "get") return store.get();
		if (q.op === "save") return store.save(q.scope, q.override, q.summary);
		if (q.op === "reset") return store.reset(q.scope, q.section);
		return store.rollback(q.scope, q.historyId);
	});
	respond(RSI_GATE, (q: RsiGateQuery) =>
		evaluateHarnessPatchGate({
			baseGlobalOverride: q.baseGlobalOverride,
			baseProjectOverride: q.baseProjectOverride,
			scope: q.scope,
			patch: q.patch,
			layer2Cases: q.layer2Cases,
			newFailureCases: q.newFailureCases,
			requiresLayaEval: q.requiresLayaEval,
			layaOnline: q.layaOnline,
		}),
	);
	let gate: ReturnType<typeof createGateEvalOptions> | undefined;
	respond(EVALUATE_PERMISSION, (q: EvaluatePermission<ToolCallEvent, ExtensionContext>) => {
		const { projectRoot, mode, manualProjectEdits, irreversibleMode } = q;

		gate ??= createGateEvalOptions(
			q.agentDir,
			() => projectRoot,
			{ mode, manualProjectEdits, irreversibleMode },
			q.interactive ? (...args) => ask<boolean>(CONFIRM_PERMISSION, args) : undefined,
		);
		return evaluatePermissionCall(q.event, q.ctx, {
			...gate,
			projectRoot: () => projectRoot,
			getMode: () => mode,
			manualProjectEdits: () => manualProjectEdits,
			irreversibleMode: () => irreversibleMode,
			...(q.mcpToolMeta ? { getMcpToolMeta: () => q.mcpToolMeta } : {}),
		});
	});
}
