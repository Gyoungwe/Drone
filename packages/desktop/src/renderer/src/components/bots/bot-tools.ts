import type { Language } from "../../i18n";

/** 「可用的方法与资源」的用途分组（顺序即表单里的显示顺序）。 */
export const BOT_TOOL_GROUPS = [
	"analysis",
	"compute",
	"bio",
	"delivery",
	"literature",
	"knowledge",
	"review",
	"project",
	"basic",
	"other",
] as const;
export type BotToolGroup = (typeof BOT_TOOL_GROUPS)[number];

type Label = Record<Language, string>;
const tool = (group: Exclude<BotToolGroup, "other">, zh: string, en: string) => ({
	group,
	label: { zh, en },
});

/**
 * 宿主维护的工具中文名与分组：只覆盖宿主自带与随包插件的工具。表里没有的（插件注册的其它工具）
 * 归「未分组」，显示为「不在 Drone 自带清单里的方法」并在次要文字里给出内部名称。
 */
const HOST_TOOLS: Readonly<Record<string, { group: Exclude<BotToolGroup, "other">; label: Label }>> = {
	analysis_list_adapters: tool("analysis", "查看有哪些分析流程可用", "List available analysis workflows"),
	analysis_assess_readiness: tool("analysis", "分析前检查", "Pre-analysis check"),
	analysis_prepare_evidence: tool("analysis", "整理依据清单", "Prepare the evidence list"),
	compute_route: tool("compute", "选择在哪台主机上算", "Choose which host computes"),
	ssh: tool("compute", "登录远程主机", "Log in to a remote host"),
	ssh_hosts: tool("compute", "列出远程主机", "List remote hosts"),
	bio_environment: tool("bio", "准备软件环境", "Prepare software environments"),
	bio_env_registry: tool("bio", "查看已登记的软件环境", "See registered software environments"),
	bio_db: tool("bio", "查参考数据库", "Look up reference databases"),
	show_image: tool("delivery", "在对话里展示图", "Show figures in the conversation"),
	deliver_files: tool("delivery", "把文件交付给你", "Deliver files to you"),
	research_search_sources: tool("literature", "检索文献", "Search the literature"),
	research_read_source: tool("literature", "读原文", "Read the original paper"),
	research_answer_sources: tool("literature", "按原文回答", "Answer from the papers"),
	research_deposit_research_note: tool("literature", "存研究笔记", "Save a research note"),
	research_loop: tool("literature", "多轮检索", "Multi-round search"),
	research_status: tool("literature", "查看检索进度", "Check search progress"),
	connector_list: tool("literature", "列出数据源", "List data sources"),
	connector_get: tool("literature", "读取数据源", "Read a data source"),
	research_zotero_save: tool("literature", "存入 Zotero", "Save to Zotero"),
	research_zotero_status: tool("literature", "查看 Zotero 状态", "Check Zotero"),
	research_zotero_update: tool("literature", "更新 Zotero 条目", "Update Zotero items"),
	webfetch: tool("literature", "读取网页", "Read a web page"),
	knowledge_read: tool("knowledge", "读知识库条目", "Read knowledge-base entries"),
	knowledge_search: tool("knowledge", "搜索知识库", "Search the knowledge base"),
	knowledge_status: tool("knowledge", "查看知识库状态", "Check the knowledge base"),
	knowledge_submit: tool("knowledge", "提交到知识库", "Submit to the knowledge base"),
	research_prepare_knowledge: tool("knowledge", "准备入库材料", "Prepare material for the knowledge base"),
	research_search_knowledge: tool("knowledge", "在知识库里检索", "Search inside the knowledge base"),
	research_read_knowledge: tool("knowledge", "读知识库原文", "Read knowledge-base sources"),
	research_maintain_knowledge: tool("knowledge", "整理知识库", "Tidy the knowledge base"),
	research_propose_wiki_update: tool("knowledge", "提出综述条目修改", "Propose a review-entry change"),
	research_wiki_review_status: tool("knowledge", "查看条目审阅状态", "Check entry review status"),
	research_check_answer: tool("knowledge", "核对回答", "Check an answer"),
	research_restore_evidence: tool("knowledge", "找回依据", "Recover evidence"),
	research_delegate_knowledge: tool("knowledge", "交给知识库工序", "Hand over to a knowledge-base step"),
	evidence_validate_manifest: tool("review", "核对依据清单", "Check the evidence list"),
	evidence_validate_capsule: tool("review", "核对依据包", "Check the evidence package"),
	evidence_validate_analysis_plan: tool("review", "核对分析方案", "Check the analysis plan"),
	evidence_verify_replay: tool("review", "重做一遍核对", "Re-run to verify"),
	memory_save: tool("project", "记一条要点", "Keep a note"),
	task_status: tool("project", "查看任务进度", "Check task progress"),
	task_plan: tool("project", "拟定任务计划", "Plan a task"),
	task_wait: tool("project", "等任务完成", "Wait for a task"),
	task_reconcile: tool("project", "核对任务状态", "Reconcile task status"),
	task_evidence_restore: tool("project", "找回任务依据", "Recover task evidence"),
	workbench_plan: tool("project", "拟定课题计划", "Plan the project"),
	workbench_status: tool("project", "查看课题状态", "Check project status"),
	workbench_todo: tool("project", "课题待办", "Project to-dos"),
	workbench_memory_save: tool("project", "记入课题要点", "Keep a project note"),
	inquiry_read: tool("project", "读问询记录", "Read inquiry records"),
	inquiry_write: tool("project", "写问询记录", "Write inquiry records"),
	todo: tool("project", "待办清单", "To-do list"),
	read: tool("basic", "读文件", "Read files"),
	grep: tool("basic", "在文件里搜索", "Search inside files"),
	find: tool("basic", "按名字找文件", "Find files by name"),
	ls: tool("basic", "列出文件夹内容", "List a folder"),
	write: tool("basic", "写文件", "Write files"),
	edit: tool("basic", "改文件", "Edit files"),
	bash: tool("basic", "在终端里执行命令", "Run terminal commands"),
	set_status: tool("basic", "报告进度", "Report progress"),
	contact_supervisor: tool("basic", "向主 bot 请示", "Ask the main bot"),
	ask_user: tool("basic", "向你提问", "Ask you a question"),
};

export interface BotToolOption {
	name: string;
	group: BotToolGroup;
	/** 显示给用户的名字；表外工具为 null（界面用「不在 Drone 自带清单里的方法」）。 */
	label: string | null;
}

/** 表单里可勾选的全部方法：宿主表 + 这个 bot 已经列了但表里没有的（归未分组）。 */
export function botToolOptions(current: readonly string[], language: Language): BotToolOption[] {
	const known = Object.entries(HOST_TOOLS).map(([name, entry]) => ({
		name,
		group: entry.group as BotToolGroup,
		label: entry.label[language],
	}));
	const extra = current
		.filter((name) => !hostTool(name))
		.map((name) => ({ name, group: "other" as const, label: null }));
	return [...known, ...extra];
}

/** 表里的条目（只认自有属性，`constructor` 之类的名字不会误中）。 */
export function hostTool(name: string) {
	return Object.hasOwn(HOST_TOOLS, name) ? HOST_TOOLS[name] : undefined;
}
