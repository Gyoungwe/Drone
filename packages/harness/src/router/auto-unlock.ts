import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	DOMAIN_IDS,
	DOMAINS,
	isToolAllowedByPolicy,
	stripNegatedClauses,
	type TurnGatePolicy,
} from "@gyoungwe/drone-contracts";
import { SLIDES_TOOLS } from "../slides/params.ts";
import type { IndexedEntry } from "./classify.ts";
import { expandDomains, expandedDomains, rankSkills, unlockedSkills } from "./expand.ts";
import {
	DEFAULT_PREFILTER_THRESHOLD,
	DEFAULT_PREFILTER_TOP_K,
	MAX_TURN_DISCLOSED_SKILLS,
	prefilterSkills,
	prefilterSkillsSync,
	resolveSkillVectorScorer,
	type SkillEmbeddingCache,
} from "./skill-prefilter.ts";
import { gateSearchableCatalog } from "./turn-gate.ts";

const RESEARCH_LEDGER_AUTO_TOOLS = ["research_ledger"] as const;

/** Deferred domain tools automatically unlocked when a turn routes into the matching domain. */
export const DOMAIN_AUTO_UNLOCK_TOOLS: Readonly<Record<string, readonly string[]>> = {
	"figures-presentation": SLIDES_TOOLS,
	"single-cell-omics": RESEARCH_LEDGER_AUTO_TOOLS,
	genomics: RESEARCH_LEDGER_AUTO_TOOLS,
	"stats-ml": RESEARCH_LEDGER_AUTO_TOOLS,
	"data-compute": ["bio_environment", "ssh_hosts", ...RESEARCH_LEDGER_AUTO_TOOLS],
	"research-planning": RESEARCH_LEDGER_AUTO_TOOLS,
	"literature-web": ["literature_search", "citation_verify", ...RESEARCH_LEDGER_AUTO_TOOLS],
	"knowledge-base": ["knowledge_search", "knowledge_status"],
	"writing-review": ["evidence_validate_manifest"],
};

/** Detect whether `cwd` itself is a Slide Studio deck directory (`.drone-history/manifest.json` or `svg_output/*.svg`). */
export function isSlideDeckWorkspace(cwd: string | undefined): boolean {
	if (!cwd?.trim()) return false;
	try {
		const hist = lstatSync(join(cwd, ".drone-history", "manifest.json"), { throwIfNoEntry: false });
		if (hist?.isFile() && !hist.isSymbolicLink()) return true;
		const svgDir = join(cwd, "svg_output");
		const dirStat = lstatSync(svgDir, { throwIfNoEntry: false });
		if (dirStat?.isDirectory() && !dirStat.isSymbolicLink()) {
			return readdirSync(svgDir).some((name) => name.endsWith(".svg"));
		}
	} catch {
		return false;
	}
	return false;
}

/** Unlock deferred tools belonging to matched domains (or Slide Studio workspace) while honoring turn policy. */
export function unlockDeferredDomainTools(
	pi: ExtensionAPI,
	domains: readonly string[],
	cwd: string | undefined,
	policy?: TurnGatePolicy,
): string[] {
	const candidateDomains = new Set(domains);
	if (isSlideDeckWorkspace(cwd)) candidateDomains.add("figures-presentation");
	const wanted: string[] = [];
	for (const domain of candidateDomains) {
		const mapped = DOMAIN_AUTO_UNLOCK_TOOLS[domain];
		if (mapped) wanted.push(...mapped);
	}
	if (wanted.length === 0) return [];
	if (
		typeof pi.getAllTools !== "function" ||
		typeof pi.getActiveTools !== "function" ||
		typeof pi.setActiveTools !== "function"
	) {
		return [];
	}
	const registered = new Set(pi.getAllTools().map((t) => t.name));
	const active = pi.getActiveTools();
	const activeSet = new Set(active);
	const toUnlock = [...new Set(wanted)].filter(
		(name) => registered.has(name) && !activeSet.has(name) && isToolAllowedByPolicy(name, policy),
	);
	if (toUnlock.length === 0) return [];
	pi.setActiveTools([...active, ...toUnlock]);
	return toUnlock;
}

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
	const confidentMatchedDomains =
		domains.length >= 1 && domains.length <= 2 && typeof confidence === "number" && confidence >= 0.8;
	return domains.length > 0 && (explicit || confidentMatchedDomains || readExplicitSkills(hint).length > 0);
}

function reportLoadedCapabilities(
	ctx: ExtensionContext,
	domains: readonly string[],
	skills: readonly string[],
): void {
	const names = skills.length ? `（${skills.join("、")}）` : "";
	ctx.ui?.setStatus?.("drone-capability", `已加载能力：${domains.join("、")}${names}`);
}

function pickSyncSkills(
	entries: readonly IndexedEntry[],
	domains: readonly string[],
	query: string,
	explicitSkills: readonly string[],
	policy?: TurnGatePolicy,
): { skills: string[]; prefiltered: boolean } {
	const domainSet = new Set(domains);
	const domainSkillCount = entries.filter((e) => e.kind === "skill" && domainSet.has(e.domain)).length;
	if (domainSkillCount > DEFAULT_PREFILTER_THRESHOLD) {
		const res = prefilterSkillsSync(entries, {
			domains,
			query,
			explicitSkills,
			policy,
			threshold: DEFAULT_PREFILTER_THRESHOLD,
			topK: DEFAULT_PREFILTER_TOP_K,
			maxDisclosed: MAX_TURN_DISCLOSED_SKILLS,
		});
		return { skills: res.skills.map((entry) => entry.name), prefiltered: true };
	}
	const allowedExplicit = explicitSkills.filter((name) =>
		entries.some((e) => e.kind === "skill" && e.name === name),
	);
	const ranked = rankSkills(entries, { domains, query, maxSkills: 2 }).map((entry) => entry.name);
	return {
		skills: [...new Set([...allowedExplicit, ...ranked])].slice(0, MAX_TURN_DISCLOSED_SKILLS),
		prefiltered: false,
	};
}

function toolUnlockDomains(hint: RoutedHint | undefined, query: string): string[] {
	if (!hint || hint.details.source === "meta") return [];
	const sanitized = stripNegatedClauses(query);
	const strong = sanitized ? DOMAINS.filter((d) => d.strong.test(sanitized)).map((d) => d.id) : [];
	return validDomains([...hint.domains, ...strong]);
}

interface ReadyRouteUnlock {
	prep: NonNullable<ReturnType<typeof prepareAutoUnlock>>;
	hint: RoutedHint;
	gatedEntries: readonly IndexedEntry[];
	allowedExplicit: string[];
}

function applyUnlockSelection(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	ready: ReadyRouteUnlock,
	query: string,
	selected: { skills: string[]; prefiltered: boolean },
	policy?: TurnGatePolicy,
): void {
	const { prep, hint, gatedEntries: entries, allowedExplicit: explicitSkills } = ready;
	const { domains, currentBranch, newDomains } = prep;
	const unlockedTools = unlockDeferredDomainTools(pi, toolUnlockDomains(hint, query), ctx.cwd, policy);
	const existingSkills = unlockedSkills(currentBranch, entries);
	const missingExplicit = explicitSkills.filter(
		(name) => !existingSkills.has(name) && entries.some((e) => e.kind === "skill" && e.name === name),
	);
	const useSelected = selected.prefiltered || explicitSkills.length > 0;
	const record =
		newDomains.length || missingExplicit.length
			? expandDomains(pi, entries, newDomains.length ? newDomains : domains, "auto", {
					query,
					maxSkills: useSelected ? Math.max(1, selected.skills.length) : 2,
					...(useSelected && selected.skills.length ? { explicitSkills: selected.skills } : {}),
				})
			: undefined;
	const skills = [
		...new Set([...selected.skills.filter((name) => existingSkills.has(name)), ...(record?.skills ?? [])]),
	];
	const created = record !== undefined;
	const explicit = hint.details.explicitCapabilityRequest === true;
	if (created) {
		hint.expanded = true;
		hint.newlyUnlockedDomains = record.domains;
		hint.newlyUnlockedSkills = record.skills ?? [];
		hint.details = {
			...hint.details,
			autoUnlockedSkills: record.skills ?? [],
			...(unlockedTools.length ? { autoUnlockedTools: unlockedTools } : {}),
		};
	} else {
		hint.alreadyExpanded = true;
		hint.expanded = explicit;
		hint.details = {
			...hint.details,
			autoUnlockedSkills: skills,
			...(unlockedTools.length ? { autoUnlockedTools: unlockedTools } : {}),
		};
	}
	if (created || explicit) reportLoadedCapabilities(ctx, domains, skills);
}

function prepareAutoUnlock(
	branch: readonly unknown[],
	hint: RoutedHint | undefined,
):
	| { domains: string[]; currentBranch: BranchEntry[]; newDomains: string[]; explicitSkills: string[] }
	| undefined {
	if (!hint || hint.details.source === "meta") return undefined;
	const domains = validDomains(hint.domains);
	if (domains.length === 0) return undefined;
	const currentBranch = branchEntries(branch);
	const existingDomains = expandedDomains(currentBranch);
	const newDomains = domains.filter((domain) => !existingDomains.has(domain));
	if (!shouldUnlock(hint, domains)) {
		const seen = new Set([...existingDomains, ...previouslyHintedDomains(currentBranch)]);
		const unseen = domains.filter((domain) => !seen.has(domain));
		if (unseen.length === 0) [hint.alreadyExpanded, hint.newlyUnlockedDomains] = [true, []];
		else if (unseen.length < domains.length) hint.newlyUnlockedDomains = unseen;
		return undefined;
	}
	return { domains, currentBranch, newDomains, explicitSkills: readExplicitSkills(hint) };
}

function prepareRouteUnlock(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	entries: readonly IndexedEntry[],
	branch: readonly unknown[],
	hint: RoutedHint | undefined,
	query: string,
	policy?: TurnGatePolicy,
) {
	if (policy?.skillsEnabled === false) {
		unlockDeferredDomainTools(pi, toolUnlockDomains(hint, query), ctx.cwd, policy);
		return undefined;
	}
	const prep = prepareAutoUnlock(branch, hint);
	if (!prep || !hint) {
		const unlocked = unlockDeferredDomainTools(pi, toolUnlockDomains(hint, query), ctx.cwd, policy);
		if (hint && unlocked.length) hint.details = { ...hint.details, autoUnlockedTools: unlocked };
		return undefined;
	}
	const gatedEntries = policy ? gateSearchableCatalog(entries, policy) : entries;
	const allowedExplicit = prep.explicitSkills.filter((n) =>
		gatedEntries.some((e) => e.kind === "skill" && e.name === n),
	);
	return { prep, hint, gatedEntries, allowedExplicit };
}

/** Auto-unlock relevant skills after routing (sync path using BM25 / L2 sync prefilter). */
export function autoUnlockRoute(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	entries: readonly IndexedEntry[],
	branch: readonly unknown[],
	hint: RoutedHint | undefined,
	query: string,
	options?: { readonly policy?: TurnGatePolicy },
): void {
	const r = prepareRouteUnlock(pi, ctx, entries, branch, hint, query, options?.policy);
	if (!r) return;
	const selected = pickSyncSkills(r.gatedEntries, r.prep.domains, query, r.allowedExplicit, options?.policy);
	applyUnlockSelection(pi, ctx, r, query, selected, options?.policy);
}

/** Async auto-unlock enabling L2 384-dim hybrid vector prefiltering when >15 skills sit in the unlocked domain. */
export async function autoUnlockRouteAsync(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	entries: readonly IndexedEntry[],
	branch: readonly unknown[],
	hint: RoutedHint | undefined,
	query: string,
	options?: { readonly policy?: TurnGatePolicy; readonly embeddingCache?: SkillEmbeddingCache },
): Promise<void> {
	const r = prepareRouteUnlock(pi, ctx, entries, branch, hint, query, options?.policy);
	if (!r) return;
	const domainSet = new Set(r.prep.domains);
	const domainSkillCount = r.gatedEntries.filter((e) => e.kind === "skill" && domainSet.has(e.domain)).length;
	const selected =
		domainSkillCount > DEFAULT_PREFILTER_THRESHOLD
			? {
					skills: (
						await prefilterSkills(r.gatedEntries, {
							domains: r.prep.domains,
							query,
							explicitSkills: r.allowedExplicit,
							policy: options?.policy,
							threshold: DEFAULT_PREFILTER_THRESHOLD,
							topK: DEFAULT_PREFILTER_TOP_K,
							maxDisclosed: MAX_TURN_DISCLOSED_SKILLS,
							scorer: resolveSkillVectorScorer(pi),
							cache: options?.embeddingCache,
						})
					).skills.map((e) => e.name),
					prefiltered: true,
				}
			: pickSyncSkills(r.gatedEntries, r.prep.domains, query, r.allowedExplicit, options?.policy);
	applyUnlockSelection(pi, ctx, r, query, selected, options?.policy);
}
