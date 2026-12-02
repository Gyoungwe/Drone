import { zhScheduleV2 } from "./schedule-v2.zh";

/** 日程页（左侧导航「日程」）与页顶的后台任务提示。 */
export const zhSchedule = {
	nav: "日程",
	title: "日程",
	subtitle: "各个 bot 每周定期要做的事。每一格的时刻由 Drone 按这项任务的设定算出。",
	prevWeek: "上一周",
	nextWeek: "下一周",
	thisWeek: "回到本周",
	week: "{from} 至 {to}",
	time: "时刻",
	loading: "正在读日程…",
	loadFailed: "没读到日程：{detail}",
	retry: "再试一次",
	empty: "这一周没有要做的定期任务。可以在 bot 的设定里添加。",
	past: "这个时刻已经过了",
	cell: "{bot}：{name}，{time}。点开去改这个 bot 的定期任务",
	legend: "虚线框是还没到的，灰色是这一周已经过去的时刻。点任何一格，可以去改这个 bot 的定期任务。",
	notice: {
		title: "后台任务现在不会运行",
		daily: "日常空间（不属于任何项目的定期任务和发给 bot 的消息在这里做）的后台任务开关是关着的。",
		project: "项目「{name}」的后台任务开关是关着的。",
		exhausted: "「{name}」今天的用量已到上限，明天才会再做。",
		unknown: "没读到「{name}」的后台任务开关。",
		dailyName: "日常空间",
		turnOn: "打开开关",
		turning: "正在打开…",
		failed: "没打开：{detail}",
	},
	v2: zhScheduleV2,
};
