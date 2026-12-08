import type { zhSettingsConnections } from "./settings-connections.zh";

export const enSettingsConnections: typeof zhSettingsConnections = {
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
