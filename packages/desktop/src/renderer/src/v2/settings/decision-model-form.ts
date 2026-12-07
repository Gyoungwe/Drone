import type { DecisionFallbackReason, DecisionModelSettings, DecisionPointsConfig } from "@drone/shared";
import type { useT } from "../../i18n";
import type { ChipTone } from "./parts";

type T = ReturnType<typeof useT>;
const DM = "settings.v2.modelPicker.decisionModel" as const;

export const JEV_LATEST_ALIAS = "jev-latest";

const DEFAULT_DECISION_POINTS: DecisionPointsConfig = {
	catalogClassify: true,
	turnRouting: true,
	routineScreening: true,
	recallGate: true,
	recallRerank: true,
	memoryWriteGate: true,
};

export const DECISION_POINT_TOTAL = 6;

export const DEFAULT_DECISION_SETTINGS: DecisionModelSettings = {
	enabled: false,
	points: { ...DEFAULT_DECISION_POINTS },
	apiKeySet: false,
	corpusCaptureEnabled: false,
};

export function countActiveDecisionPoints(points: DecisionPointsConfig): number {
	return (
		(points.catalogClassify ? 1 : 0) +
		(points.turnRouting ? 1 : 0) +
		(points.routineScreening ? 1 : 0) +
		(points.recallGate ? 1 : 0) +
		(points.recallRerank ? 1 : 0) +
		(points.memoryWriteGate ? 1 : 0)
	);
}

export function effectiveDecisionModel(
	settings: Pick<DecisionModelSettings, "selectedModel" | "resolvedModel">,
): string {
	if (settings.selectedModel && settings.selectedModel.toLowerCase() !== JEV_LATEST_ALIAS) {
		return settings.selectedModel;
	}
	return settings.resolvedModel ?? JEV_LATEST_ALIAS;
}

export function decisionStatusMeta(settings: DecisionModelSettings, t: T): { tone: ChipTone; label: string } {
	if (!settings.apiKeySet) {
		return { tone: settings.enabled ? "warn" : "idle", label: t(`${DM}.statusNoKey`) };
	}
	if (!settings.enabled) {
		return { tone: "idle", label: t(`${DM}.statusOff`) };
	}
	const active = countActiveDecisionPoints(settings.points);
	return {
		tone: active > 0 ? "ok" : "warn",
		label: t(`${DM}.statusEnabled`, {
			model: effectiveDecisionModel(settings),
			active,
			total: DECISION_POINT_TOTAL,
		}),
	};
}

export function decisionReasonLabel(reason: DecisionFallbackReason | undefined, t: T): string {
	switch (reason) {
		case "disabled":
			return t(`${DM}.reasonDisabled`);
		case "no-key":
			return t(`${DM}.reasonNoKey`);
		case "timeout":
			return t(`${DM}.reasonTimeout`);
		case "http-error":
			return t(`${DM}.reasonHttpError`);
		case "malformed":
			return t(`${DM}.reasonMalformed`);
		case "low-confidence":
			return t(`${DM}.reasonLowConfidence`);
		default:
			return t(`${DM}.reasonNetwork`);
	}
}
