import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type RouterOptions, residentSkillNames, resolveRouterConfig } from "./config.ts";
import { domainById } from "./domains.ts";
import { assertDomainIds, expandDomains, expandedDomains } from "./expand.ts";
import { namedSkills, ruleHint, splitPrompt } from "./hint.ts";
import { hintText, renderDomain } from "./render.ts";
import {
	createRouterState,
	formatChange,
	LOAD_TOOL,
	type RouterState,
	refreshIndex,
	requireConfig,
	visibleSkills,
} from "./router.ts";
import { directorySkillFile } from "./store.ts";
import { startPolling, watchedPaths } from "./watch.ts";

export const HINT_MESSAGE = "drone-route-hint";
/** E1: rule hints at or above this confidence are injected; below it T768d asks the classifier. */
export const HINT_THRESHOLD = 0.6;

function domainsOf(ids: Iterable<string>) {
	return [...ids].flatMap((id) => {
		const domain = domainById(id);
		return domain ? [domain] : [];
	});
}

interface TurnRoute {
	namedNames: Set<string>;
	hint?: { domains: string[]; expanded: boolean; details: Record<string, unknown> };
}

/** D4 rule hint and D7 named-skill expansion for one user turn. */
function routeTurn(pi: ExtensionAPI, state: RouterState, prompt: string, expanded: Set<string>): TurnRoute {
	const named = namedSkills(prompt, state.entries);
	const namedNames = new Set(named.map((entry) => entry.name));
	if (named.length) {
		const domains = [...new Set(named.map((entry) => entry.domain))];
		const fresh = domains.filter((id) => !expanded.has(id));
		if (fresh.length) expandDomains(pi, state.entries, fresh, "named");
		for (const id of fresh) expanded.add(id);
		const details = { v: 1, domains, source: "named", confidence: 1, named: [...namedNames] };
		return { namedNames, hint: { domains, expanded: true, details } };
	}
	const hint = ruleHint(splitPrompt(prompt).text);
	if (!hint || hint.confidence < HINT_THRESHOLD) return { namedNames };
	const details = { v: 1, domains: hint.domains, source: "rule", confidence: hint.confidence, named: [] };
	return { namedNames, hint: { domains: hint.domains, expanded: false, details } };
}

async function beforeAgentStart(
	pi: ExtensionAPI,
	state: RouterState,
	event: BeforeAgentStartEvent,
	ctx: ExtensionContext,
): Promise<BeforeAgentStartEventResult | undefined> {
	const options = event.systemPromptOptions;
	const loaded = options.skills ?? [];
	await refreshIndex(pi, state, loaded);
	const expanded = expandedDomains(ctx.sessionManager.getBranch());
	const turn: TurnRoute =
		event.messageType === "user" ? routeTurn(pi, state, event.prompt, expanded) : { namedNames: new Set() };
	options.skills = visibleSkills(loaded, state, {
		resident: residentSkillNames(loaded.map((skill) => skill.name)),
		domains: expanded,
		named: turn.namedNames,
	});
	if (!turn.hint) return undefined;
	const content = hintText(domainsOf(turn.hint.domains), turn.hint.expanded);
	return { message: { customType: HINT_MESSAGE, content, display: false, details: turn.hint.details } };
}

function registerLoadTool(pi: ExtensionAPI, state: RouterState): void {
	pi.registerTool({
		name: LOAD_TOOL,
		label: "Capability load",
		description:
			"Expand capability domains listed in the capability-directory skill: returns each domain's skills (exact SKILL.md paths), tools and MCP servers, and activates the domain's tools.",
		promptSnippet: "Expand a capability domain to list its skills and activate its tools",
		parameters: Type.Object({
			domains: Type.Array(Type.String(), {
				minItems: 1,
				description: "Domain ids from capability-directory",
			}),
			task: Type.Optional(Type.String({ description: "What the domain is needed for" })),
		}),
		async execute(_toolCallId, params) {
			assertDomainIds(params.domains);
			const record = expandDomains(pi, state.entries, params.domains, "capability_load");
			const text = domainsOf(record.domains)
				.map((domain) => renderDomain(domain, state.entries))
				.join("\n");
			const activated = record.activated.length ? `\nActivated tools: ${record.activated.join(", ")}` : "";
			return { content: [{ type: "text", text: `${text}${activated}` }], details: record };
		},
	});
}

/** Registers the router: index upkeep, level-0 directory, `capability_load`, hints and `/capability-reindex`. */
export function registerRouter(pi: ExtensionAPI, options: RouterOptions = {}): void {
	const state = createRouterState();
	pi.on("session_start", async (_event, ctx) => {
		state.config ??= await resolveRouterConfig(options);
		state.dirty = true;
		const config = state.config;
		state.stopPolling ??= startPolling(
			watchedPaths(config.agentDir, ctx.cwd, config.homeDir),
			config.pollIntervalMs,
			config.watcher,
			() => {
				state.dirty = true;
			},
		);
	});
	pi.on("resources_discover", async () => {
		const file = directorySkillFile(requireConfig(state).indexDir);
		return existsSync(file) ? { skillPaths: [dirname(dirname(file))] } : undefined;
	});
	pi.on("before_agent_start", (event, ctx) => beforeAgentStart(pi, state, event, ctx));
	pi.on("session_shutdown", async () => {
		state.stopPolling?.();
		state.stopPolling = undefined;
	});
	registerLoadTool(pi, state);
	pi.registerCommand("capability-reindex", {
		description: "Rebuild the capability index and report what changed",
		handler: async (_args, ctx) => {
			const change = await refreshIndex(pi, state, ctx.getSystemPromptOptions().skills ?? [], true);
			ctx.ui.notify(formatChange(change), "info");
		},
	});
}
