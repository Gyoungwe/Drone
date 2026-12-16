import { describe, expect, it, vi } from "vitest";
import {
	createHostLayaSummaryNotifier,
	createLayaSummaryModelNotifier,
	LAYA_SUMMARY_MODEL_NOTICE_KEY,
	LAYA_SUMMARY_MODEL_NOTICE_TEXT,
	summaryCompleter,
	summaryModel,
} from "./summary-model";

describe("summaryModel and Laya missing-summaryModel gentle notice", () => {
	it("never falls back to primary model when summaryModel is unset", async () => {
		const getModel = vi.fn();
		const completeSimple = vi.fn();
		await expect(summaryModel({ getModel }, async () => undefined)).resolves.toBeUndefined();
		const completer = summaryCompleter(
			async () => ({ getModel, completeSimple }),
			async () => undefined,
		);
		await expect(completer("sys", "text", 64)).resolves.toBeNull();
		expect(getModel).not.toHaveBeenCalled();
		expect(completeSimple).not.toHaveBeenCalled();
	});

	it("emits a gentle status notice exactly once when Laya is enabled and summaryModel is unset", async () => {
		const emitStatus = vi.fn();
		const notifier = createLayaSummaryModelNotifier({
			isLayaEnabled: async () => true,
			getSummaryModel: async () => undefined,
			emitStatus,
		});

		const [first, second] = await Promise.all([
			notifier.notifyOnAgentSettled("sess-1"),
			notifier.notifyOnAgentSettled("sess-2"),
		]);
		expect(first).toBe(true);
		expect(second).toBe(true);
		expect(emitStatus).toHaveBeenCalledTimes(1);
		expect(emitStatus).toHaveBeenCalledWith(
			"sess-1",
			LAYA_SUMMARY_MODEL_NOTICE_KEY,
			LAYA_SUMMARY_MODEL_NOTICE_TEXT,
		);

		await expect(notifier.notifyOnAgentSettled("sess-3")).resolves.toBe(false);
		expect(emitStatus).toHaveBeenCalledTimes(1);
	});

	it("stays silent when Laya is disabled or translationModel is configured", async () => {
		const emitEvent = vi.fn();
		const notifyDisabled = createHostLayaSummaryNotifier({
			fastbrain: { decisionModel: { getSettings: async () => ({ enabled: false }) } },
			models: { getSummaryModel: async () => undefined, getTranslationModel: async () => undefined },
			emitEvent,
		});
		notifyDisabled("s1");
		const notifyWithTranslation = createHostLayaSummaryNotifier({
			fastbrain: { decisionModel: { getSettings: async () => ({ enabled: true }) } },
			models: {
				getSummaryModel: async () => undefined,
				getTranslationModel: async () => "openai/gpt-4o-mini",
			},
			emitEvent,
		});
		notifyWithTranslation("s2");
		await new Promise((r) => setTimeout(r, 10));
		expect(emitEvent).not.toHaveBeenCalled();
	});

	it("emits extension_status via host helper when Laya is enabled without summaryModel or translationModel", async () => {
		const emitEvent = vi.fn();
		const notifyMissing = createHostLayaSummaryNotifier({
			fastbrain: { decisionModel: { getSettings: async () => ({ enabled: true }) } },
			models: { getSummaryModel: async () => "", getTranslationModel: async () => undefined },
			emitEvent,
		});
		notifyMissing("s3");
		await new Promise((r) => setTimeout(r, 10));
		expect(emitEvent).toHaveBeenCalledTimes(1);
		expect(emitEvent).toHaveBeenCalledWith("s3", {
			type: "extension_status",
			key: LAYA_SUMMARY_MODEL_NOTICE_KEY,
			text: LAYA_SUMMARY_MODEL_NOTICE_TEXT,
		});
	});
});
