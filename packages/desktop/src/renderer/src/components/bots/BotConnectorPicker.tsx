import { useT } from "../../i18n";
import { Switch } from "../ui/Switch";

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

export function enabledBotConnectors(tools: readonly string[]): BotConnectorSpec["id"][] {
	const set = new Set(tools);
	return BOT_CONNECTOR_SPECS.filter((spec) => spec.tools.some((tool) => set.has(tool))).map(
		(spec) => spec.id,
	);
}

/** Bot 权限里的「可用连接器」分组（#30）：直接映射到 bot 工具白名单并标明读写/外网边界。 */
export function BotConnectorPicker({
	value,
	onChange,
	readOnly,
}: {
	value: readonly string[];
	onChange: (tools: string[]) => void;
	readOnly: boolean;
}) {
	const t = useT();
	const current = new Set(value);

	const toggleConnector = (spec: BotConnectorSpec, enable: boolean) => {
		if (spec.followsKnowledge) return;
		const next = new Set(value);
		for (const tool of spec.tools) {
			if (enable) next.add(tool);
			else next.delete(tool);
		}
		onChange([...next]);
	};

	return (
		<div data-testid="bot-connector-picker">
			<p className="mb-2 text-[11px] leading-relaxed text-ink-faint">{t("bots.connectors.hint")}</p>
			<div className="grid gap-2 sm:grid-cols-2">
				{BOT_CONNECTOR_SPECS.map((spec) => {
					const matched = spec.tools.filter((tool) => current.has(tool)).length;
					const enabled = matched > 0;
					const partial = matched > 0 && matched < spec.tools.length;
					return (
						<div
							key={spec.id}
							className={`flex items-start justify-between gap-3 rounded-xl border px-3 py-3 transition-colors ${
								enabled ? "border-border-strong bg-surface" : "border-border bg-canvas/50"
							}`}
						>
							<div className="min-w-0 flex-1">
								<div className="flex flex-wrap items-center gap-2">
									<span className="text-[12px] font-medium text-ink">{t(`bots.connectors.${spec.id}`)}</span>
									<span
										className={`rounded-full border px-2 py-0.5 text-[10px] leading-4 ${
											spec.writeCapable
												? "border-warn/40 bg-warn/10 text-warn"
												: "border-border text-ink-faint"
										}`}
									>
										{t(`bots.connectors.${spec.id}Scope`)}
									</span>
								</div>
								<p className="mt-1 text-[11px] leading-relaxed text-ink-dim">
									{t(`bots.connectors.${spec.id}Hint`)}
								</p>
							</div>
							<Switch
								checked={enabled}
								indeterminate={partial}
								disabled={readOnly || Boolean(spec.followsKnowledge)}
								aria-label={t(`bots.connectors.${spec.id}`)}
								onCheckedChange={(checked) => toggleConnector(spec, checked)}
							/>
						</div>
					);
				})}
			</div>
		</div>
	);
}
