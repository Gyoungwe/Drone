import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import {
	RECALL_CANDIDATES_CHANNEL,
	type RecallCandidatesRequest,
	runPreTurnRecall,
} from "../src/router/recall-hooks.ts";

function fakePi(): ExtensionAPI {
	const listeners = new Map<string, Array<(payload: unknown) => void>>();
	return {
		events: {
			on: (channel: string, callback: (payload: unknown) => void) =>
				listeners.set(channel, [...(listeners.get(channel) ?? []), callback]),
			emit: (channel: string, payload: unknown) =>
				listeners.get(channel)?.forEach((callback) => {
					callback(payload);
				}),
		},
		appendEntry: () => undefined,
	} as unknown as ExtensionAPI;
}

it("does not rerank probe candidates when every recall dimension confidently declines", async () => {
	const pi = fakePi();
	pi.events.on(RECALL_CANDIDATES_CHANNEL, (raw) => {
		const request = raw as RecallCandidatesRequest;
		request.add([{ id: "project-memory", summary: "项目观察记录", source: "memory", projectScoped: true }]);
		request.waitUntil?.(Promise.resolve());
	});
	const classifier = vi.fn(
		async (_state: Readonly<Record<string, string>>, questions: Readonly<Record<string, unknown>>) =>
			Object.fromEntries(Object.keys(questions).map((key) => [key, { value: false, confidence: 0.96 }])),
	);
	const context = { cwd: "/tmp/project", modelRegistry: {} } as unknown as ExtensionContext;
	const result = await runPreTurnRecall(
		pi,
		context,
		{
			threshold: 0.6,
			jev: { provider: "typesafe", model: "jev-latest", recallGate: true, recallRerank: true },
		},
		"本轮继续处理",
		[],
		[],
		classifier,
	);
	expect(result.trace.injectedCandidates).toEqual([]);
	expect(classifier).toHaveBeenCalledTimes(1);
});
