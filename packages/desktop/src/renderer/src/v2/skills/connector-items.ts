import { BOT_CONNECTOR_SPECS, type BotConnectorSpec } from "../../components/bots/BotConnectorPicker";
import type { useT } from "../../i18n";
import type { CapItem, CapSources, ConfigTarget } from "./capability-items";

type T = ReturnType<typeof useT>;

const CONNECTOR_CONFIG: Partial<Record<BotConnectorSpec["id"], ConfigTarget>> = {
	zotero: "zotero",
	institutional: "institutional",
	webdav: "knowledge",
};

export function connectorItems(src: CapSources, t: T): CapItem[] {
	const kb = src.knowledgeVault;
	const kbBound = Boolean(kb?.enabled && kb.vault);
	return BOT_CONNECTOR_SPECS.map((spec) => {
		const isKb = spec.id === "webdav";
		const warn =
			spec.id === "zotero" && src.zotero && !src.zotero.localApiReachable
				? ("skillsConnections.v2.zoteroOffline" as const)
				: spec.id === "institutional" && src.institutional && !src.institutional.config.configured
					? ("skillsConnections.v2.needsSetup" as const)
					: isKb && kb && !kbBound
						? ("skillsConnections.v2.needsSetup" as const)
						: undefined;
		const baseDesc = `${t(`bots.connectors.${spec.id}Hint`)} · ${t(`bots.connectors.${spec.id}Scope`)}`;
		return {
			id: `connector:${spec.id}`,
			category: "connector" as const,
			name: t(`bots.connectors.${spec.id}`),
			type: t("skillsConnections.v2.type.connector"),
			description: isKb && kbBound && kb?.vault ? `${kb.vault} · ${baseDesc}` : baseDesc,
			assign: spec.followsKnowledge ? null : { kind: "tools" as const, tools: spec.tools },
			...(spec.followsKnowledge ? { noStrip: "webdav" as const } : {}),
			warn,
			address: isKb && kbBound && kb?.vault ? kb.vault : spec.tools.join(" · "),
			scopeLabel: t("skillsConnections.v2.preview.scopeBuiltin"),
			config: CONNECTOR_CONFIG[spec.id],
		};
	});
}
