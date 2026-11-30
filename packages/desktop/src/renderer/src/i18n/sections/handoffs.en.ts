import type { zhHandoffs } from "./handoffs.zh";

export const enHandoffs: typeof zhHandoffs = {
	card: {
		title: "Brief",
		label: "Brief and report",
		from: "Assigned by {name}",
		fromUnknown: "Who assigned it was not recorded",
		show: "Show brief and report",
		hide: "Hide brief",
		loading: "Loading the brief…",
		loadFailed: "Could not read the brief: {error}",
		missing: "The brief for this piece of work is no longer available.",
	},
	brief: {
		goal: "Question to answer",
		scope: "What to use",
		acceptance: "What counts as done",
		verification: "How to check",
		deliverables: "What to hand back",
	},
	verdict: {
		pass: "Passed",
		issue: "Has doubts",
		blocked: "Stuck",
	},
	report: {
		title: "Report: {result}",
		evidence: "Grounds",
		findings: "Points raised",
		questions: "Waiting for your decision",
		questionReason: "Why it asks: ",
		working: "Working now; no report yet.",
		noReport: "Did not get done: no report came back.",
		dropped: "{count} points were not accepted because they had no grounds.",
	},
	host: {
		badge: "Noted by Drone",
		title: "This is not the bot's conclusion",
		note: "The bot did not hand in a report. The line below is Drone's note on why; it does not mean the bot found a problem.",
		reason: {
			"no-report": "The work ended, but the bot did not hand in a report (not even after one reminder).",
			"run-interrupted": "Drone quit unexpectedly, so this piece of work was cut off before a report.",
			"run-failed": "This piece of work failed before a report was handed in.",
			"run-aborted": "This piece of work was stopped before a report was handed in.",
		},
	},
	history: {
		changed: "Conclusion changed",
		times: "Handed in {count} times",
		show: "Show every hand-in",
		hide: "Hide hand-ins",
		entry: "Hand-in {n} · {time}",
		counts: "{evidence} grounds · {dropped} points not accepted",
	},
	evidence: {
		line: "line {n}",
		column: "column {n}",
		sheet: "sheet {name}",
		row: "table row {n}",
		open: "Open file {path}",
		noProject: "This piece of work belongs to no project, so the file cannot be opened here.",
		notOpenable: "This is not a plain relative path inside the project folder, so it is not opened here.",
		command: "Command",
		excerpt: "Output excerpt",
		truncated: "Excerpt cut short; only the first part was kept.",
	},
	waiting: {
		badge: "Waiting for you",
		handled: "I've handled it",
		handledHint:
			"Takes one off the waiting count and is kept in this record; the bot is not told. If it reports again, it counts as waiting again.",
		handledDone: "Marked as handled",
		handledFailed: "Not marked: {detail}",
	},
	signature: {
		invalid:
			"This record cannot be checked; it may have been changed outside Drone. The pre-delivery review does not accept it.",
	},
	text: {
		more: "Show all",
		less: "Show less",
	},
};
