export type ComputerUseBinarySource = "bundled" | "managed" | "global-binary" | "missing" | "corrupted";

export type ComputerUseInstallState = "ready" | "missing" | "downloading" | "verifying" | "error";

export type ComputerUsePermissionState = "granted" | "denied" | "unknown" | "not-applicable";

export type ComputerUsePermissionTarget = "accessibility" | "screen-recording";

export interface ComputerUsePermissionsSnapshot {
	readonly accessibility: ComputerUsePermissionState;
	readonly screenRecording: ComputerUsePermissionState;
	readonly checkedAt?: number;
}

export interface ComputerUseStatusSnapshot {
	readonly enabled: boolean;
	readonly effectiveEnabled: boolean;
	readonly platform: "darwin" | "win32" | "linux";
	readonly arch: string;
	readonly supported: boolean;
	readonly binaryVersion: string;
	readonly binarySource: ComputerUseBinarySource;
	readonly binaryPath?: string;
	readonly downloadSizeBytes: number;
	readonly installState: ComputerUseInstallState;
	readonly progressPct?: number;
	readonly error?: string;
	readonly permissions: ComputerUsePermissionsSnapshot;
	readonly uipiNote?: boolean;
	readonly overriddenByUserMcpJson?: boolean;
}

export interface ComputerUseTestResult {
	readonly ok: boolean;
	readonly latencyMs: number;
	readonly appCount?: number;
	readonly windowCount?: number;
	readonly permissions: ComputerUsePermissionsSnapshot;
	readonly errorCode?: "binary_missing" | "ax_not_granted" | "sc_not_granted" | "probe_failed";
	readonly message: string;
}

export type ComputerUseProgressEvent = {
	readonly type: "computer_use_progress";
	readonly status: ComputerUseStatusSnapshot;
};

export interface NshComputerUseRpcMethods {
	"settings.getComputerUseStatus": () => Promise<ComputerUseStatusSnapshot>;
	"settings.setComputerUseEnabled": (enabled: boolean) => Promise<ComputerUseStatusSnapshot>;
	"settings.installComputerUseBinary": () => Promise<ComputerUseStatusSnapshot>;
	"settings.cancelComputerUseDownload": () => Promise<ComputerUseStatusSnapshot>;
	"settings.openComputerUsePermissionSettings": (
		target: ComputerUsePermissionTarget,
		options?: { readonly requestPrompt?: boolean },
	) => Promise<{ readonly ok: boolean }>;
	"settings.testComputerUse": () => Promise<ComputerUseTestResult>;
}
