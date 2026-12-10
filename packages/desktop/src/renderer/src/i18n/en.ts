import { enAsk } from "./sections/ask.en";
import { enBots } from "./sections/bots.en";
import { enComposer } from "./sections/composer.en";
import { enError } from "./sections/error.en";
import { enFirstRun } from "./sections/first-run.en";
import { enHandoffs } from "./sections/handoffs.en";
import { enHome } from "./sections/home.en";
import { enLiteratureV2 } from "./sections/literature-v2.en";
import { enMemoryPage } from "./sections/memory-page.en";
import { enMessage } from "./sections/message.en";
import { enMobileV2 } from "./sections/mobile-v2.en";
import { enPanel } from "./sections/panel.en";
import { enResource } from "./sections/resource.en";
import { enSchedule } from "./sections/schedule.en";
import { enSettings } from "./sections/settings.en";
import { enSkillsCatalog } from "./sections/skills-catalog.en";
import { enSkillsConnections } from "./sections/skills-connections.en";
import { enToast } from "./sections/toast.en";
import { enWorkbench } from "./sections/workbench.en";
import type { Messages } from "./zh";

/** English language pack (mirrors zh.ts shape) */
export const en: Messages = {
	workflows: {
		advanced: "Advanced: all original research tools ({count})",
		compact: "Hide specialized tools",
		unavailable: "No eligible command registered in this session",
	},
	firstRun: enFirstRun,
	common: {
		cancel: "Cancel",
		delete: "Delete",
		close: "Close",
	},
	subagentActivity: {
		activeCount: "{count} subagent(s) working",
		activeLabel: "{count} subagent(s) working · {task}",
		activeList: "Active subagents",
		stalledTask: "includes a stalled task",
		stalledShort: "Possibly stalled",
		stalled: "Possibly stalled (last activity {time} ago)",
		justNow: "Active just now",
		minutesAgo: "Active {count} min ago",
		updates: "{count} updates",
		steps: "{count} steps",
		step: "Step {count}",
		dispatched: "Dispatched",
		running: "Working",
		done: "Done",
		failed: "Failed",
		pass: "Passed",
		revise: "Needs changes ({count})",
		assignment: "Assigned by main",
		showBrief: "Expand brief",
		hideBrief: "Collapse brief",
		noTask: "No task details recorded",
		briefGoal: "Goal",
		briefScope: "Scope",
		briefAcceptance: "Acceptance",
		briefVerify: "Verification",
		briefReport: "Report",
		reviewFiles: "Review files",
		activityTitle: "Live activity",
		activityTool: "Tool activity",
		noActivity: "No visible activity yet",
		showActivities: "Show all {count} updates",
		hideActivities: "Collapse activity",
		reportTitle: "Report and signed handoff",
		noOutputYet: "No result summary yet",
		openFullInspector: "View signed handoff and full child session",
		artifacts: "Artifacts",
	},
	decisionFallback: {
		lowConfidence: "low confidence",
		malformed: "malformed response",
		timeout: "timed out",
		httpError: "HTTP error",
		network: "network error",
		circuitOpen: "circuit breaker open",
		disabled: "disabled",
		noKey: "missing API key",
		localNotInstalled: "local engine not installed",
		aborted: "aborted",
	},
	skillsCatalog: enSkillsCatalog,
	ask: enAsk,
	appError: {
		title: "Something went wrong",
		desc: "A rendering error occurred: {detail}",
		reload: "Reload",
	},
	panel: enPanel,
	workbench: enWorkbench,
	bots: enBots,
	handoffs: enHandoffs,
	schedule: enSchedule,
	literature: enLiteratureV2,
	memoryPage: enMemoryPage,
	mobileV2: enMobileV2,
	skillsConnections: enSkillsConnections,
	update: {
		confirmRunning:
			"{count} turn(s) are still running. Restarting to install the update will interrupt them. Restart anyway?",
		restart: "Restart",
	},
	composer: enComposer,
	selection: {
		addToChat: "Add to chat",
		continueNew: "Continue in new chat",
		busyHint: "Fork after the current task finishes",
	},
	slash: {
		noMatch: "No matching commands",
		argPlaceholder: "Type arguments…",
		skillArgPlaceholder: "Describe what you want it to do…",
		pillTitle: "{command} (Esc or × to undo)",
		removePill: "Remove command",
		group: {
			setup: "Tool-specific setup",
			support: "Internal shared references",
			builtin: "Built-in",
			template: "Templates",
			skill: "Skills",
			extension: "Extensions",
		},
		feedback: {
			compacted: "Context compaction started",
			renamed: "Session renamed: {name}",
			noName: "Usage: /name <name>",
			exported: "Exported: {path}",
			exportCancelled: "Export cancelled",
			noSession: "Pick a project directory and create a session first",
		},
	},
	at: {
		noMatch: "No matching files",
		noMatchAny: "No matching subagents or files",
		subagentsHeader: "Subagents · dispatch to this session (↑↓ to choose, Enter to confirm)",
		filesHeader: "Files",
		subagentNeedsPanel: "project-level · trust it in the panel to dispatch",
	},
	thinkingLevels: {
		off: "Off",
		minimal: "Minimal",
		low: "Low",
		medium: "Medium",
		high: "High",
		xhigh: "XHigh",
		max: "Max",
	},
	compaction: {
		running: "Compacting context",
		done: "Context compacted",
		cancelled: "Compaction cancelled",
		failed: "Compaction failed: {error}",
		summary: "Summary",
		reason: {
			manual: "manual",
			threshold: "auto (context threshold)",
			overflow: "auto (overflow recovery)",
		},
	},
	permission: {
		deny: "Deny",
		allow: "Allow",
		allowAlways: "Always allow (this project)",
		allowAlwaysHint: "The same kind of action no longer asks in this project (saved in workspaces.json)",
		allowOnce: "Just this once",
		allowSession: "Allow for this session",
		allowSessionHint:
			"The same kind of action no longer asks in this session; ends when the session closes and writes no long-term rule",
		allowSessionSshHost: "Allow routine commands on this host for this session",
		allowSessionSshHostHint:
			"Routine SSH commands to this host are allowed for this session; irreversible commands still need individual approval",
		botTask: "From {agent} · task: {task}",
		viewRun: "View this run",
	},
	trust: {
		eyebrow: "Security check",
		title: "Trust this project folder?",
		message:
			"This project contains .pi config or .agents/skills. Trusting loads project settings, prompts and executes project extensions. Only trust folders you know.",
		trust: "Trust",
		deny: "Do not trust",
		queued: "{count} more projects awaiting decision",
	},
	message: enMessage,
	resource: enResource,
	diff: {
		workedFor: "Worked for {duration}",
	},
	projects: {
		daily: "Daily",
		running: "In progress",
		untitled: "Untitled session",
		messages: "{count} messages",
		selectProject: "Pick project directory",
	},
	delivery: {
		open: "Open",
	},
	notify: {
		doneTitle: "Drone · Task finished",
		doneBody: "Switch back to Drone to see the result",
	},
	settings: enSettings,
	home: enHome,
	error: enError,
	contextMenu: {
		failed: "Action failed",
		renamed: "Renamed",
		file: {
			view: "View",
			download: "Download…",
			addToChat: "Add to chat",
			openDefault: "Open with default app",
			reveal: "Show in folder",
			openInEditor: "Open in VS Code",
			copyPath: "Copy path",
			copyRelativePath: "Copy relative path",
			cut: "Cut",
			copy: "Copy",
			rename: "Rename",
			delete: "Delete",
			renameTitle: "Rename file",
			confirmDelete: "Move “{name}” to the trash?",
		},
		session: {
			open: "Open",
			renameTitle: "Rename task",
			archive: "Archive session",
			unarchive: "Restore session",
			archivedToast: "Session archived",
			unarchivedToast: "Session restored",
			deleteTitle: "Delete “{name}”?",
			deleteBody: "Its conversation history is deleted too. This cannot be undone.",
		},
		sessionSearch: {
			title: "Search sessions",
			subtitle: "Jump to any session by title, project directory, or preview",
			placeholder: "Search session title, project, or preview…",
			scopeAll: "All",
			scopeActive: "Active",
			scopeArchived: "Archived",
			archivedTag: "Archived",
			restore: "Restore",
			empty: "No matching sessions found",
			emptyArchived: "No archived sessions",
			footerHint: "↑/↓ Navigate · Enter Open · ESC Close",
			messagesCount: "{count} messages",
		},
		tab: {
			rename: "Rename",
			delete: "Delete task",
		},
	},
	toast: enToast,
};
