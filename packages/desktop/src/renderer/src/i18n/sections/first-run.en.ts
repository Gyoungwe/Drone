import type { zhFirstRun } from "./first-run.zh";

export const enFirstRun: typeof zhFirstRun = {
	configured: "Configured",
	startTitle: "Choose how to begin",
	startSubtitle: "Try a complete example first, or configure only the connection you need for your own work.",
	dismiss: "Got it",
	back: "Back",
	open: "Set up",
	setup: {
		title: "Connect the workspace you need",
		description:
			"Choose a knowledge base, literature library or remote compute host. You can add the others later.",
		subtitle: "Choose a connection for your current task. Other connections can be added later in Settings.",
	},
	knowledge: {
		title: "Knowledge base",
		description: "Bind an Obsidian vault so verified research records can be searched and reused.",
	},
	zotero: {
		title: "Zotero",
		description: "Connect your literature library for items, attachments and close-reading records.",
	},
	compute: {
		title: "Remote host",
		description: "Register an SSH or compute node, check its environment, then submit analyses.",
	},
	example: {
		title: "Want to see the full flow first?",
		button: "Open literature example",
	},
	wizard: {
		title: "Workbench setup",
		stepProgress: "Step {current} of {total}",
		skip: "Set up later / Skip",
		prev: "Previous",
		next: "Next",
		finish: "Finish setup",
		saving: "Saving…",
		loading: "Checking local configuration…",
		loadFailed: "Failed to load configuration: {error}",
		saveFailed: "Failed to save: {error}",
		step1: {
			title: "Models & credentials check",
			subtitle: "Inspect configured providers, test live connectivity, and spot expired OAuth credentials.",
			configuredCount: "{count} configured",
			unconfiguredCount: "{count} unconfigured",
			empty: "No model provider is configured yet. Open Model Settings to sign in or add an API key.",
			oauthTag: "OAuth",
			configured: "Configured",
			unconfigured: "Not configured",
			testAction: "Test connection",
			testing: "Testing…",
			testPass: "Connected",
			testPassModel: "Connected ({model})",
			testExpired: "Credential may be expired (401); please sign in again",
			testFailed: "Connection failed: {error}",
			openModelSettings: "Open Model Settings to sign in",
			selectProviderLabel: "Select provider to configure",
			selectProviderPlaceholder: "Choose another provider to configure…",
			configureSelected: "Configure",
		},
		step2: {
			title: "Research workspace & local environment",
			subtitle:
				"Pick your first research project folder to enable trust and workspace features, and inspect local bioinformatics tools and SSH hosts.",
			projectTitle: "Choose first research project folder (Recommended)",
			projectDesc:
				"Add this folder to Projects and confirm trust after setup to enable code execution, lab logs, and project connections.",
			dailyTitle: "Start with default daily workspace (~/.drone/daily)",
			dailyDesc:
				"Skip creating a project folder for now; ad-hoc chats stay in the daily space and you can add projects anytime from the sidebar.",
			pickFolder: "Choose project folder…",
			selectedPath: "Selected folder: {path}",
			noPathSelected: "No project folder selected yet",
			pathRequired: "Please pick a research project folder or select “Start with default daily workspace”.",
			envTitle: "Local bioinformatics toolchain & remote compute check",
			envHardware: "{cores} cores · {freeRam} / {totalRam} RAM free",
			toolMissing: "Not installed",
			sshFound: "{count} remote SSH host(s) detected (including ~/.ssh/config)",
			sshLocalOnly: "Using local compute only (add clusters later in Hosts)",
		},
		step3: {
			title: "Knowledge vault & open-access contact email",
			subtitle:
				"Bind a local Markdown / Obsidian folder for pi-knowledge, and optionally add a contact email for open-access literature.",
			enableTitle: "Use a local knowledge directory",
			enableDesc: "Pick a local folder containing Markdown notes (such as an Obsidian vault).",
			disableTitle: "Keep knowledge base disabled for now",
			disableDesc:
				"Explicitly disable pi-knowledge so it stays quiet without unbound warnings; you can enable it later.",
			pickFolder: "Choose folder…",
			useFormalVault: "Use release vault: {path}",
			selectedPath: "Selected folder: {path}",
			noPathSelected: "No folder selected yet",
			pathRequired:
				"Please pick a local knowledge directory or select “Keep knowledge base disabled for now”.",
			emailLabel: "Open-access literature contact email (optional)",
			emailDesc:
				"Used for OpenAlex / Unpaywall Polite Pool to fetch open-access PDFs faster; everything else works without it.",
			emailPlaceholder: "researcher@university.edu",
			fillSuggestedEmail: "Fill {email}",
			emailInvalid: "Please enter a valid email address (e.g. researcher@university.edu), or leave it blank.",
		},
	},
};
