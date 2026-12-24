import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { classifyRecallError, createClassifierStopError } from "./recall-errors.ts";
import { evaluateRecallGate, runRecallGateEvaluation } from "./recall-gate-eval.ts";
import { runPreTurnRecall } from "./recall-hooks.ts";

function makePi(): ExtensionAPI {
	return {
		events: { on: () => () => undefined, emit: vi.fn() },
		appendEntry: vi.fn(),
	} as unknown as ExtensionAPI;
}

describe("recall gate dimension evaluation", () => {
	it("keeps confident dimensions while only falling back uncertain session dimensions", () => {
		expect(
			evaluateRecallGate({
				needVault: { value: false, confidence: 0.94 },
				needSessionRecall: { value: true, confidence: 0.91 },
				needTemporal: { value: false, confidence: 0.53 },
			}),
		).toEqual({
			needVault: false,
			needSessionRecall: true,
			needTemporal: true,
			uncertain: ["needTemporal"],
		});
	});

	it("keeps Vault gated off and falls back to local recall when the model is unavailable", () => {
		expect(evaluateRecallGate(undefined)).toEqual({
			needVault: false,
			needSessionRecall: true,
			needTemporal: true,
			uncertain: ["needVault", "needSessionRecall", "needTemporal"],
		});
	});
});

describe("P1-2: classifier stopReason error mapping & laya-local cold-start recovery", () => {
	it("maps stopReason aborted and error accurately instead of mislabeling as parse_error", () => {
		expect(classifyRecallError(createClassifierStopError("aborted", "request timed out"))).toBe("timeout");
		expect(classifyRecallError(createClassifierStopError("aborted", "user cancelled"))).toBe("aborted");
		expect(classifyRecallError(createClassifierStopError("error", "ECONNREFUSED 127.0.0.1"))).toBe(
			"model_unavailable",
		);
		expect(classifyRecallError(createClassifierStopError("error", "request deadline timeout"))).toBe(
			"timeout",
		);
		expect(classifyRecallError(createClassifierStopError("error", "invalid JSON schema"))).toBe(
			"parse_error",
		);
	});

	it("does not misreport stopReason=aborted or error from registry.classify as parse_error", async () => {
		const makeCtx = (stopReason: "aborted" | "error", errorMessage: string) =>
			({
				cwd: "/tmp/proj",
				modelRegistry: {
					findOfType: () => ({ id: "drone-laya-zh-en-v1", provider: "laya-local" }),
					getApiKeyForProvider: async () => "local-token",
					classify: vi.fn(async () => ({ stopReason, errorMessage, answers: {} })),
				},
			}) as unknown as ExtensionContext;

		const abortedRes = await runPreTurnRecall(
			makePi(),
			makeCtx("aborted", "timed out waiting for worker"),
			{ threshold: 0.6, jev: { provider: "laya-local", model: "drone-laya-zh-en-v1" } },
			"Check protocol",
			[],
			[{ type: "message", message: { role: "assistant", content: "hi" } }],
			undefined,
			{ budgetMs: 800 },
		);
		expect(abortedRes.recallGate?.errorKind).toBe("timeout");

		const unavailableRes = await runPreTurnRecall(
			makePi(),
			makeCtx("error", "Laya worker cold-starting (503)"),
			{ threshold: 0.6, jev: { provider: "laya-local", model: "drone-laya-zh-en-v1" } },
			"Check protocol",
			[],
			[{ type: "message", message: { role: "assistant", content: "hi" } }],
		);
		expect(unavailableRes.recallGate?.errorKind).toBe("model_unavailable");
	});
});

describe("P1-2: laya-local per-question recovery", () => {
	it("recovers missing laya-local batch answers via bounded per-question fallback", async () => {
		const classify = vi.fn(
			async (
				_state: Readonly<Record<string, string>>,
				questions: Readonly<Record<string, unknown>>,
			): Promise<Record<string, { value: boolean; confidence: number }>> => {
				const keys = Object.keys(questions);
				if (keys.length === 3) {
					return {
						needVault: { value: true, confidence: 0.92 },
						needSessionRecall: { value: false, confidence: 0.88 },
					};
				}
				return { needTemporal: { value: false, confidence: 0.91 } };
			},
		);

		const res = await runRecallGateEvaluation(makePi(), classify, {
			gateTraceId: "trace-partial",
			modelLabel: "laya-local/drone-laya-zh-en-v1",
			engine: "laya-local",
			promptText: "Check our DESeq2 notes",
			projectTags: "project:test",
			branch: [],
			remainingMs: () => 5_000,
		});

		expect(classify).toHaveBeenCalledTimes(2);
		expect(res.recallGate.errorKind).toBeUndefined();
		expect(res.recallGate.fallbackReason).toBeUndefined();
		expect(res.decisions).toEqual({
			needVault: true,
			needSessionRecall: false,
			needTemporal: false,
			uncertain: [],
		});
	});

	it("recovers from a transient laya-local batch failure on turn 1 via per-question fallback", async () => {
		let calls = 0;
		const classify = vi.fn(
			async (
				_state: Readonly<Record<string, string>>,
				questions: Readonly<Record<string, unknown>>,
			): Promise<Record<string, { value: boolean; confidence: number }>> => {
				calls += 1;
				const keys = Object.keys(questions);
				if (calls === 1 && keys.length === 3) {
					throw new SyntaxError("Transient malformed batch output");
				}
				return Object.fromEntries(keys.map((key) => [key, { value: key === "needVault", confidence: 0.9 }]));
			},
		);

		const res = await runRecallGateEvaluation(makePi(), classify, {
			gateTraceId: "trace-transient",
			modelLabel: "laya-local/drone-laya-zh-en-v1",
			engine: "laya-local",
			promptText: "Check vault notes",
			projectTags: "project:test",
			branch: [],
			remainingMs: () => 5_000,
		});

		expect(classify).toHaveBeenCalledTimes(4);
		expect(res.recallGate.errorKind).toBeUndefined();
		expect(res.recallGate.fallbackReason).toBeUndefined();
		expect(res.decisions).toEqual({
			needVault: true,
			needSessionRecall: false,
			needTemporal: false,
			uncertain: [],
		});
	});
});
