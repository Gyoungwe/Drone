import type { zhToast } from "./toast.zh";

export const enToast: typeof zhToast = {
	extensionNotification: "Extension notification",
	extensionSkillIndex: "Skill index notice",
	extensionKnowledge: "Knowledge base notice",
	extensionModelStatus: "Model status notice",
	extensionModelUnavailableHint:
		"The selected model is no longer available. Check credentials or switch models in Settings.",
	extensionModelSwitchHint: "Could not switch to the target model. Check its configuration or connection.",
	tabsSaveFailed: "Failed to save tabs",
	uiStateSaveFailed: "Failed to save UI state",
	trustFailed: "Failed to check project trust",
	closeFailed: "Failed to close session",
	permissionModeFailed: "Failed to switch permission mode",
	sessionCreateFailed: "Failed to create session",
	sessionOpenFailed: "Failed to open session",
	forkFailed: "Failed to fork session",
	recallFailed: "Failed to recall message",
	modelsLoadFailed: "Failed to load models",
	modelSwitchFailed: "Failed to switch model",
	thinkingSwitchFailed: "Failed to switch thinking level",
	coreUpdateReady: "Core update verified & ready",
	coreUpdateReadyDetailAuto:
		"v{version} will restart automatically when idle, or apply on next relaunch / Settings › About.",
	coreUpdateReadyDetailManual:
		"v{version} will apply on next relaunch, or restart now from Settings › About.",
};
