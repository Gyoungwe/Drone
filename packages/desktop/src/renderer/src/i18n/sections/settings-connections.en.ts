import type { zhSettingsConnections } from "./settings-connections.zh";

export const enSettingsConnections: typeof zhSettingsConnections = {
	providers: {
		empty: "No model services available",
		customModelId: "Model ID",
		customModelCtx: "Context window in tokens; blank = SDK default 128k",
		customModelOut: "Max output tokens; blank = SDK default 16k",
		customModelReasoning: "Think",
		customModelImage: "Image",
		addModelRow: "+ Add model",
		clearModelRows: "Clear model list",
		removeModelRow: "Remove row",
		customModelsHint:
			"One model per row; paste a comma/newline-separated list to split into rows; enable Think to unlock thinking levels for that model. Leave empty to reuse the provider\u2019s official model list (only baseUrl is overridden; thinking/window metadata stays official)",
		customModelsEmptyHint:
			"Currently empty: on save the provider keeps its official model list and only baseUrl is overridden. This fits overriding a built-in provider ID (e.g. openai / anthropic); a brand-new ID needs at least one model",
	},
	login: {
		title: "Subscription sign-in · {name}",
		apiKeyTitle: "Sign in · {name}",
		browserHint:
			"Authorization page opened in your browser. If it doesn't complete automatically, paste the final redirect URL from the browser address bar into the input below",
		deviceCodeHint: "Enter this code on the verification page",
		deviceCodeExpires: "Code expires in {minutes} min",
		waiting: "Waiting for authorization…",
		waitingInteractive: "Waiting for your input…",
		submit: "Submit",
		failed: "Sign-in failed",
	},
};
