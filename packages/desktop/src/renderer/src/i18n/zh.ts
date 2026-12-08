import { zhAsk } from "./sections/ask.zh";
import { zhBots } from "./sections/bots.zh";
import { zhComposer } from "./sections/composer.zh";
import { zhError } from "./sections/error.zh";
import { zhExamples } from "./sections/examples.zh";
import { zhFirstRun } from "./sections/first-run.zh";
import { zhHandoffs } from "./sections/handoffs.zh";
import { zhHome } from "./sections/home.zh";
import { zhLiteratureV2 } from "./sections/literature-v2.zh";
import { zhMemoryPage } from "./sections/memory-page.zh";
import { zhMessage } from "./sections/message.zh";
import { zhMobileV2 } from "./sections/mobile-v2.zh";
import { zhPanel } from "./sections/panel.zh";
import { zhResource } from "./sections/resource.zh";
import { zhSchedule } from "./sections/schedule.zh";
import { zhSettings } from "./sections/settings.zh";
import { zhSkillsCatalog } from "./sections/skills-catalog.zh";
import { zhSkillsConnections } from "./sections/skills-connections.zh";
import { zhToast } from "./sections/toast.zh";
import { zhWorkbench } from "./sections/workbench.zh";

/** 中文语言包（作为 key 的结构定义，en.ts 与之同形） */
export const zh = {
	workflows: {
		advanced: "高级：全部原始技能（{count}）",
		compact: "收起高级技能",
		unavailable: "当前会话未注册可用命令",
	},
	examples: zhExamples,
	firstRun: zhFirstRun,
	common: {
		cancel: "取消",
		delete: "删除",
		close: "关闭",
	},
	decisionFallback: {
		lowConfidence: "置信度不足",
		malformed: "响应异常",
		timeout: "请求超时",
		httpError: "接口异常",
		network: "网络异常",
		circuitOpen: "熔断保护",
		disabled: "未启用",
		noKey: "未配置密钥",
		localNotInstalled: "本地模型未安装",
		aborted: "已取消",
	},
	skillsCatalog: zhSkillsCatalog,
	ask: zhAsk,
	appError: {
		title: "界面出现异常",
		desc: "渲染层发生错误：{detail}",
		reload: "重新加载",
	},
	panel: zhPanel,
	process: {
		label: "过程",
		running: "进行中",
		stopped: "已停止",
		stages: "{count} 个阶段",
		tools: "{count} 次工具",
		subagents: "{count} 个子代理",
		earlier: "前面 {count} 步",
	},
	turnFooter: {
		files: "{count} 个文件",
		tools: "{count} 次工具",
		responses: "{count} 次响应",
		errors: "{count} 个错误",
		inPanel: "在右侧「过程」页签查看明细",
		outputAverage: "本轮平均 {rate} 输出 tok/s（含工具等待）",
	},
	workbench: zhWorkbench,
	bots: zhBots,
	handoffs: zhHandoffs,
	schedule: zhSchedule,
	literature: zhLiteratureV2,
	memoryPage: zhMemoryPage,
	mobileV2: zhMobileV2,

	skillsConnections: zhSkillsConnections,

	update: {
		confirmRunning: "还有 {count} 个回合正在运行，重启安装更新会中断它们。仍要重启吗？",
		restart: "重启",
	},
	composer: zhComposer,
	selection: {
		addToChat: "添加到对话",
		continueNew: "在新会话继续",
		busyHint: "当前任务完成后再分叉",
	},
	slash: {
		noMatch: "没有匹配的命令",
		argPlaceholder: "输入参数…",
		skillArgPlaceholder: "说说要用它做什么…",
		pillTitle: "{command}（Esc 或 × 撤销）",
		removePill: "移除命令",
		group: {
			setup: "工具专用初始化",
			support: "内部共用参考",
			builtin: "内置命令",
			template: "模板",
			skill: "技能",
			extension: "扩展",
		},
		feedback: {
			compacted: "已开始压缩上下文",
			renamed: "会话已改名：{name}",
			noName: "用法：/name <名字>",
			exported: "已导出：{path}",
			exportCancelled: "已取消导出",
			noSession: "请先选择项目目录并创建会话",
		},
	},
	at: {
		noMatch: "没有匹配的文件",
		noMatchAny: "没有匹配的子智能体或文件",
		subagentsHeader: "子智能体 · 派发到本会话（↑↓ 选择，Enter 确认）",
		filesHeader: "文件",
		subagentNeedsPanel: "项目级 · 在面板勾选信任后派发",
	},
	thinkingLevels: {
		off: "关闭",
		minimal: "最低",
		low: "低",
		medium: "中",
		high: "高",
		xhigh: "特高",
		max: "最大",
	},
	compaction: {
		running: "正在压缩上下文",
		done: "已压缩上下文",
		cancelled: "已取消压缩",
		failed: "压缩失败：{error}",
		summary: "摘要",
		reason: {
			manual: "手动",
			threshold: "自动（上下文阈值）",
			overflow: "自动（溢出恢复）",
		},
	},
	permission: {
		deny: "拒绝",
		allow: "允许",
		allowAlways: "本项目总是允许",
		allowAlwaysHint: "以后在本项目里同一类操作不再询问（记在 workspaces.json）",
		allowOnce: "只这一次",
		allowSession: "本会话允许",
		allowSessionHint: "本会话内同一类操作不再询问；关闭会话后失效，不写入长期规则",
		viewRun: "查看该运行",
	},
	trust: {
		eyebrow: "安全确认",
		title: "信任此项目文件夹？",
		message:
			"该项目包含 .pi 配置或 .agents/skills，信任后将加载项目级设置、提示词并执行项目扩展。只信任你了解的文件夹。",
		trust: "信任",
		deny: "不信任",
		queued: "还有 {count} 个项目等待确认",
	},
	message: zhMessage,
	resource: zhResource,
	diff: {
		workedFor: "本轮工作 {duration}",
	},
	projects: {
		daily: "日常",
		running: "进行中",
		untitled: "未命名会话",
		messages: "{count} 条消息",
		selectProject: "选择项目目录",
	},
	delivery: {
		open: "打开",
	},
	notify: {
		doneTitle: "Drone · 任务完成",
		doneBody: "回到 Drone 查看结果",
	},
	settings: zhSettings,
	home: zhHome,
	error: zhError,
	contextMenu: {
		failed: "操作失败",
		renamed: "已重命名",
		file: {
			view: "查看",
			download: "下载…",
			addToChat: "加入对话",
			openDefault: "用默认应用打开",
			reveal: "在文件夹中显示",
			openInEditor: "在 VS Code 中打开",
			copyPath: "复制路径",
			copyRelativePath: "复制相对路径",
			cut: "剪切",
			copy: "复制",
			rename: "重命名",
			delete: "删除",
			renameTitle: "重命名文件",
			confirmDelete: "把「{name}」移到回收站？",
		},
		session: {
			open: "打开",
			renameTitle: "重命名任务",
			deleteTitle: "删除「{name}」？",
			deleteBody: "会话记录会一起删除，此操作不可撤销。",
		},
		tab: {
			close: "关闭",
			closeOthers: "关闭其他",
			closeRight: "关闭右侧",
			closeAll: "全部关闭",
			pin: "置顶",
			unpin: "取消置顶",
			rename: "重命名",
			hide: "隐藏",
			delete: "删除任务",
			confirmDelete: "删除这个任务及其会话记录？此操作不可撤销。",
		},
	},
	toast: zhToast,
};

export type Messages = typeof zh;
