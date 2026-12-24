import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DOMAIN_IDS } from "@gyoungwe/drone-contracts";
import type { IndexedEntry } from "./classify.ts";
import { expandDomains, expandedDomains, rankSkills, unlockedSkills } from "./expand.ts";

interface RoutedHint {
	domains: string[];
	expanded: boolean;
	alreadyExpanded?: boolean;
	newlyUnlockedDomains?: string[];
	newlyUnlockedSkills?: string[];
	details: Record<string, unknown>;
}

interface BranchEntry {
	type: string;
	customType?: string;
	data?: unknown;
	details?: unknown;
}

function previouslyHintedDomains(branch: readonly BranchEntry[]): Set<string> {
	const hinted = new Set<string>();
	for (const entry of branch) {
		if (entry.customType !== "drone-route-hint") continue;
		const rec = (entry.details ?? entry.data) as { domains?: unknown } | null | undefined;
		if (!Array.isArray(rec?.domains)) continue;
		for (const domain of rec.domains)
			if (typeof domain === "string" && DOMAIN_IDS.has(domain)) hinted.add(domain);
	}
	return hinted;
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

function readExplicitSkills(hint: RoutedHint): string[] {
	const raw = hint.details.explicitSkills;
	return Array.isArray(raw) ? raw.filter((s): s is string => typeof s === "string" && s.length > 0) : [];
}

function shouldUnlock(hint: RoutedHint, domains: readonly string[]): boolean {
	const explicit = hint.details.explicitCapabilityRequest === true;
	const confidence = hint.details.confidence;
	const confidentSingleDomain = domains.length === 1 && typeof confidence === "number" && confidence >= 0.8;
	return domains.length > 0 && (explicit || confidentSingleDomain || readExplicitSkills(hint).length > 0);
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
	if (!hint || hint.details.source === "meta") return;
	const domains = validDomains(hint.domains);
	if (domains.length === 0) return;
	const currentBranch = branchEntries(branch);
	const existingDomains = expandedDomains(currentBranch);
	const newDomains = domains.filter((domain) => !existingDomains.has(domain));
	if (!shouldUnlock(hint, domains)) {
		const seen = new Set([...existingDomains, ...previouslyHintedDomains(currentBranch)]);
		const unseen = domains.filter((domain) => !seen.has(domain));
		if (unseen.length === 0) [hint.alreadyExpanded, hint.newlyUnlockedDomains] = [true, []];
		else if (unseen.length < domains.length) hint.newlyUnlockedDomains = unseen;
		return;
	}

	const explicitSkills = readExplicitSkills(hint);
	const existingSkills = unlockedSkills(currentBranch, entries);
	const missingExplicit = explicitSkills.filter(
		(name) => !existingSkills.has(name) && entries.some((e) => e.kind === "skill" && e.name === name),
	);
	const candidates = [
		...new Set([
			...explicitSkills.filter((name) => entries.some((e) => e.kind === "skill" && e.name === name)),
			...rankSkills(entries, { domains, query, maxSkills: 2 }).map((entry) => entry.name),
		]),
	];
	const record =
		newDomains.length || missingExplicit.length
			? expandDomains(pi, entries, newDomains.length ? newDomains : domains, "auto", {
					query,
					maxSkills: 2,
					...(explicitSkills.length ? { explicitSkills } : {}),
				})
			: undefined;
	const skills = [
		...new Set([...candidates.filter((name) => existingSkills.has(name)), ...(record?.skills ?? [])]),
	];
	const created = record !== undefined;
	const explicit = hint.details.explicitCapabilityRequest === true;
	if (created) {
		hint.expanded = true;
		hint.newlyUnlockedDomains = record.domains;
		hint.newlyUnlockedSkills = record.skills ?? [];
		hint.details = { ...hint.details, autoUnlockedSkills: record.skills ?? [] };
	} else {
		hint.alreadyExpanded = true;
		hint.expanded = explicit;
		hint.details = { ...hint.details, autoUnlockedSkills: skills };
	}
	if (created || explicit) reportLoadedCapabilities(ctx, domains, skills);
}
