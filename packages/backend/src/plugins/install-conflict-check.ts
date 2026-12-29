import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DRONE_SOURCE_LOCK_FILENAME } from "../nsh-host/handlers/skills-security";
import { type ComponentOwnersTable, makeComponentKey } from "./component-owners";
import { detectPreExistingUserSkills } from "./science-fetch";

export type ConflictRecommendedAction = "keep_authoritative" | "upgrade_in_place" | "install_alongside";
export interface SkillConflictAdvisory {
	readonly existingId: string;
	readonly existingOwner: string;
	readonly canonicalSlug: string;
	readonly recommendedAction: ConflictRecommendedAction;
	readonly reason: string;
	readonly capabilityFamily?: string;
}

const FAMILIES_RAW =
	"alphagenome|alphagenome_model,alphagenome_variant_impact_score,alphagenome_atlas_website_links|alphagenome,alphagenome_single_variant_analysis;" +
	"clinvar|clinvar_database|clinvar,clinvar-lookup;dbsnp|dbsnp_database|dbsnp,dbsnp-queries;gnomad|gnomad_database|gnomad,gnomad-frequencies;" +
	"alphafold|alphafold_database_fetch_and_analyze|alphafold,alphafold-predictions;taxonomy|map_ncbi_taxonomy|taxonomy-assignment,ncbi-taxonomy;" +
	"citation|citation_checker|citation-management;literature_review|pubmed_database|literature-review,pubmed;ontology|embl_ebi_ols,map_uberon|ontology-term-resolution;" +
	"gtex|gtex_database|gtex,gtex-queries;ensembl|ensembl_database|ensembl;encode_ccres|encode_ccres_database|encode-ccres;" +
	"chembl|chembl_database|chembl;pubchem|pubchem_database|pubchem;string_ppi|string_database|string-ppi";

export const CAPABILITY_FAMILIES = FAMILIES_RAW.split(";").map((s) => {
	const [id = "", a = "", b = ""] = s.split("|");
	return { id, authoritative: a.split(","), aliases: b.split(",") };
});
export const canonicalizeSkillSlug = (raw: string) =>
	raw
		.trim()
		.toLowerCase()
		.replaceAll(/[_\-\s.]+/gu, "-")
		.replaceAll(/^-+|-+$/gu, "");
const AUTH_SET = new Set(CAPABILITY_FAMILIES.flatMap((f) => f.authoritative.map(canonicalizeSkillSlug)));
export const isAuthoritativeSkillId = (id: string) => AUTH_SET.has(canonicalizeSkillSlug(id));
export const findCapabilityFamily = (id: string) => {
	const c = canonicalizeSkillSlug(id);
	return CAPABILITY_FAMILIES.find((f) =>
		[...f.authoritative, ...f.aliases].some((x) => canonicalizeSkillSlug(x) === c),
	);
};

const stat = (p: string) => lstatSync(p, { throwIfNoEntry: false });
const ownerOf = (id: string, root: string, owners: ComponentOwnersTable) => {
	const r = Object.hasOwn(owners, `skill:${id}`) ? owners[`skill:${id}`] : undefined;
	if (r) return r.managedByDrone && r.owners.length ? r.owners.join(",") : "user";
	const st = stat(join(root, id));
	if (st?.isSymbolicLink()) return "symlink";
	return stat(join(root, id, DRONE_SOURCE_LOCK_FILENAME))?.isFile() ? "managed_skill" : "user";
};

function listExisting(root: string, owners: ComponentOwnersTable): string[] {
	const ids = new Set<string>();
	if (stat(root)?.isDirectory() && !stat(root)?.isSymbolicLink()) {
		for (const n of readdirSync(root)) {
			if (n.startsWith(".") || n === "research-packs") continue;
			const es = stat(resolve(root, n));
			if (es && (es.isDirectory() || es.isSymbolicLink())) ids.add(n);
		}
	}
	for (const r of Object.values(owners)) if (r.kind === "skill" && r.componentId) ids.add(r.componentId);
	return [...ids].sort();
}

export function detectSkillInstallConflict(opts: {
	readonly slug: string;
	readonly skillsRoot: string;
	readonly componentOwners?: ComponentOwnersTable;
	readonly incomingOwner?: string;
}): SkillConflictAdvisory | undefined {
	const owners = opts.componentOwners ?? {};
	const canonicalSlug = canonicalizeSkillSlug(opts.slug);
	if (!canonicalSlug) return undefined;
	const existing = listExisting(opts.skillsRoot, owners);
	const hit = existing.find((id) => canonicalizeSkillSlug(id) === canonicalSlug);
	const fam = hit ? undefined : findCapabilityFamily(opts.slug);
	const peers = fam
		? existing.filter((id) => findCapabilityFamily(id)?.id === fam.id && id !== opts.slug)
		: [];
	const existingId = hit ?? peers.find(isAuthoritativeSkillId) ?? peers[0];
	if (!existingId) return undefined;
	const existingOwner = ownerOf(existingId, opts.skillsRoot, owners);
	const auth = isAuthoritativeSkillId(existingId) || existingOwner.startsWith("builtin:");
	const same = Boolean(opts.incomingOwner && existingOwner.split(",").includes(opts.incomingOwner));
	let recommendedAction: ConflictRecommendedAction = auth ? "keep_authoritative" : "upgrade_in_place";
	if (hit && !same && !auth && hit !== opts.slug) recommendedAction = "install_alongside";
	if (hit && same) recommendedAction = "upgrade_in_place";
	const reason = !hit
		? `Capability "${fam?.id}" overlaps "${existingId}" (${existingOwner}).`
		: hit === opts.slug
			? `Skill "${opts.slug}" already exists (${existingOwner}).`
			: `Canonical slug "${canonicalSlug}" collides with "${hit}" (${existingOwner}).`;
	const res: SkillConflictAdvisory = { existingId, existingOwner, canonicalSlug, recommendedAction, reason };
	return fam ? { ...res, capabilityFamily: fam.id } : res;
}

export function detectPluginInstallConflicts(
	root: string,
	skillIds: readonly string[],
	owners: ComponentOwnersTable,
	installId: string,
) {
	const preExistingSkillKeys = detectPreExistingUserSkills(root, skillIds, owners);
	const advisories: SkillConflictAdvisory[] = [];
	for (const slug of skillIds) {
		const rec = owners[makeComponentKey("skill", slug)];
		if (rec?.managedByDrone && rec.owners.includes(installId)) continue;
		const adv = detectSkillInstallConflict({
			slug,
			skillsRoot: root,
			componentOwners: owners,
			incomingOwner: installId,
		});
		if (!adv) continue;
		advisories.push(adv);
		const canonClash = adv.existingId !== slug && adv.canonicalSlug === canonicalizeSkillSlug(slug);
		if (canonClash && adv.existingOwner === "user") preExistingSkillKeys.add(makeComponentKey("skill", slug));
	}
	return { advisories, preExistingSkillKeys };
}
