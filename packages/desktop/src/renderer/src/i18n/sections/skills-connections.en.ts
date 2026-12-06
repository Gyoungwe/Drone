import type { zhSkillsConnections } from "./skills-connections.zh";
import { enSkillsV2 } from "./skills-v2.en";

export const enSkillsConnections: typeof zhSkillsConnections = {
	repositoryMeta: "{count} skill(s) · license: {license}",
	previewBrief: {
		title: "Chinese Brief",
		badgeModel: "Curated",
		badgeUser: "Custom",
		badgeLocal: "Quick Guide",
		badgeGenerating: "Generating…",
		edit: "Edit",
		regenerate: "Regenerate",
		save: "Save",
		cancel: "Cancel",
		placeholder: "Write a concise Chinese capability summary",
		generatingHint: "Generating Chinese brief in the background; showing local summary meanwhile.",
		triggerLabel: "When to use",
		highlightsLabel: "Key sections",
		originalLabel: "Original",
	},
	v2: enSkillsV2,
};
