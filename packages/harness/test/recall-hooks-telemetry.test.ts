import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	DECISION_CORPUS_CHANNEL,
	RECALL_CANDIDATES_CHANNEL,
	type RecallCandidatesRequest,
	runPreTurnRecall,
} from "../src/router/recall-hooks.ts";
import { buildContextRecallEntry } from "../src/router/recall-telemetry.ts";

function makePi() {
	const listeners = new Map<string, Array<(payload: unknown) => void>>();
	const pi = {
		events: {
			on: (channel: string, callback: (payload: unknown) => void) => {
				const callbacks = listeners.get(channel) ?? [];
				callbacks.push(callback);
				listeners.set(channel, callbacks);
				return () => undefined;
			},
			emit: (channel: string, payload: unknown) => {
				for (const callback of listeners.get(channel) ?? []) callback(payload);
			},
		},
	};
	return pi as unknown as ExtensionAPI;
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

const enabledSettings = {
	threshold: 0.6,
	jev: { provider: "typesafe", model: "jev-latest", recallGate: true },
};

describe("recall telemetry", () => {
	it("passes backend first-turn counts into the harness recall result", async () => {
		const pi = makePi();
		const stats = { durableCount: 2, observationCount: 3, knowledgeCount: 1 };
		pi.events.on(RECALL_CANDIDATES_CHANNEL, (raw) => {
			(raw as RecallCandidatesRequest).setMemoryStats?.(stats);
		});
		const pre = await runPreTurnRecall(
			pi,
			makeContext(),
			enabledSettings,
			"Check prior analysis",
			[],
			[],
			async () => ({
				needVault: { value: false, confidence: 0.9 },
				needSessionRecall: { value: false, confidence: 0.9 },
				needTemporal: { value: false, confidence: 0.9 },
			}),
		);

		expect(pre.memoryStats).toEqual(stats);
		expect(buildContextRecallEntry(pre)).toMatchObject(stats);
	});

	it("records safe error kind and latency when the recall gate times out", async () => {
		const pi = makePi();
		const events: unknown[] = [];
		pi.events.on(DECISION_CORPUS_CHANNEL, (event) => events.push(event));
		const timeout = new Error("provider response contained private text");
		timeout.name = "TimeoutError";
		const pre = await runPreTurnRecall(
			pi,
			makeContext(),
			enabledSettings,
			"Check prior analysis",
			[],
			[],
			async () => {
				throw timeout;
			},
		);

		expect(pre.recallGate).toMatchObject({ errorKind: "timeout" });
		expect(events[0]).toMatchObject({ errorKind: "timeout", latencyMs: expect.any(Number) });
		expect(JSON.stringify(events)).not.toContain("private text");
	});
});
