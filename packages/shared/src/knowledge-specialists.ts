/** Built-in capability profiles. Project/user files may not override these identities. */
export const PROTECTED_KNOWLEDGE_AGENTS = [
	{
		role: "navigator",
		name: "knowledge-navigator",
		label: "知识导航员",
		description: "按导航检索共享知识与当前项目，只返回少量相关来源。",
		permissions: ["knowledge_read", "knowledge_search", "knowledge_submit"],
		maxTurns: 6,
		maxTokens: 1800,
	},
	{
		role: "evidence",
		name: "knowledge-evidence-curator",
		label: "证据整理员",
		description: "核对指定来源的适用范围、冲突与缺口，不自动认证结论。",
		permissions: ["knowledge_read", "knowledge_submit"],
		maxTurns: 4,
		maxTokens: 2400,
	},
	{
		role: "wiki",
		name: "knowledge-wiki-editor",
		label: "Wiki 修订员",
		description: "根据已读证据生成待审核修订正文，无正式 Wiki 写入与批准权限。",
		permissions: ["knowledge_read", "knowledge_submit"],
		maxTurns: 3,
		maxTokens: 6500,
	},
	{
		role: "explainer",
		name: "knowledge-explainer",
		label: "Show Me 讲解员",
		description: "按实际 Show Me skill 生成独立讲解产物，由宿主保存；不执行软件或测试。",
		permissions: ["knowledge_read", "knowledge_submit"],
		maxTurns: 3,
		maxTokens: 12000,
	},
] as const;
