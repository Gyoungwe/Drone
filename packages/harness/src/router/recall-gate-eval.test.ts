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

describe("P1-2: abort, budget & stopReason hardening", () => {
	it("stops immediately on pre-aborted or mid-flight AbortSignal without extra calls", async () => {
		const controller = new AbortController();
		controller.abort();
		const classifyAborted = vi.fn(async () => ({ needVault: { value: true, confidence: 0.9 } }));
		const abortedRes = await runRecallGateEvaluation(makePi(), classifyAborted, {
			gateTraceId: "trace-aborted",
			modelLabel: "laya-local/drone-laya-zh-en-v1",
			engine: "laya-local",
			promptText: "Check notes",
			projectTags: "project:test",
			branch: [],
			remainingMs: () => 5_000,
			signal: controller.signal,
		});
		expect(classifyAborted).not.toHaveBeenCalled();
		expect(abortedRes.recallGate.errorKind).toBe("aborted");

		const midController = new AbortController();
		const midClassify = vi.fn(
			async (
				_state: Readonly<Record<string, string>>,
				questions: Readonly<Record<string, unknown>>,
			): Promise<Record<string, { value: boolean; confidence: number }>> => {
				if (Object.keys(questions).length === 3) {
					return { needVault: { value: true, confidence: 0.9 } };
				}
				midController.abort();
				return { needSessionRecall: { value: false, confidence: 0.9 } };
			},
		);
		const midRes = await runRecallGateEvaluation(makePi(), midClassify, {
			gateTraceId: "trace-mid-abort",
			modelLabel: "laya-local/drone-laya-zh-en-v1",
			engine: "laya-local",
			promptText: "Check notes",
			projectTags: "project:test",
			branch: [],
			remainingMs: () => 5_000,
			signal: midController.signal,
		});
		expect(midClassify).toHaveBeenCalledTimes(2);
		expect(midRes.recallGate.errorKind).toBe("aborted");
	});

	it("does not retry non-retryable model_unavailable or invoke classifier on negative budget", async () => {
		const errClassify = vi.fn(async () => {
			throw createClassifierStopError("error", "Laya worker 503");
		});
		const errRes = await runRecallGateEvaluation(makePi(), errClassify, {
			gateTraceId: "trace-unavail",
			modelLabel: "laya-local/drone-laya-zh-en-v1",
			engine: "laya-local",
			promptText: "Check notes",
			projectTags: "project:test",
			branch: [],
			remainingMs: () => 5_000,
		});
		expect(errClassify).toHaveBeenCalledTimes(1);
		expect(errRes.recallGate.errorKind).toBe("model_unavailable");

		const zeroClassify = vi.fn(async () => ({ needVault: { value: true, confidence: 0.9 } }));
		const zeroRes = await runPreTurnRecall(
			makePi(),
			{ cwd: "/tmp/proj", modelRegistry: {} } as unknown as ExtensionContext,
			{ threshold: 0.6, jev: { provider: "laya-local", model: "drone-laya-zh-en-v1" } },
			"Check protocol",
			[],
			[],
			zeroClassify,
			{ budgetMs: -50 },
		);
		expect(zeroClassify).not.toHaveBeenCalled();
		expect(zeroRes.recallGate?.errorKind).toBe("budget_exhausted");
	});
});

describe("P1-2: stopReason classification & secret scrubbing", () => {
	it("classifies timeout, length, max_tokens, unknown stopReasons and scrubs secrets/stacks from error messages", () => {
		expect(classifyRecallError(createClassifierStopError("timeout", "deadline"))).toBe("timeout");
		expect(classifyRecallError(createClassifierStopError("length", "truncated"))).toBe("parse_error");
		expect(classifyRecallError(createClassifierStopError("max_tokens", "truncated"))).toBe("parse_error");
		expect(classifyRecallError(createClassifierStopError("content_filter", "blocked"))).toBe("unknown");
		expect(classifyRecallError(createClassifierStopError("", undefined))).toBe("unknown");

		const scrubbed = createClassifierStopError(
			"error",
			"Failed with Authorization: Bearer sk-secret-token-1234567890\n    at secretFn (/Users/alice/internal.ts:42:1)",
		);
		expect(scrubbed.message).not.toContain("sk-secret-token-1234567890");
		expect(scrubbed.message).not.toContain("/Users/alice/internal.ts");

		const quotedBearer = createClassifierStopError(
			"error",
			'401 Unauthorized: Authorization: Bearer "my-secret-bearer-token-1234567890"',
		);
		expect(quotedBearer.message).not.toContain("my-secret-bearer-token-1234567890");

		const secretStopReason = createClassifierStopError(
			"error: Bearer sk-live-secret1234567890abcdef",
			undefined,
		);
		expect(secretStopReason.message).not.toContain("sk-live-secret1234567890abcdef");

		const bareCrStack = createClassifierStopError(
			"error",
			"500 Error\r    at secretFn (/Users/alice/internal.ts:42:1)",
		);
		expect(bareCrStack.message).not.toContain("/Users/alice/internal.ts");
	});
});

describe("Carbon R1: recall-gate extra keys & budget exhaustion", () => {
	it("extra keys do not mask missing gate dims, mid-recovery budget exhaustion records errorKind, and zero budget skips getApiKeyForProvider", async () => {
		let step = 0;
		const classifyExtra = vi.fn(
			async (
				_s: Readonly<Record<string, string>>,
				q: Readonly<Record<string, unknown>>,
			): Promise<Record<string, { value: boolean; confidence: number }>> => {
				step += 1;
				if (step === 1) {
					return {
						needVault: { value: true, confidence: 0.9 },
						extraNoiseKey: { value: true, confidence: 0.9 },
					};
				}
				if (q.needSessionRecall) return { needSessionRecall: { value: false, confidence: 0.9 } };
				const err = new Error("timed out");
				err.name = "TimeoutError";
				throw err;
			},
		);
		const extraRes = await runRecallGateEvaluation(makePi(), classifyExtra, {
			gateTraceId: "t-extra",
			modelLabel: "laya-local/v1",
			engine: "laya-local",
			promptText: "check",
			projectTags: "project:p",
			branch: [],
			remainingMs: () => 5_000,
		});
		expect(extraRes.recallGate.errorKind).toBe("timeout");
		expect(extraRes.decisions.uncertain).toContain("needTemporal");

		let clock = 0;
		const classifyExhaust = vi.fn(async () => {
			clock += 4_800;
			return { needVault: { value: true, confidence: 0.9 } };
		});
		const exhaustRes = await runRecallGateEvaluation(makePi(), classifyExhaust, {
			gateTraceId: "t-exhaust",
			modelLabel: "laya-local/v1",
			engine: "laya-local",
			promptText: "check",
			projectTags: "project:p",
			branch: [],
			remainingMs: () => 5_000 - clock,
		});
		expect(exhaustRes.recallGate.errorKind).toBe("budget_exhausted");

		const getApiKeyForProvider = vi.fn(async () => "secret-key");
		const zeroRes = await runPreTurnRecall(
			makePi(),
			{
				cwd: "/tmp/proj",
				modelRegistry: {
					findOfType: () => ({ id: "drone-laya-zh-en-v1", provider: "laya-local" }),
					getApiKeyForProvider,
					classify: vi.fn(),
				},
			} as unknown as ExtensionContext,
			{ threshold: 0.6, jev: { provider: "laya-local", model: "drone-laya-zh-en-v1" } },
			"Check protocol",
			[],
			[],
			undefined,
			{ budgetMs: 0 },
		);
		expect(getApiKeyForProvider).not.toHaveBeenCalled();
		expect(zeroRes.recallGate?.errorKind).toBe("budget_exhausted");
	});
});
