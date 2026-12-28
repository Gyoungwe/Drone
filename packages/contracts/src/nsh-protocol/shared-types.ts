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
	source?: "huggingface" | "local" | null;
	installedVersion?: string | null;
	installedSha256Short?: string | null;
	modelDir: string | null;
	diskBytes: number;
	state: LocalLayaRuntimeState;
	progress?: LocalLayaInstallProgress;
	error?: string;
}

export type LocalLayaStatus = LocalLayaStatusView;

export interface LocalLayaUpdateCheckResult {
	readonly currentVersion: string | null;
	readonly latestVersion: string | null;
	readonly currentSha256Short: string | null;
	readonly latestSha256Short: string | null;
	readonly updateAvailable: boolean;
	readonly releaseNotes?: string;
	readonly checkedAt: string;
}

export type SessionActivityKind =
	| "thinking"
	| "terminal"
	| "python"
	| "r_lang"
	| "compute"
	| "literature"
	| "web"
	| "files"
	| "knowledge"
	| "visual"
	| "subagent"
	| "mcp"
	| "waiting_user"
	| "done"
	| "error";

export interface SessionLiveActivity {
	readonly kind: SessionActivityKind;
	readonly label: string;
	readonly updatedAt?: number;
}

export type BotAvatarStyle = "plush" | "flat" | "sticker" | "led";
export const BOT_AVATAR_STYLES = ["plush", "flat", "sticker", "led"] as const;
