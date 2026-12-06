import { type Static, Type } from "typebox";
import { type ClientOf, defineDomain } from "./define";

/** The 3 research decision points powered by Jev, each independently toggleable. */
export const DecisionPointsConfigSchema = Type.Object(
	{
		catalogClassify: Type.Boolean(),
		turnRouting: Type.Boolean(),
		routineScreening: Type.Boolean(),
	},
	{ additionalProperties: false },
);

export type DecisionPointsConfig = Static<typeof DecisionPointsConfigSchema>;
export type DecisionPointKey = keyof DecisionPointsConfig;

export const DEFAULT_DECISION_POINTS: DecisionPointsConfig = {
	catalogClassify: true,
	turnRouting: true,
	routineScreening: true,
};

/** Decision-model settings the user toggles. Endpoint, model alias and timeout are host-fixed. */
const settingsInput = Type.Object(
	{
		enabled: Type.Boolean(),
		points: Type.Optional(DecisionPointsConfigSchema),
	},
	{ additionalProperties: false },
);

const settingsView = Type.Object(
	{
		enabled: Type.Boolean(),
		points: DecisionPointsConfigSchema,
		/** Only whether a key is stored; the key itself never leaves the backend. */
		apiKeySet: Type.Boolean(),
		/** Concrete Jev model version last observed from the TypeSafe service (e.g. jev-1.14.0). */
		resolvedModel: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);

const fallbackReason = Type.Union([
	Type.Literal("disabled"),
	Type.Literal("no-key"),
	Type.Literal("network"),
	Type.Literal("timeout"),
	Type.Literal("http-error"),
	Type.Literal("malformed"),
	Type.Literal("low-confidence"),
]);

const connectionResult = Type.Object(
	{
		ok: Type.Boolean(),
		enabled: Type.Boolean(),
		latencyMs: Type.Integer({ minimum: 0 }),
		model: Type.Optional(Type.String()),
		reason: Type.Optional(fallbackReason),
	},
	{ additionalProperties: false },
);

export type DecisionModelSettingsInput = Static<typeof settingsInput>;
export type DecisionModelSettings = Static<typeof settingsView>;
export type DecisionFallbackReason = Static<typeof fallbackReason>;
export type DecisionModelConnectionResult = Static<typeof connectionResult>;

/** Decision point (small yes/no, choice and score judgments) settings and connection test; desktop only. */
export const DecisionModelContract = defineDomain("decisionModel", {
	methods: {
		getDecisionModelSettings: { args: Type.Tuple([]), result: settingsView, access: "desktop" },
		saveDecisionModelSettings: {
			args: Type.Tuple([settingsInput]),
			result: settingsView,
			access: "desktop",
		},
		setDecisionModelApiKey: {
			args: Type.Tuple([Type.String({ minLength: 1, maxLength: 4096 })]),
			result: settingsView,
			access: "desktop",
		},
		clearDecisionModelApiKey: { args: Type.Tuple([]), result: settingsView, access: "desktop" },
		testDecisionModelConnection: { args: Type.Tuple([]), result: connectionResult, access: "desktop" },
	},
});

export type DecisionModelApi = ClientOf<typeof DecisionModelContract>;
