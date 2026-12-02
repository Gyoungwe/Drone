import type { zhSchedule } from "./schedule.zh";
import { enScheduleV2 } from "./schedule-v2.en";

export const enSchedule: typeof zhSchedule = {
	nav: "Schedule",
	title: "Schedule",
	subtitle:
		"What each bot does on a regular basis this week. Drone works out each time from the task's settings.",
	prevWeek: "Previous week",
	nextWeek: "Next week",
	thisWeek: "Back to this week",
	week: "{from} to {to}",
	time: "Time",
	loading: "Loading the schedule…",
	loadFailed: "Could not load the schedule: {detail}",
	retry: "Try again",
	empty: "No recurring tasks this week. You can add them in a bot's settings.",
	past: "This time has already passed",
	cell: "{bot}: {name}, {time}. Open to change this bot's recurring tasks",
	legend:
		"Dashed boxes have not come yet; grey ones are times already past this week. Click any box to change that bot's recurring tasks.",
	notice: {
		title: "Background work will not run right now",
		daily:
			"Background work is switched off for the daily space (recurring tasks without a project, and messages you send to bots, run there).",
		project: "Background work is switched off for the project “{name}”.",
		exhausted: "“{name}” has used up today's allowance; work resumes tomorrow.",
		unknown: "Could not read the background work switch for “{name}”.",
		dailyName: "Daily space",
		turnOn: "Switch on",
		turning: "Switching on…",
		failed: "Not switched on: {detail}",
	},
	v2: enScheduleV2,
};
