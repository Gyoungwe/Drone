import type { Language } from "../../i18n";

/** Bot 能力方法完整分组（顺序即界面筛选条与清单顺序）。 */
export const V2_BOT_TOOL_GROUPS = [
	"orchestration",
	"studio",
	"analysis",
	"evidence",
	"literature",
	"memory",
	"basic",
	"other",
] as const;

export type V2BotToolGroup = (typeof V2_BOT_TOOL_GROUPS)[number];

type Label = Record<Language, string>;

const GROUP_LABELS: Readonly<Record<V2BotToolGroup, Label>> = {
	orchestration: { zh: "多代理与任务编排", en: "Multi-agent & Orchestration" },
	studio: { zh: "能力工坊 Studio", en: "Capability Studio" },
	analysis: { zh: "生信分析与实验工具", en: "Bioinformatics & Lab Analysis" },
	evidence: { zh: "证据溯源与复核", en: "Evidence & Verification" },
	literature: { zh: "文献与知识库", en: "Literature & Knowledge" },
	memory: { zh: "记忆与课题管理", en: "Memory & Project" },
	basic: { zh: "文件与终端基础", en: "Files & Terminal" },
	other: { zh: "第三方扩展工具", en: "Third-party Extension Tools" },
};

export function v2ToolGroupLabel(group: V2BotToolGroup, language: Language): string {
	return GROUP_LABELS[group][language];
}

const tool = (group: Exclude<V2BotToolGroup, "other">, zh: string, en: string) => ({
	group,
	label: { zh, en },
});

/** 覆盖宿主、packages/harness 与全部 @gyoungwe/* 内置扩展注册的工具目录。 */
const BUILTIN_TOOLS: Readonly<Record<string, { group: Exclude<V2BotToolGroup, "other">; label: Label }>> = {
	// 多代理与任务编排
	subagent: tool("orchestration", "委派子助手执行任务", "Delegate task to subagent"),
	ask_user: tool("orchestration", "向你提问确认", "Ask you a question"),
	todo: tool("orchestration", "维护待办清单", "Manage to-do list"),
	set_status: tool("orchestration", "报告当前进度", "Report progress status"),
	deliver_files: tool("orchestration", "交付结果文件", "Deliver result files"),
	contact_supervisor: tool("orchestration", "向主助手请示", "Contact supervisor bot"),
	handoff_report: tool("orchestration", "提交交接汇报", "Submit handoff report"),
	handoff_candidates: tool("orchestration", "列出可交接对象", "List handoff candidates"),
	bot_roster: tool("orchestration", "查看助手名册", "Inspect bot roster"),
	bot_propose: tool("orchestration", "提议创建或调整助手", "Propose bot changes"),
	bot_wait: tool("orchestration", "等待异步事件或任务", "Wait for event or task"),
	channel_list: tool("orchestration", "列出协作频道", "List collaboration channels"),
	channel_post: tool("orchestration", "发送频道消息", "Post to channel"),
	channel_subscribe: tool("orchestration", "订阅频道消息", "Subscribe to channel"),
	channel_unsubscribe: tool("orchestration", "取消频道订阅", "Unsubscribe from channel"),
	item_list: tool("orchestration", "列出协作事项", "List work items"),
	item_show: tool("orchestration", "查看事项详情", "Show work item details"),
	item_open: tool("orchestration", "新建协作事项", "Open work item"),
	item_update: tool("orchestration", "更新事项状态", "Update work item"),
	item_note: tool("orchestration", "添加事项备注", "Add work item note"),
	item_close: tool("orchestration", "关闭协作事项", "Close work item"),
	capability_load: tool("orchestration", "按需加载扩展能力", "Load capability on demand"),
	tool_search: tool("orchestration", "检索可用工具", "Search available tools"),
	codemode: tool("orchestration", "代码编排执行工具链", "Execute tool chain via codemode"),
	harness_recall: tool("orchestration", "召回历史上下文", "Recall harness context"),

	// 能力工坊 Studio
	studio_check: tool("studio", "检查技能与扩展环境", "Check studio skills & environment"),
	studio_import: tool("studio", "导入技能或包装本地脚本", "Import skill or wrap local script"),
	studio_verify: tool("studio", "校验技能、扩展、MCP 与 Hook", "Verify skill, extension, MCP & hook"),
	studio_distill_skill: tool("studio", "沉淀已复现流程为可复用技能", "Distill verified workflow into skill"),

	// 生信分析与实验工具
	analysis_list_adapters: tool("analysis", "查看可用分析流程", "List available analysis workflows"),
	analysis_assess_readiness: tool("analysis", "分析前环境与数据检查", "Pre-analysis readiness check"),
	analysis_prepare_evidence: tool("analysis", "整理分析依据清单", "Prepare analysis evidence"),
	analysis_run: tool("analysis", "执行分析流程", "Run analysis workflow"),
	bio_environment: tool("analysis", "准备生信软件环境", "Prepare bioinformatics environment"),
	bio_env_registry: tool("analysis", "查看已登记软件环境", "Inspect registered environments"),
	bio_db: tool("analysis", "查询生物参考数据库", "Query biological databases"),
	omics_fetch: tool("analysis", "获取组学公开数据", "Fetch omics datasets"),
	show_image: tool("analysis", "在对话中展示图表", "Display figures in chat"),
	compute_route: tool("analysis", "选择算力执行主机", "Route compute host"),
	ssh: tool("analysis", "登录远程主机执行", "Run commands on remote host"),
	ssh_hosts: tool("analysis", "列出可用远程主机", "List configured SSH hosts"),
	discovery_bind_workspace: tool("analysis", "绑定探索工作区", "Bind discovery workspace"),
	discovery_cancel_execution: tool("analysis", "取消运行中的探索任务", "Cancel discovery execution"),
	discovery_close_kernel: tool("analysis", "关闭交互计算内核", "Close compute kernel"),
	discovery_create_kernel: tool("analysis", "启动交互计算内核", "Create compute kernel"),
	discovery_create_plan: tool("analysis", "制定探索分析计划", "Create discovery plan"),
	discovery_execute_kernel: tool("analysis", "在内核中执行代码", "Execute code in kernel"),
	discovery_execution_environment: tool("analysis", "检查探索执行环境", "Inspect execution environment"),
	discovery_execution_receipt: tool("analysis", "查看执行回执记录", "Read execution receipt"),
	discovery_export_script: tool("analysis", "导出可复现脚本", "Export reproducible script"),
	discovery_list_kernels: tool("analysis", "列出运行中内核", "List active kernels"),
	discovery_list_records: tool("analysis", "列出探索记录", "List discovery records"),
	discovery_reconcile_executions: tool("analysis", "核对异步执行状态", "Reconcile executions"),
	discovery_record_inquiry: tool("analysis", "记录探索问询", "Record discovery inquiry"),
	discovery_search_records: tool("analysis", "检索探索历史记录", "Search discovery records"),
	discovery_status: tool("analysis", "查看探索状态", "Check discovery status"),
	experiment_ledger_read: tool("analysis", "读取实验台账", "Read experiment ledger"),
	experiment_ledger_record: tool("analysis", "登记实验台账", "Record experiment ledger"),

	// 证据溯源与复核
	evidence_capture: tool("evidence", "采集运行证据快照", "Capture execution evidence"),
	evidence_freeze_plan: tool("evidence", "冻结分析方案基线", "Freeze analysis plan"),
	evidence_validate_manifest: tool("evidence", "核对依据清单", "Validate evidence manifest"),
	evidence_validate_capsule: tool("evidence", "核对依据封装包", "Validate evidence capsule"),
	evidence_validate_analysis_plan: tool("evidence", "核对分析方案", "Validate analysis plan"),
	evidence_verify_replay: tool("evidence", "复现重做核对", "Verify replay"),
	provenance_graph_record: tool("evidence", "记录血缘溯源节点", "Record provenance node"),
	provenance_graph_query: tool("evidence", "查询结果溯源图谱", "Query provenance graph"),
	citation_verify: tool("evidence", "核验文献引用真实性", "Verify paper citations"),
	inquiry_bind: tool("evidence", "绑定问询上下文", "Bind inquiry context"),
	inquiry_decision: tool("evidence", "记录问询裁定", "Record inquiry decision"),
	inquiry_promote_run: tool("evidence", "晋升验证通过的运行", "Promote verified run"),
	inquiry_read: tool("evidence", "读取问询记录", "Read inquiry records"),
	inquiry_record: tool("evidence", "写入问询记录", "Write inquiry record"),
	inquiry_recover: tool("evidence", "恢复中断的问询", "Recover inquiry"),
	inquiry_rerun: tool("evidence", "重跑问询核验", "Rerun inquiry"),

	// 文献与知识库
	literature_search: tool("literature", "检索学术文献", "Search academic literature"),
	literature_fulltext: tool("literature", "获取文献全文", "Fetch paper fulltext"),
	web_search: tool("literature", "联网检索资料", "Search the web"),
	webfetch: tool("literature", "读取网页正文", "Read web page"),
	fetch_content: tool("literature", "抓取外部网页与文档", "Fetch external content"),
	research_search_sources: tool("literature", "检索文献来源", "Search literature sources"),
	research_read_source: tool("literature", "精读原文来源", "Read original paper"),
	research_answer_sources: tool("literature", "基于原文作答", "Answer grounded in sources"),
	research_deposit_research_note: tool("literature", "沉淀研究笔记", "Deposit research note"),
	research_loop: tool("literature", "多轮深度文献检索", "Multi-round literature search"),
	research_status: tool("literature", "查看文献检索进度", "Check research progress"),
	connector_list: tool("literature", "列出可用文献数据源", "List data connectors"),
	connector_get: tool("literature", "读取数据源配置", "Read data connector"),
	research_zotero_save: tool("literature", "保存文献到 Zotero", "Save to Zotero"),
	research_zotero_status: tool("literature", "检查 Zotero 状态", "Check Zotero status"),
	research_zotero_update: tool("literature", "更新 Zotero 条目", "Update Zotero item"),
	knowledge_read: tool("literature", "读取知识库条目", "Read knowledge-base entry"),
	knowledge_search: tool("literature", "搜索知识库", "Search knowledge base"),
	knowledge_status: tool("literature", "查看知识库状态", "Check knowledge base"),
	knowledge_submit: tool("literature", "提交条目到知识库", "Submit to knowledge base"),
	knowledge_cloud_sync: tool("literature", "同步云端知识库", "Sync cloud knowledge base"),
	research_prepare_knowledge: tool("literature", "准备知识入库材料", "Prepare knowledge material"),
	research_search_knowledge: tool("literature", "检索知识库综述", "Search knowledge base"),
	research_read_knowledge: tool("literature", "阅读知识库原文", "Read knowledge source"),
	research_maintain_knowledge: tool("literature", "整理维护知识库", "Maintain knowledge base"),
	research_propose_wiki_update: tool("literature", "提议综述条目更新", "Propose wiki update"),
	research_wiki_review_status: tool("literature", "查看综述审阅状态", "Check wiki review status"),
	research_check_answer: tool("literature", "核对知识库回答", "Check grounded answer"),
	research_restore_evidence: tool("literature", "找回知识依据", "Restore knowledge evidence"),
	research_delegate_knowledge: tool("literature", "委派知识库工序", "Delegate knowledge task"),
	research_knowledge_status: tool("literature", "查看课题知识库状态", "Check research knowledge status"),
	research_topics: tool("literature", "列出研究主题", "List research topics"),
	research_resume_topic: tool("literature", "续接研究主题", "Resume research topic"),
	research_update_topic: tool("literature", "更新研究主题", "Update research topic"),
	research_archive_topic: tool("literature", "归档研究主题", "Archive research topic"),
	research_archive_explainer: tool("literature", "归档解释说明文档", "Archive explainer"),
	research_search_explainers: tool("literature", "检索解释说明文档", "Search explainers"),
	research_task_status: tool("literature", "查看研究任务状态", "Check research task status"),

	// 记忆与课题管理
	memory_save: tool("memory", "写入长期记忆", "Save long-term memory"),
	memory_search: tool("memory", "检索长期记忆", "Search long-term memory"),
	memory_read: tool("memory", "读取记忆详情", "Read memory entry"),
	memory_edit: tool("memory", "修改记忆条目", "Edit memory entry"),
	memory_delete: tool("memory", "删除记忆条目", "Delete memory entry"),
	memory_list: tool("memory", "列出长期记忆", "List memory entries"),
	workbench_status: tool("memory", "查看课题工作台状态", "Check project workbench status"),
	task_status: tool("memory", "查看任务进度", "Check task progress"),
	task_plan: tool("memory", "拟定任务计划", "Plan task"),
	task_wait: tool("memory", "等待任务完成", "Wait for task"),
	task_reconcile: tool("memory", "核对任务状态", "Reconcile task status"),
	task_evidence_restore: tool("memory", "找回任务依据", "Recover task evidence"),

	// 文件与终端基础（保留 read 在 grep 之前以兼容默认工具顺序）
	read: tool("basic", "读文件", "Read files"),
	grep: tool("basic", "在文件里搜索", "Search inside files"),
	find: tool("basic", "按名字找文件", "Find files by name"),
	ls: tool("basic", "列出文件夹内容", "List folder contents"),
	write: tool("basic", "写文件", "Write files"),
	edit: tool("basic", "修改文件", "Edit files"),
	bash: tool("basic", "在终端执行命令", "Run terminal commands"),
};

const PREFIX_RULES: ReadonlyArray<{
	prefix: string;
	group: Exclude<V2BotToolGroup, "other">;
	zhPrefix: string;
	enPrefix: string;
}> = [
	{ prefix: "studio_", group: "studio", zhPrefix: "能力工坊", enPrefix: "Studio" },
	{ prefix: "analysis_", group: "analysis", zhPrefix: "生信分析", enPrefix: "Analysis" },
	{ prefix: "bio_", group: "analysis", zhPrefix: "生信工具", enPrefix: "Bio" },
	{ prefix: "lab_", group: "analysis", zhPrefix: "实验工具", enPrefix: "Lab" },
	{ prefix: "compute_", group: "analysis", zhPrefix: "算力调度", enPrefix: "Compute" },
	{ prefix: "ssh_", group: "analysis", zhPrefix: "远程主机", enPrefix: "SSH" },
	{ prefix: "discovery_", group: "analysis", zhPrefix: "探索分析", enPrefix: "Discovery" },
	{ prefix: "omics_", group: "analysis", zhPrefix: "组学数据", enPrefix: "Omics" },
	{ prefix: "experiment_", group: "analysis", zhPrefix: "实验台账", enPrefix: "Experiment" },
	{ prefix: "evidence_", group: "evidence", zhPrefix: "证据核验", enPrefix: "Evidence" },
	{ prefix: "provenance_", group: "evidence", zhPrefix: "溯源图谱", enPrefix: "Provenance" },
	{ prefix: "inquiry_", group: "evidence", zhPrefix: "问询核验", enPrefix: "Inquiry" },
	{ prefix: "citation_", group: "evidence", zhPrefix: "引用核验", enPrefix: "Citation" },
	{ prefix: "research_", group: "literature", zhPrefix: "文献研究", enPrefix: "Research" },
	{ prefix: "literature_", group: "literature", zhPrefix: "学术文献", enPrefix: "Literature" },
	{ prefix: "knowledge_", group: "literature", zhPrefix: "知识库", enPrefix: "Knowledge" },
	{ prefix: "obsidian_", group: "literature", zhPrefix: "Obsidian 知识库", enPrefix: "Obsidian" },
	{ prefix: "connector_", group: "literature", zhPrefix: "数据源", enPrefix: "Connector" },
	{ prefix: "zotero_", group: "literature", zhPrefix: "Zotero", enPrefix: "Zotero" },
	{ prefix: "web_", group: "literature", zhPrefix: "联网检索", enPrefix: "Web" },
	{ prefix: "memory_", group: "memory", zhPrefix: "长期记忆", enPrefix: "Memory" },
	{ prefix: "task_", group: "memory", zhPrefix: "课题任务", enPrefix: "Task" },
	{ prefix: "workbench_", group: "memory", zhPrefix: "工作台", enPrefix: "Workbench" },
	{ prefix: "bot_", group: "orchestration", zhPrefix: "助手协作", enPrefix: "Bot" },
	{ prefix: "handoff_", group: "orchestration", zhPrefix: "任务交接", enPrefix: "Handoff" },
	{ prefix: "channel_", group: "orchestration", zhPrefix: "协作频道", enPrefix: "Channel" },
	{ prefix: "item_", group: "orchestration", zhPrefix: "协作事项", enPrefix: "Item" },
	{ prefix: "harness_", group: "orchestration", zhPrefix: "编排上下文", enPrefix: "Harness" },
	{ prefix: "capability_", group: "orchestration", zhPrefix: "能力加载", enPrefix: "Capability" },
	{ prefix: "tool_", group: "orchestration", zhPrefix: "工具调度", enPrefix: "Tool" },
];

export interface V2BotToolOption {
	name: string;
	group: V2BotToolGroup;
	label: string;
}

function resolveExtraTool(name: string, language: Language): V2BotToolOption {
	const lower = name.toLowerCase();
	for (const rule of PREFIX_RULES) {
		if (lower.startsWith(rule.prefix)) {
			const suffix = name.slice(rule.prefix.length).replaceAll("_", " ").trim();
			const prefixText = language === "zh" ? rule.zhPrefix : rule.enPrefix;
			return {
				name,
				group: rule.group,
				label: suffix ? `${prefixText} · ${suffix}` : prefixText,
			};
		}
	}
	return {
		name,
		group: "other",
		label: language === "zh" ? `扩展方法 · ${name}` : `Extension tool · ${name}`,
	};
}

/** 返回所有内置工具 + 当前 Bot 挂载的额外工具（按前缀智能归组，不落入「未分组」）。 */
export function v2BotToolOptions(current: readonly string[], language: Language): V2BotToolOption[] {
	const known = Object.entries(BUILTIN_TOOLS).map<V2BotToolOption>(([name, entry]) => ({
		name,
		group: entry.group,
		label: entry.label[language],
	}));
	const seen = new Set(Object.keys(BUILTIN_TOOLS));
	const extra: V2BotToolOption[] = [];
	for (const name of current) {
		if (seen.has(name)) continue;
		seen.add(name);
		extra.push(resolveExtraTool(name, language));
	}
	return [...known, ...extra];
}
