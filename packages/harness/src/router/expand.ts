import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { IndexedEntry } from "./classify.ts";
import { DOMAIN_IDS } from "./domains.ts";

/** Custom entry recording expanded domains on the session branch (`pi.appendEntry`, never in context). */
export const EXPANDED_ENTRY = "drone-capability-expanded";

export interface ExpandedRecord {
	v: 1;
	domains: string[];
	via: "capability_load" | "named";
	activated: string[];
}

interface BranchEntry {
	type: string;
	customType?: string;
	data?: unknown;
}

function isExpandedRecord(value: unknown): value is ExpandedRecord {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return record.v === 1 && Array.isArray(record.domains);
}

/** Domains expanded on this branch: rebuilt from the branch each time, so `/tree` and forks stay correct. */
export function expandedDomains(branch: readonly BranchEntry[]): Set<string> {
	const domains = new Set<string>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== EXPANDED_ENTRY || !isExpandedRecord(entry.data))
			continue;
		for (const id of entry.data.domains) if (typeof id === "string") domains.add(id);
	}
	return domains;
}

export function assertDomainIds(ids: readonly string[]): void {
	const unknown = ids.filter((id) => !DOMAIN_IDS.has(id));
	if (unknown.length)
		throw new Error(
			`Unknown capability domain(s): ${unknown.join(", ")}. Known: ${[...DOMAIN_IDS].join(", ")}`,
		);
}

/**
 * Activates the domains' tools (deferred or inactive ones become declared) and records the expansion.
 * Permission checks stay in `tool_call`; activation only makes a tool visible.
 */
export function expandDomains(
	pi: ExtensionAPI,
	entries: readonly IndexedEntry[],
	domains: readonly string[],
	via: ExpandedRecord["via"],
): ExpandedRecord {
	const wanted = new Set(domains);
	const active = pi.getActiveTools();
	const tools = entries
		.filter((entry) => wanted.has(entry.domain) && entry.kind !== "skill")
		.flatMap((entry) => entry.tools);
	const known = new Set(
		pi
			.getAllTools()
			.filter((tool) => tool.exposure !== "hidden")
			.map((tool) => tool.name),
	);
	const activated = [...new Set(tools)].filter((name) => known.has(name) && !active.includes(name));
	if (activated.length) pi.setActiveTools([...active, ...activated]);
	const record: ExpandedRecord = { v: 1, domains: [...wanted], via, activated };
	pi.appendEntry(EXPANDED_ENTRY, record);
	return record;
}
