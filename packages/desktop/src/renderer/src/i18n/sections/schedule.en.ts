import type { zhSchedule } from "./schedule.zh";
import { enScheduleV2 } from "./schedule-v2.en";

export const enSchedule: typeof zhSchedule = {
	nav: "Schedule",
	title: "Schedule",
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
