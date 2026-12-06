import { zhScheduleV2 } from "./schedule-v2.zh";

/** 日程页（左侧导航「日程」）与页顶的后台任务提示。 */
export const zhSchedule = {
	nav: "日程",
	title: "日程",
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
