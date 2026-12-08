interface BotDispatchRoute {
	readonly botId: string;
	readonly playbook: string;
}

/** Maps routed capability domain IDs to specialist bot playbooks (suggestion only; never auto-dispatches). */
const DOMAIN_TO_BOT_ROUTE: Readonly<Record<string, BotDispatchRoute>> = {
	"literature-web": { botId: "literature", playbook: "literature-quick-check" },
	"knowledge-base": { botId: "knowledge", playbook: "knowledge-search-check" },
	"single-cell-omics": { botId: "analysis", playbook: "differential-expression" },
	genomics: { botId: "analysis", playbook: "evidence-flywheel" },
	"writing-review": { botId: "review", playbook: "result-review" },
};

export const AVAILABLE_BOT_ROUTES = [
	...new Set(Object.values(DOMAIN_TO_BOT_ROUTE).map((r) => `${r.botId}/${r.playbook}`)),
].join(", ");

/** Maps routed capability domain IDs to a canonical `botId/playbook` route string, or `"none"`. */
export function domainToBotRoute(domains: readonly string[]): string {
	for (const domain of domains) {
		const route = DOMAIN_TO_BOT_ROUTE[domain];
		if (route) return `${route.botId}/${route.playbook}`;
	}
	return "none";
}

/** Returns a short advisory suggestion when routed domains match a specialist bot playbook. */
export function botDispatchSuggestion(domains: readonly string[], confidence?: number): string | undefined {
	for (const domain of domains) {
		const route = DOMAIN_TO_BOT_ROUTE[domain];
		if (!route) continue;
		const conf = typeof confidence === "number" ? ` (confidence ${confidence.toFixed(2)})` : "";
		return `Routing suggestion: consider delegating to the ${route.botId} bot with playbook ${route.playbook}${conf}. This is only a suggestion and nothing has been dispatched; decide yourself, and if you delegate, follow the main-delegate playbook.`;
	}
	return undefined;
}
