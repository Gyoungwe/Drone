export const DISPATCH_SUGGESTION_TYPE = "drone-dispatch-suggestion" as const;

export interface BotDispatchRoute {
	readonly botId: string;
	readonly playbook: string;
}

/** Maps routed capability domain IDs to specialist bot playbooks (suggestion only; never auto-dispatches). */
export const DOMAIN_TO_BOT_ROUTE: Readonly<Record<string, BotDispatchRoute>> = {
	"literature-web": { botId: "literature", playbook: "literature-quick-check" },
	"knowledge-base": { botId: "knowledge", playbook: "knowledge-search-check" },
	genomics: { botId: "analysis", playbook: "differential-expression" },
	"writing-review": { botId: "review", playbook: "result-review" },
};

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
