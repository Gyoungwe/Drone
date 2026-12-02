export interface BotConnectorSpec {
	id: "zotero" | "searchSources" | "institutional" | "webdav";
	tools: readonly string[];
	writeCapable?: boolean;
	/** WebDAV follows Knowledge Base permissions until backend adds dedicated bot connector allowlist. */
	followsKnowledge?: boolean;
}

export const BOT_CONNECTOR_SPECS: readonly BotConnectorSpec[] = [
	{
		id: "zotero",
		tools: ["research_zotero_status", "research_zotero_save", "research_zotero_update"],
		writeCapable: true,
	},
	{
		id: "searchSources",
		tools: ["connector_list", "connector_get", "research_search_sources"],
	},
	{
		id: "institutional",
		tools: ["research_read_source", "webfetch"],
	},
	{
		id: "webdav",
		tools: ["knowledge_read", "knowledge_search", "knowledge_submit"],
		followsKnowledge: true,
	},
];
