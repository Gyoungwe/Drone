import { enKnowledgeV2 } from "./knowledge-v2.en";
import type { zhMemoryPage } from "./memory-page.zh";

export const enMemoryPage: typeof zhMemoryPage = {
	layer: {
		global: "Across all projects",
		projectShort: "This project",
	},
	noProject:
		"No project is open, so only the “Across all projects” layer is shown. Open a project to see its own memory here.",
	loading: "Loading memory…",
	loadFailed: "Could not read memory: {error}",
	retry: "Retry",
	empty: "Nothing kept in this layer yet.",
	noMatch: "Nothing matches these filters.",
	author: {
		user: "You",
		system: "Recorded automatically",
		legacy: "Early record, source unknown",
		bot: "{name}",
	},
	claim: {
		fact: "Fact",
		judgment: "Judgement",
		unset: "Kind not marked",
		reviewAsJudgment: "To be checked",
	},
	noTime: "Time not recorded",
	externallyModified: "This entry looks like it was changed outside Drone",
	userEdited: "Changed by you",
	edit: "Edit",
	delete: "Delete",
	fieldTitle: "Title",
	fieldBody: "Content",
	toast: {
		created: "Saved “{title}”.",
		edited: "Changed “{title}”.",
		deleted: "Deleted “{title}”.",
		undone: "Undone.",
		noRecord: "This change left no record, so it cannot be undone.",
		undo: "Undo",
	},
	clear: {
		done: "Cleared {count} entries.",
	},
	errors: {
		"memory-not-yours": "You cannot change this entry right now.",
		"memory-undo-user-only": "Only you can undo memory changes.",
		"memory-revision-not-found": "This change record cannot be found; it may have been cleaned up.",
		"memory-not-undoable": "This change cannot be undone.",
		"memory-changed-since": "This entry was changed again afterwards. Undo the later change first.",
		"memory-clear-user-only": "Only you can clear memory.",
		"memory-clear-needs-confirm": "Clearing needs your confirmation first.",
		"project-layer-unavailable": "No project is open, so this project's memory cannot be changed.",
		"global-layer-unavailable": "The memory shared across projects cannot be read right now.",
		notFound: "This entry no longer exists. Refresh to see the current list.",
		turnedOff: "Memory is turned off for this project; you can turn it on in Settings.",
		unknown: "That did not work. Refresh and try again.",
	},
	v2: enKnowledgeV2,
};
