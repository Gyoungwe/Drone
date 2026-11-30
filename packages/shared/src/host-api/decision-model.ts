import { type Static, Type } from "typebox";
import { type ClientOf, defineDomain } from "./define";

/** Decision-model settings the user edits. The API key is never part of any read result. */
const settingsInput = Type.Object(
	{
		enabled: Type.Boolean(),
		baseUrl: Type.String({ pattern: "^https?://\\S+$", maxLength: 2048 }),
		model: Type.String({ minLength: 1, maxLength: 200 }),
		timeoutMs: Type.Integer({ minimum: 100, maximum: 10_000 }),
	},
	{ additionalProperties: false },
);

const settingsView = Type.Object(
	{
		enabled: Type.Boolean(),
		baseUrl: Type.String(),
		model: Type.String(),
		timeoutMs: Type.Integer(),
		/** Only whether a key is stored; the key itself never leaves the backend. */
		apiKeySet: Type.Boolean(),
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
		latencyMs: Type.Integer({ minimum: 0 }),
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
