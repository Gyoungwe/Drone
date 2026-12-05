import type { zhSettingsV2About } from "./settings-v2-about.zh";

export const enSettingsV2About: typeof zhSettingsV2About = {
	description: "Version, built-in assistants and where your data goes",
	group: "Version and privacy",
	version: "Desktop version",
	piKernel: "Pi Kernel",
	piKernelHint: "Pi SDK {sdk} (updated with desktop app)",
	piKernelHintWithCli: "Pi SDK {sdk} (updated with desktop app · local CLI {cli})",
	antigravity: "Google Antigravity",
	antigravityNotDetected: "No local runtime detected",
	antigravitySignedInAs: "Signed in as {account}",
	antigravitySignedInLocal: "Local account signed in",
	antigravitySignedInProfile: "Signed in with profile account",
	antigravitySignedInApiKey: "Authenticated via API key",
	antigravityNotSignedIn: "Not signed in",
	antigravityCheckUpdate: "Check & update",
	antigravityInstallUpdate: "Install / update",
	antigravityUpdating: "Updating…",
	antigravityDownload: "Download from website",
	squadron: "Built-in insect squadron",
	squadronHint: "Bee (main) · Dragonfly (literature) · Beetle (analysis) · Mantis (review) · Ant (knowledge)",
	privacy: "Local-first data",
	privacyHint:
		"Sessions, notes and knowledge indexes stay in your workspace; only requests you start go to the chosen model provider",
	privacyBadge: "Local-first",
};
