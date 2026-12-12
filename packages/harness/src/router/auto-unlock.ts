import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DOMAIN_IDS } from "@gyoungwe/drone-contracts";
import type { IndexedEntry } from "./classify.ts";
import { expandDomains, expandedDomains, rankSkills, unlockedSkills } from "./expand.ts";

interface RoutedHint {
	domains: string[];
	expanded: boolean;
	details: Record<string, unknown>;
}

interface BranchEntry {
	type: string;
	customType?: string;
	data?: unknown;
}

function validDomains(domains: readonly string[]): string[] {
	return [...new Set(domains.filter((domain) => DOMAIN_IDS.has(domain)))];
}

function isBranchEntry(value: unknown): value is BranchEntry {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const entry = value as Record<string, unknown>;
	return (
		typeof entry.type === "string" && (entry.customType === undefined || typeof entry.customType === "string")
	);
}

function branchEntries(branch: readonly unknown[]): BranchEntry[] {
	return branch.filter(isBranchEntry);
}

function shouldUnlock(hint: RoutedHint, domains: readonly string[]): boolean {
	const explicit = hint.details.explicitCapabilityRequest === true;
	const confidence = hint.details.confidence;
	const confidentSingleDomain = domains.length === 1 && typeof confidence === "number" && confidence >= 0.8;
	return domains.length > 0 && (explicit || confidentSingleDomain);
}

function reportLoadedCapabilities(
	ctx: ExtensionContext,
	domains: readonly string[],
	skills: readonly string[],
): void {
	const names = skills.length ? `（${skills.join("、")}）` : "";
	ctx.ui?.setStatus?.("drone-capability", `已加载能力：${domains.join("、")}${names}`);
}

/** Auto-unlock relevant skills after routing; branch records make repeated routes idempotent. */
export function autoUnlockRoute(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	entries: readonly IndexedEntry[],
	branch: readonly unknown[],
	hint: RoutedHint | undefined,
	query: string,
): void {
	if (!hint) return;
	const domains = validDomains(hint.domains);
	if (!shouldUnlock(hint, domains)) return;

	const candidates = rankSkills(entries, { domains, query, maxSkills: 2 }).map((entry) => entry.name);
	const currentBranch = branchEntries(branch);
	const existingDomains = expandedDomains(currentBranch);
	const newDomains = domains.filter((domain) => !existingDomains.has(domain));
	const record = newDomains.length
		? expandDomains(pi, entries, newDomains, "auto", { query, maxSkills: 2 })
		: undefined;
	const existingSkills = unlockedSkills(currentBranch, entries);
	const skills = [
		...new Set([...candidates.filter((name) => existingSkills.has(name)), ...(record?.skills ?? [])]),
	];
	const created = record !== undefined;
	if (created || newDomains.length === 0) {
		hint.expanded = true;
		hint.details = { ...hint.details, autoUnlockedSkills: record?.skills ?? skills };
	}
	if (created || hint.details.explicitCapabilityRequest === true)
		reportLoadedCapabilities(ctx, domains, skills);
}
