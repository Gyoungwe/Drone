import { type Static, Type } from "typebox";
import { type ClientOf, defineDomain } from "./define";

/** The 6 research decision points powered by Jev, each independently toggleable. */
export const DecisionPointsConfigSchema = Type.Object(
	{
		catalogClassify: Type.Boolean(),
		turnRouting: Type.Boolean(),
		routineScreening: Type.Boolean(),
		recallGate: Type.Boolean(),
		recallRerank: Type.Boolean(),
		memoryWriteGate: Type.Boolean(),
	},
	{ additionalProperties: false },
);

export type DecisionPointsConfig = Static<typeof DecisionPointsConfigSchema>;
export type DecisionPointKey = keyof DecisionPointsConfig;

export const DEFAULT_DECISION_POINTS: DecisionPointsConfig = {
	catalogClassify: true,
	turnRouting: true,
	routineScreening: true,
	recallGate: true,
	recallRerank: true,
	memoryWriteGate: true,
};

/** Safe Jev model identifier (e.g. jev-latest, jev-preview, jev-1.14.0). */
export const SAFE_JEV_MODEL_RE = /^jev-[a-z0-9][a-z0-9._-]{0,60}$/i;
const jevModelId = Type.String({ pattern: "^[jJ][eE][vV]-[a-zA-Z0-9][a-zA-Z0-9._-]{0,60}$" });

/** Decision-model settings the user toggles. Endpoint and timeout are host-fixed. */
const settingsInput = Type.Object(
	{
		enabled: Type.Boolean(),
		points: Type.Optional(DecisionPointsConfigSchema),
		selectedModel: Type.Optional(jevModelId),
		corpusCaptureEnabled: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

const settingsView = Type.Object(
	{
		enabled: Type.Boolean(),
		points: DecisionPointsConfigSchema,
		/** Only whether a key is stored; the key itself never leaves the backend. */
		apiKeySet: Type.Boolean(),
		/** Local scrubbed corpus capture opt-in (defaults to false; never sent off-machine). */
		corpusCaptureEnabled: Type.Boolean(),
		/** Concrete Jev model version last observed from the TypeSafe service (e.g. jev-1.14.0). */
		resolvedModel: Type.Optional(Type.String()),
		/** User-chosen Jev model id; omitted or jev-latest follows the latest concrete model. */
		selectedModel: Type.Optional(jevModelId),
		/** Concrete Jev model ids cached from the last successful /models probe. */
		availableModels: Type.Optional(Type.Array(jevModelId)),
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
		availableModels: Type.Optional(Type.Array(jevModelId)),
		reason: Type.Optional(fallbackReason),
	},
	{ additionalProperties: false },
);

const corpusExportMode = Type.Union([Type.Literal("all"), Type.Literal("clean-open")]);

const corpusStats = Type.Object(
	{
		total: Type.Integer({ minimum: 0 }),
		withTeacher: Type.Integer({ minimum: 0 }),
		withOutcome: Type.Integer({ minimum: 0 }),
		byQuestion: Type.Record(Type.String(), Type.Integer({ minimum: 0 })),
	},
	{ additionalProperties: false },
);

const corpusExportResult = Type.Object(
	{
		canceled: Type.Boolean(),
		path: Type.Optional(Type.String()),
		count: Type.Integer({ minimum: 0 }),
		mode: corpusExportMode,
	},
	{ additionalProperties: false },
);

const corpusClearResult = Type.Object(
	{
		cleared: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);

export type DecisionModelSettingsInput = Static<typeof settingsInput>;
export type DecisionModelSettings = Static<typeof settingsView>;
export type DecisionFallbackReason = Static<typeof fallbackReason>;
export type DecisionModelConnectionResult = Static<typeof connectionResult>;
export type DecisionCorpusExportMode = Static<typeof corpusExportMode>;
export type DecisionCorpusStats = Static<typeof corpusStats>;
export type DecisionCorpusExportResult = Static<typeof corpusExportResult>;
export type DecisionCorpusClearResult = Static<typeof corpusClearResult>;

/** Decision point (small yes/no, choice and score judgments) settings, connection test, and local corpus management; desktop only. */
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
		getDecisionCorpusStats: { args: Type.Tuple([]), result: corpusStats, access: "desktop" },
		exportDecisionCorpus: {
			args: Type.Tuple([corpusExportMode]),
			result: corpusExportResult,
			access: "desktop",
		},
		clearDecisionCorpus: { args: Type.Tuple([]), result: corpusClearResult, access: "desktop" },
	},
});

export type DecisionModelApi = ClientOf<typeof DecisionModelContract>;
