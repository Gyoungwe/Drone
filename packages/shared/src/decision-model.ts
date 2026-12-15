/** The 6 research decision points powered by Jev, each independently toggleable. */
export interface DecisionPointsConfig {
	catalogClassify: boolean;
	turnRouting: boolean;
	routineScreening: boolean;
	recallGate: boolean;
	recallRerank: boolean;
	memoryWriteGate: boolean;
}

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
/** Safe decision model identifier: hosted Jev (`jev-*`) or local Laya (`drone-laya-*`, `laya-*`). */
export const SAFE_DECISION_MODEL_RE = /^(?:jev|drone-laya|laya)-[a-z0-9][a-z0-9._-]{0,60}$/i;

export type DecisionModelEngine = "typesafe-cloud" | "laya-local";
export type LocalLayaModelSource = "builtin-hf" | "custom-local";
export type LocalLayaInstallStage =
	| "checking"
	| "downloading-runtime"
	| "downloading-model"
	| "verifying"
	| "extracting"
	| "ready";

export interface LocalLayaInstallProgress {
	stage: LocalLayaInstallStage;
	downloadedBytes: number;
	totalBytes: number;
	file?: string;
}

export type LocalLayaRuntimeState = "not-installed" | "installing" | "ready-idle" | "running" | "error";

export interface LocalLayaStatusView {
	installed: boolean;
	runtimeReady: boolean;
	platformSupported: boolean;
	modelId: string | null;
	modelSource: LocalLayaModelSource | null;
	source?: "huggingface" | "local" | null;
	installedVersion?: string | null;
	installedSha256Short?: string | null;
	modelDir: string | null;
	diskBytes: number;
	state: LocalLayaRuntimeState;
	progress?: LocalLayaInstallProgress;
	error?: string;
}

export interface DecisionModelSettingsInput {
	enabled: boolean;
	engine?: DecisionModelEngine;
	localModelDir?: string | null;
	points?: DecisionPointsConfig;
	selectedModel?: string;
	corpusCaptureEnabled?: boolean;
}

export interface DecisionModelSettings {
	enabled: boolean;
	engine?: DecisionModelEngine;
	localModelDir?: string | null;
	localLaya?: LocalLayaStatusView;
	points: DecisionPointsConfig;
	/** Only whether a key is stored; the key itself never leaves the backend. */
	apiKeySet: boolean;
	/** Local scrubbed corpus capture opt-in (defaults to false; never sent off-machine). */
	corpusCaptureEnabled: boolean;
	/** Concrete Jev model version last observed from the TypeSafe service (e.g. jev-1.14.0). */
	resolvedModel?: string;
	/** User-chosen Jev model id; omitted or jev-latest follows the latest concrete model. */
	selectedModel?: string;
	/** Decision model ids cached from the last successful probe (hosted Jev or local Laya). */
	availableModels?: string[];
}

export type DecisionModelSettingsView = DecisionModelSettings;

export type DecisionFallbackReason =
	| "disabled"
	| "no-key"
	| "local-not-installed"
	| "network"
	| "timeout"
	| "http-error"
	| "malformed"
	| "low-confidence";

export interface DecisionModelConnectionResult {
	ok: boolean;
	enabled: boolean;
	latencyMs: number;
	model?: string;
	availableModels?: string[];
	reason?: DecisionFallbackReason;
}

export type DecisionCorpusExportMode = "all" | "clean-open";

export interface DecisionCorpusStats {
	total: number;
	withTeacher: number;
	withOutcome: number;
	byQuestion: Record<string, number>;
}

export interface DecisionCorpusExportResult {
	canceled: boolean;
	path?: string;
	count: number;
	mode: DecisionCorpusExportMode;
}

export interface DecisionCorpusClearResult {
	cleared: number;
}

export interface PendingMemoryProposal {
	sessionId: string;
	cwd: string;
	traceId: string;
	gateTraceId?: string;
	worthMemory: boolean;
	worthVault: boolean;
	createdAt: number;
	suggestedTitle?: string;
	suggestedContent?: string;
}

export type DecisionOutcomeQuestion = "memory-write-gate.v1" | "bot-dispatch.v1";

export type DecisionUserAction = "accepted" | "edited" | "rejected" | "overridden" | "ignored" | "dismissed";

export interface ResolveDecisionOutcomeInput {
	question: DecisionOutcomeQuestion;
	traceId: string;
	userAction: DecisionUserAction;
	targetRoute?: string;
}

export interface ResolveDecisionOutcomeResult {
	recorded: boolean;
}

export interface DecisionModelApi {
	getDecisionModelSettings(): Promise<DecisionModelSettingsView>;
	saveDecisionModelSettings(input: DecisionModelSettingsInput): Promise<DecisionModelSettingsView>;
	setDecisionModelApiKey(apiKey: string): Promise<DecisionModelSettingsView>;
	clearDecisionModelApiKey(): Promise<DecisionModelSettingsView>;
	testDecisionModelConnection(): Promise<DecisionModelConnectionResult>;
	getDecisionCorpusStats(): Promise<DecisionCorpusStats>;
	exportDecisionCorpus(mode: DecisionCorpusExportMode): Promise<DecisionCorpusExportResult>;
	clearDecisionCorpus(): Promise<DecisionCorpusClearResult>;
	listPendingMemoryProposals(): Promise<PendingMemoryProposal[]>;
	resolveDecisionOutcome(input: ResolveDecisionOutcomeInput): Promise<ResolveDecisionOutcomeResult>;
	installLocalLayaModel(): Promise<LocalLayaStatusView>;
	cancelLocalLayaInstall(): Promise<void>;
	uninstallLocalLayaModel(): Promise<LocalLayaStatusView>;
	importLocalLayaModel(dir?: string): Promise<LocalLayaStatusView>;
	onLocalLayaProgress(cb: (status: LocalLayaStatusView) => void): () => void;
}
