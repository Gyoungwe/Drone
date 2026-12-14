/** Shared protocol-level Todo and Local Laya views (zero external dependencies). */

export type TodoStatus = "pending" | "in_progress" | "completed";

export interface TodoItem {
	content: string;
	status: TodoStatus;
}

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
	modelDir: string | null;
	diskBytes: number;
	state: LocalLayaRuntimeState;
	progress?: LocalLayaInstallProgress;
	error?: string;
}
