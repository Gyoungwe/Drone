import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import type { BoolClassifier } from "../src/router/recall-candidates.ts";
import {
	RECALL_CANDIDATES_CHANNEL,
	type RecallCandidatesRequest,
	runPreTurnRecall,
} from "../src/router/recall-hooks.ts";

function makePi(): ExtensionAPI {
	const listeners = new Map<string, ((payload: unknown) => void)[]>();
	return {
		events: {
			on: (channel: string, listener: (payload: unknown) => void) => {
				const handlers = listeners.get(channel) ?? [];
				handlers.push(listener);
				listeners.set(channel, handlers);
				return () => handlers.splice(handlers.indexOf(listener), 1);
			},
			emit: (channel: string, payload: unknown) => {
				for (const listener of listeners.get(channel) ?? []) listener(payload);
			},
		},
		appendEntry: () => undefined,
	} as unknown as ExtensionAPI;
}

function makeContext(): ExtensionContext {
	return {
		cwd: "/tmp/project",
		modelRegistry: {
			findOfType: () => undefined,
			getApiKeyForProvider: async () => undefined,
			classify: vi.fn(),
		},
	} as unknown as ExtensionContext;
}

it("does not retrieve or rerank probe candidates when every recall dimension is rejected", async () => {
	const pi = makePi();
	const requests: RecallCandidatesRequest[] = [];
	pi.events.on(RECALL_CANDIDATES_CHANNEL, (raw) => {
		const request = raw as RecallCandidatesRequest;
		requests.push(request);
		request.setHasVault?.(true);
		request.add([{ id: "probe-only", summary: "must not rerank", source: "memory", projectScoped: true }]);
	});
	const classifier: BoolClassifier = vi.fn(
		async (
			_state: Readonly<Record<string, string>>,
			questions: Readonly<Record<string, unknown>>,
		): Promise<Record<string, { value: boolean; confidence: number }> | undefined> => {
			if (questions.needVault)
				return {
					needVault: { value: false, confidence: 0.95 },
					needSessionRecall: { value: false, confidence: 0.94 },
					needTemporal: { value: false, confidence: 0.93 },
				};
			return { c0: { value: true, confidence: 0.99 } };
		},
	);

	const pre = await runPreTurnRecall(
		pi,
		makeContext(),
		{
			threshold: 0.6,
			jev: { provider: "typesafe", model: "jev-latest", recallGate: true, recallRerank: true },
		},
		"普通问题",
		[],
		[],
		classifier,
	);

	expect(pre.contextBlock).toBeUndefined();
	expect(pre.trace.injectedCandidates).toEqual([]);
	expect(classifier).toHaveBeenCalledTimes(1);
	expect(requests).toHaveLength(1);
	expect(requests[0]).toMatchObject({
		needVault: false,
		needSessionRecall: false,
		needTemporal: false,
		includeMemory: false,
	});
});
