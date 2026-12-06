import { zhComputeV2 } from "./compute-v2.zh";
export const zhPanel = {
	subagents: {
		source: {
			builtin: "内置",
			user: "用户",
			project: "项目",
		},
		untrusted: "项目 · 未信任",
		errors: {
			untrusted: "{agent} 是未信任项目的项目级定义，不能派发",
		},
		dispatchFailed: "派发被拒绝：{error}",
		citeHeader: "子智能体 {agent} 的结果（{time}）：",
	},
	compute: {
		v2: zhComputeV2,
	},
};
