import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { domainById } from "@gyoungwe/drone-contracts";
import { Type } from "typebox";
import {
	assertDomainIds,
	expandDomains,
	MAX_UNLOCKED_SKILLS_PER_LOAD,
	unloadCapabilities,
} from "./expand.ts";
import { renderUnlockedSelection } from "./render.ts";
import { LOAD_TOOL, type RouterState } from "./router.ts";

export function domainsOf(ids: Iterable<string>) {
	return [...ids].flatMap((id) => {
		const domain = domainById(id);
		return domain ? [domain] : [];
	});
}

interface LoadToolParams {
	action?: "load" | "unload" | "reset";
	query?: string;
	domain?: string;
	domains?: string[];
	skills?: string[];
	maxSkills?: number;
	task?: string;
}

function executeCapabilityLoad(
	pi: ExtensionAPI,
	state: RouterState,
	params: LoadToolParams,
	provider?: string,
) {
	const action = params.action ?? "load";
	const domains = [
		...new Set([...(params.domains ?? []), ...(params.domain?.trim() ? [params.domain.trim()] : [])]),
	];
	if (domains.length) assertDomainIds(domains);
	if (action === "reset") {
		const record = unloadCapabilities(pi, { action: "reset" });
		return {
			content: [{ type: "text" as const, text: "Cleared all unlocked skills from the active catalog." }],
			details: record,
		};
	}
	if (action === "unload") {
		const skills = params.skills?.filter((s) => s.trim().length > 0) ?? [];
		const record = unloadCapabilities(pi, { action: "unload", domains, skills });
		const what = skills.length
			? `skills: ${skills.join(", ")}`
			: domains.length
				? `domains: ${domains.join(", ")}`
				: "none";
		return { content: [{ type: "text" as const, text: `Unloaded ${what}.` }], details: record };
	}
	const query = (params.query ?? params.task ?? "").trim();
	if (!domains.length && !query) {
		throw new Error("capability_load requires at least one domain or a query");
	}
	const record = expandDomains(pi, state.entries, domains, "capability_load", {
		query,
		maxSkills: params.maxSkills,
	});
	const selectedSet = new Set(record.skills ?? []);
	const selectedEntries = state.entries.filter(
		(entry) => entry.kind === "skill" && selectedSet.has(entry.name),
	);
	const domainIds = new Set(record.domains);
	const domainToolNames = new Set(
		state.entries
			.filter((entry) => domainIds.has(entry.domain) && entry.kind !== "skill")
			.flatMap((entry) => entry.tools),
	);
	const deferredTools = pi
		.getAllTools()
		.filter((tool) => tool.exposure === "deferred" && domainToolNames.has(tool.name))
		.map((tool) => ({ name: tool.name, description: tool.description }));
	const text = renderUnlockedSelection(selectedEntries, domainsOf(record.domains), deferredTools, provider);
	return { content: [{ type: "text" as const, text }], details: record };
}

export function registerLoadTool(pi: ExtensionAPI, state: RouterState): void {
	pi.registerTool({
		name: LOAD_TOOL,
		label: "Capability load",
		description:
			"Unlock at most Top 2-3 matching skills (hard cap 3) by task query and/or domain from capability-directory, list deferred domain tools, or unload/reset completed-stage skills.",
		promptSnippet: "Unlock Top 2-3 skills by query/domain and list deferred tools; search tools on demand",
		parameters: Type.Object({
			action: Type.Optional(
				Type.Union([Type.Literal("load"), Type.Literal("unload"), Type.Literal("reset")], {
					description:
						"load (default), unload (deactivate skills/domains), or reset (clear all unlocked skills)",
				}),
			),
			query: Type.Optional(Type.String({ description: "Task intent keywords to rank Top 2-3 skills" })),
			domain: Type.Optional(Type.String({ description: "Single domain id from capability-directory" })),
			domains: Type.Optional(
				Type.Array(Type.String(), { description: "Domain ids from capability-directory" }),
			),
			skills: Type.Optional(
				Type.Array(Type.String(), { description: "Skill names to unload when action is 'unload'" }),
			),
			maxSkills: Type.Optional(
				Type.Integer({
					minimum: 1,
					maximum: MAX_UNLOCKED_SKILLS_PER_LOAD,
					description: "Maximum skills to unlock (default 3, hard cap 3)",
				}),
			),
			task: Type.Optional(Type.String({ description: "Alias for query: what the capability is needed for" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			return executeCapabilityLoad(pi, state, params, ctx.model?.provider);
		},
	});
}
