import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { DEFAULT_DECISION_POINTS, DecisionModelContract } from "./decision-model";
import { channelOf } from "./define";

const settings = { enabled: true };
const points = { ...DEFAULT_DECISION_POINTS };

describe("DecisionModelContract", () => {
	it("binds every method to a desktop-only decisionModel channel", () => {
		for (const [name, method] of Object.entries(DecisionModelContract.methods)) {
			expect(channelOf(DecisionModelContract, name)).toBe(`decisionModel:${name}`);
			expect(method.access).toBe("desktop");
		}
	});

	it("validates saved settings and rejects removed endpoint fields or keys", () => {
		const { args } = DecisionModelContract.methods.saveDecisionModelSettings;
		expect(Check(args, [settings])).toBe(true);
		expect(Check(args, [{ enabled: false }])).toBe(true);
		expect(Check(args, [{ enabled: true, points }])).toBe(true);
		expect(Check(args, [{ enabled: true, selectedModel: "jev-latest" }])).toBe(true);
		expect(Check(args, [{ enabled: true, selectedModel: "jev-preview" }])).toBe(true);
		expect(Check(args, [{ enabled: true, selectedModel: "jev-1.14.0" }])).toBe(true);
		expect(Check(args, [{ enabled: true, selectedModel: "gpt-5" }])).toBe(false);
		expect(Check(args, [{ enabled: true, selectedModel: "jev-" }])).toBe(false);
		expect(Check(args, [{ enabled: true, selectedModel: "" }])).toBe(false);
		expect(
			Check(args, [
				{
					enabled: true,
					points: {
						catalogClassify: false,
						turnRouting: true,
						routineScreening: false,
						recallGate: true,
						recallRerank: false,
						memoryWriteGate: true,
					},
					corpusCaptureEnabled: true,
				},
			]),
		).toBe(true);
		expect(Check(args, [{ enabled: true, points: { ...points, extra: true } }])).toBe(false);
		expect(Check(args, [{ ...settings, baseUrl: "https://api.typesafe.ai/v1/" }])).toBe(false);
		expect(Check(args, [{ ...settings, model: "jev-latest" }])).toBe(false);
		expect(Check(args, [{ ...settings, timeoutMs: 1500 }])).toBe(false);
		expect(Check(args, [{ ...settings, apiKey: "sk-x" }])).toBe(false);
	});
});

describe("DecisionModelContract settings result", () => {
	it("never carries the key in a settings result, only apiKeySet and optional model metadata", () => {
		const { result } = DecisionModelContract.methods.getDecisionModelSettings;
		expect(Check(result, { enabled: true, points, apiKeySet: true, corpusCaptureEnabled: false })).toBe(true);
		expect(
			Check(result, {
				enabled: true,
				points,
				apiKeySet: true,
				corpusCaptureEnabled: true,
				resolvedModel: "jev-1.14.0",
				selectedModel: "jev-preview",
				availableModels: ["jev-1.14.0", "jev-preview"],
			}),
		).toBe(true);
		expect(
			Check(result, {
				enabled: true,
				points,
				apiKeySet: true,
				corpusCaptureEnabled: false,
				selectedModel: "other-1",
			}),
		).toBe(false);
		expect(
			Check(result, {
				enabled: true,
				points,
				apiKeySet: true,
				corpusCaptureEnabled: false,
				availableModels: ["gpt-4"],
			}),
		).toBe(false);
		expect(Check(result, { enabled: true, apiKeySet: true, corpusCaptureEnabled: false })).toBe(false);
		expect(
			Check(result, { enabled: true, points, apiKeySet: true, corpusCaptureEnabled: false, apiKey: "sk-x" }),
		).toBe(false);
		expect(
			Check(result, {
				enabled: true,
				points,
				apiKeySet: true,
				corpusCaptureEnabled: false,
				baseUrl: "https://api.typesafe.ai/v1/",
			}),
		).toBe(false);
		expect(Check(DecisionModelContract.methods.setDecisionModelApiKey.args, [""])).toBe(false);
	});
});

describe("DecisionModelContract corpus & connection results", () => {
	it("validates local corpus stats, export mode, and clear results", () => {
		expect(
			Check(DecisionModelContract.methods.getDecisionCorpusStats.result, {
				total: 12,
				withTeacher: 4,
				withOutcome: 9,
				byQuestion: { "recall-gate.v1": 6, "bot-dispatch.v1": 6 },
			}),
		).toBe(true);
		expect(Check(DecisionModelContract.methods.exportDecisionCorpus.args, ["all"])).toBe(true);
		expect(Check(DecisionModelContract.methods.exportDecisionCorpus.args, ["clean-open"])).toBe(true);
		expect(Check(DecisionModelContract.methods.exportDecisionCorpus.args, ["invalid"])).toBe(false);
		expect(
			Check(DecisionModelContract.methods.exportDecisionCorpus.result, {
				canceled: false,
				path: "/tmp/jev-corpus.jsonl",
				count: 10,
				mode: "clean-open",
			}),
		).toBe(true);
		expect(Check(DecisionModelContract.methods.clearDecisionCorpus.result, { cleared: 12 })).toBe(true);
	});

	it("reports connection results with enabled state, optional model, availableModels and known fallback reason", () => {
		const { result } = DecisionModelContract.methods.testDecisionModelConnection;
		expect(
			Check(result, {
				ok: true,
				enabled: true,
				latencyMs: 120,
				model: "jev-1.14.0",
				availableModels: ["jev-1.14.0", "jev-preview"],
			}),
		).toBe(true);
		expect(
			Check(result, {
				ok: true,
				enabled: true,
				latencyMs: 85,
				model: "drone-laya-zh-en-v1",
				availableModels: ["drone-laya-zh-en-v1"],
			}),
		).toBe(true);
		expect(Check(result, { ok: true, enabled: true, latencyMs: 120, availableModels: ["bad"] })).toBe(false);
		expect(
			Check(result, {
				ok: true,
				enabled: true,
				latencyMs: 120,
				availableModels: ["drone-laya-zh; rm -rf /"],
			}),
		).toBe(false);
		expect(Check(result, { ok: false, enabled: false, latencyMs: 1500, reason: "timeout" })).toBe(true);
		expect(Check(result, { ok: false, enabled: true, latencyMs: 1, reason: "whatever" })).toBe(false);
		expect(Check(result, { ok: true, latencyMs: 120 })).toBe(false);
	});
});

describe("DecisionModelContract local Laya extensions", () => {
	const layaStatus = {
		installed: true,
		runtimeReady: true,
		platformSupported: true,
		modelId: "drone-laya-zh-en-v1",
		modelSource: "builtin-hf" as const,
		modelDir: "/Users/test/.pi/agent/drone/local-laya/models/drone-laya-zh-en-v1",
		diskBytes: 346_481_950,
		state: "ready-idle" as const,
	};

	it("accepts engine, localModelDir, and localLaya in settings while remaining backward-compatible", () => {
		const { args } = DecisionModelContract.methods.saveDecisionModelSettings;
		expect(Check(args, [{ enabled: true, engine: "laya-local", localModelDir: "/models/custom" }])).toBe(
			true,
		);
		expect(Check(args, [{ enabled: true, engine: "typesafe-cloud", localModelDir: null }])).toBe(true);
		expect(Check(args, [{ enabled: true, engine: "unknown-engine" }])).toBe(false);
		expect(Check(args, [{ enabled: true, localModelDir: "" }])).toBe(false);

		const { result } = DecisionModelContract.methods.getDecisionModelSettings;
		expect(
			Check(result, {
				enabled: true,
				engine: "laya-local",
				localModelDir: null,
				localLaya: layaStatus,
				points,
				apiKeySet: false,
				corpusCaptureEnabled: false,
			}),
		).toBe(true);
	});

	it("validates local Laya install/cancel/uninstall/import methods and progress event", () => {
		expect(Check(DecisionModelContract.methods.installLocalLayaModel.args, [])).toBe(true);
		expect(Check(DecisionModelContract.methods.installLocalLayaModel.result, layaStatus)).toBe(true);
		expect(Check(DecisionModelContract.methods.cancelLocalLayaInstall.args, [])).toBe(true);
		expect(Check(DecisionModelContract.methods.uninstallLocalLayaModel.args, [])).toBe(true);
		expect(Check(DecisionModelContract.methods.importLocalLayaModel.args, [])).toBe(true);
		expect(Check(DecisionModelContract.methods.importLocalLayaModel.args, [undefined])).toBe(true);
		expect(Check(DecisionModelContract.methods.importLocalLayaModel.args, ["/models/custom"])).toBe(true);
		expect(Check(DecisionModelContract.methods.importLocalLayaModel.args, [""])).toBe(false);
		expect(channelOf(DecisionModelContract, "localLayaProgress")).toBe("decisionModel:localLayaProgress");
		expect(
			Check(DecisionModelContract.events.localLayaProgress, {
				...layaStatus,
				installed: false,
				state: "installing",
				progress: {
					stage: "downloading-model",
					downloadedBytes: 1024,
					totalBytes: 4096,
					file: "laya.fp16.onnx",
				},
			}),
		).toBe(true);
	});
});
