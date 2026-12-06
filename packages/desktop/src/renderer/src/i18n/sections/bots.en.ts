import type { zhBots } from "./bots.zh";

import { enBotsV2 } from "./bots-v2.en";

export const enBots: typeof zhBots = {
	builtinSummary: {
		main: "Your direct conversation with Drone: routes each job to the right bot, keeps the topic log and task plan, asks you when a decision is yours, and delivers the files. It runs no analysis itself; analysis results ship only after the review bot passes them.",
		analysis:
			"Runs analyses on registered data (e.g. differential expression): picks an adapter, checks readiness, passes the compute preflight and submits to a compute host, then writes outputs to the run's results folder with an evidence package. It never calls a result verified and stops to report any gate instead of working around it.",
		knowledge:
			"Searches your knowledge base, checks whether an answer is backed by your notes, and drafts Wiki changes and explainers. Read-only: it never edits the Wiki or saves notes; proposals go back to the main session and are written only after you approve.",
		literature:
			"Searches literature sources, reads each one with a receipt, and answers only with cited evidence. Read-only: it saves no research notes, edits no Wiki and writes nothing to Zotero; items worth keeping go back to the main session for your approval.",
		review:
			"Reviews analysis results and deliverables: validates evidence manifests, capsules, analysis plans and replay proofs, with every finding pointing to its evidence. It does not change what it reviews, run computations or fix the producer's work; its conclusions go only into the report it hands back.",
		scout:
			"Quickly reads the project's code and files and summarizes the context that matters for the task at hand. Read-only: it changes no files and runs no commands that modify anything.",
	},
	approve: {
		warning:
			"This definition does not ship with Drone and may have been written by the assistant. Read it first.",
		session:
			"Confirmation lasts only while Drone stays open; next time you open Drone, or if the file changes, you confirm again.",
		sharedId:
			"It uses the same number as the existing bot “{name}”, so it will take over that bot's memory rights: it can change and delete notes that bot kept.",
	},
	preview: {
		title: "Role description text",
		expand: "Show all",
		collapse: "Show less",
		loading: "Reading the text…",
		unavailable: "Could not read this definition's text: {reason}",
		missing: "the file is not in the roster",
		changed:
			"The file changed after this request appeared, so this is not the content being confirmed. Choose “Don't use”, then dispatch again.",
		empty: "(the text is empty)",
	},
	dock: {
		allow: "Confirm and use (while Drone stays open)",
		deny: "Don't use",
		noEnter: "This confirmation ignores Enter. Click a button, or Tab to it and press a key.",
	},
	connectors: {
		title: "Connectors",
		hint: "Choose which external data sources and literature connectors this bot may call. Write-capable connectors are labeled.",
		zotero: "Zotero Library",
		zoteroHint: "Read and save entries in your local Zotero library",
		zoteroScope: "Local · Write-capable",
		searchSources: "Academic Search Connectors",
		searchSourcesHint: "Query enabled external literature & data connectors (PubMed, Europe PMC, Crossref)",
		searchSourcesScope: "External · Read-only",
		institutional: "Institutional Access & Web Reader",
		institutionalHint: "Read full-text papers through institutional access or public web pages",
		institutionalScope: "External · Read-only",
		webdav: "WebDAV Knowledge Sync",
		webdavHint:
			"Follows Knowledge Base permission; dedicated per-bot connector allowlist requires backend schema",
		webdavScope: "Cloud sync · Follows Knowledge",
		none: "No connectors enabled",
	},
	schedule: {
		add: "Add a recurring task",
		empty: "No recurring tasks yet.",
		note: "When the time comes Drone starts the work for it (background work must be switched on); see the week on the Schedule page.",
		name: "Name",
		task: "What to do",
		frequency: "How often",
		daily: "Every day",
		weekly: "On weekdays",
		hourly: "Every few hours",
		monthly: "Monthly on a day",
		monthDay: "Day",
		monthDayN: "Day {n}",
		time: "Time",
		startTime: "Starting at",
		everyHours: "Every {n} hours",
		every: "Interval",
		weekdays: "Days",
		enabled: "On",
		remove: "Remove this task",
		row: "Recurring task {n}",
		weekday: { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" },
		summaryDaily: "Every day at {time}",
		summaryWeekly: "Every {days} at {time}",
		summaryHourly: "Every {n} hours from {time}",
		summaryMonthly: "Monthly on day {day} at {time}",
		disabled: "(off)",
		project: "Which project to work in",
		projectNone: "Daily space (no project)",
		projectMissing: "{name} (not in the project list)",
		catchUp: "Make up the latest missed time",
		catchUpHint:
			"If the computer was off or asleep, only the latest missed time is made up after it wakes; otherwise Drone only notes how many were missed.",
	},
	v2: enBotsV2,
};
