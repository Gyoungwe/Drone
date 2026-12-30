import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { safeJsonParse } from "../nsh-host/handlers/skills-fetch";
import { DRONE_SOURCE_LOCK_FILENAME } from "../nsh-host/handlers/skills-security";
import type { ComponentOwnersTable } from "./component-owners";
import * as conflict from "./install-conflict-check";
import {
	collectKnownManagedSkillHashes,
	hasRealSkillOnDisk,
	isValidPackJsonFileSync,
	isVerifiedManagedPackLeaf,
	type SkillFileHashMap,
	verifySourceLockIntegrity,
} from "./redundancy-provenance";
import { type InstalledPluginRecord, PluginRegistryStore } from "./registry";

export type RedundancyClassification =
	| "superseded_by_builtin"
	| "duplicate_capability"
	| "legacy_pack_bloat"
	| "redundant_mcp"
	| "user_authored_protected"
	| "system_symlink_protected";
export interface RedundancyAuditItem {
	readonly id: string;
	readonly name: string;
	readonly kind: "skill" | "pack" | "mcp";
	readonly classification: RedundancyClassification;
	readonly archivable: boolean;
	readonly relativePath?: string;
	readonly authoritativeReplacement?: string;
	readonly sizeBytes: number;
	readonly fileCount: number;
	readonly skillCount?: number;
	readonly diskSizeWarning?: boolean;
	readonly reason: { readonly zh: string; readonly en: string };
}
export const LARGE_PROTECTED_DIR_BYTES = 50 * 1024 * 1024;
const KNOWN_LEGACY_PACKS = new Set(["scientific", "bioskills", "science", "research-skills"]);
const kv = (s: string): Record<string, string> => Object.fromEntries(s.split(",").map((x) => x.split(":")));
const SUPERSEDED = kv("alphagenome_single_variant_analysis:alphagenome_model,alphagenome:alphagenome_model");
const LEGACY_DUPS = kv(
	"clinvar-lookup:clinvar_database,dbsnp-queries:dbsnp_database,gnomad-frequencies:gnomad_database,alphafold-predictions:alphafold_database_fetch_and_analyze,taxonomy-assignment:map_ncbi_taxonomy,citation-management:citation_checker,literature-review:literature-systematic-review,peer-review:result-review,pptx-posters:ppt-master,scientific-writing:nature-writing,ontology-term-resolution:embl_ebi_ols",
);
const REDUNDANT_MCP = kv(
	"paper2agent-remote:alphagenome_model,pubmed:pubmed_database,chembl-mcp:chembl_database,pubchem-mcp:pubchem_database,string-mcp:string_database",
);
const stat = (p: string) => lstatSync(p, { throwIfNoEntry: false });
const get = (m: Record<string, string>, k: string) => (Object.hasOwn(m, k) ? m[k] : undefined);
const isObj = (v: unknown): v is Record<string, unknown> =>
	Boolean(v && typeof v === "object" && !Array.isArray(v));
const CLS =
	"superseded_by_builtin,duplicate_capability,legacy_pack_bloat,redundant_mcp,user_authored_protected,system_symlink_protected".split(
		",",
	) as RedundancyClassification[];
type Managed = { name: string; dir: string; inReg: boolean };

function reasonOf(c: RedundancyClassification, n: string, r?: string, m?: number | boolean) {
	if (c === "superseded_by_builtin")
		return { zh: `旧技能「${n}」已被已启用的「${r}」取代。`, en: `Superseded by active ${r}.` };
	if (c === "duplicate_capability")
		return { zh: `「${n}」与已启用的「${r}」重叠。`, en: `Duplicates active ${r}.` };
	if (c === "legacy_pack_bloat")
		return {
			zh: `已逐叶核验历史包「${n}」(${m ?? 0}项均为受管冗余)。`,
			en: `Verified legacy pack (${m ?? 0}).`,
		};
	if (c === "redundant_mcp") return { zh: `MCP与「${r}」重叠(不自动改)。`, en: `MCP overlaps ${r}.` };
	if (c === "system_symlink_protected") return { zh: `软链「${n}」受保护。`, en: "Symlink protected." };
	const [zh, en] = m
		? [`自建或混合目录「${n}」(>50MiB)受保护。`, "User/mixed (>50MiB) protected."]
		: [`自建或未确权目录「${n}」受保护。`, "User/unverified protected."];
	return { zh, en };
}
function measure(dir: string, d = 0): [number, number] {
	const st = d <= 16 ? stat(dir) : undefined;
	if (!st?.isDirectory() || st.isSymbolicLink()) return [0, 0];
	let [bytes, files] = [0, 0];
	for (const n of readdirSync(dir)) {
		const [p, es] = [join(dir, n), stat(join(dir, n))];
		if (!es || es.isSymbolicLink()) continue;
		const [b, f] = es.isFile() ? [es.size, 1] : es.isDirectory() ? measure(p, d + 1) : [0, 0];
		[bytes, files] = [bytes + b, files + f];
	}
	return [bytes, files];
}
function add(
	out: RedundancyAuditItem[],
	c: RedundancyClassification,
	rel: string,
	dir?: string,
	repl?: string,
	meta?: number | boolean,
	kindOverride?: RedundancyAuditItem["kind"],
) {
	const name = rel.split("/").at(-1) ?? rel;
	const kind = kindOverride ?? (c === "legacy_pack_bloat" ? "pack" : c === "redundant_mcp" ? "mcp" : "skill");
	const pfx =
		c === "system_symlink_protected" ? "symlink" : c === "user_authored_protected" ? "protected" : kind;
	const archivable =
		c === "superseded_by_builtin" || c === "duplicate_capability" || c === "legacy_pack_bloat";
	const [sizeBytes, fileCount] = dir ? measure(dir) : [0, 0];
	const id = `${pfx}:${rel}`;
	const reason = reasonOf(c, name, repl, meta);
	const core = { id, name, kind, classification: c, archivable, sizeBytes, fileCount, reason } as const;
	const rPath = kind !== "mcp" ? { relativePath: rel } : {};
	const rep = repl ? { authoritativeReplacement: repl } : {};
	const extra =
		typeof meta === "number" ? { skillCount: meta } : meta === true ? { diskSizeWarning: true } : {};
	out.push({ ...core, ...rPath, ...rep, ...extra });
}

const realpathNative = (p: string): string => (realpathSync.native ?? realpathSync)(p);
const normPath = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);

function sameProjectPath(a: string, b: string): boolean {
	const [ra, rb] = [resolve(a), resolve(b)];
	if (normPath(ra) === normPath(rb)) return true;
	try {
		return normPath(realpathNative(ra)) === normPath(realpathNative(rb));
	} catch {
		return false;
	}
}

/** Collects skill IDs genuinely active in scope AND backed by a real non-empty SKILL.md on disk. */
function buildActiveReachableSkills(
	skillsRoot: string,
	plugins: readonly InstalledPluginRecord[],
	owners: ComponentOwnersTable,
	cwd?: string,
): Set<string> {
	const active = new Set<string>();
	const enabledManaged = new Set<string>();
	const disabledManaged = new Set<string>();
	for (const p of plugins) {
		const pluginActive =
			p.scope === "global" &&
			p.enabled &&
			(cwd ? !p.disabledProjects.some((dp) => sameProjectPath(dp, cwd)) : p.disabledProjects.length === 0);
		for (const s of p.manifest.skills) {
			if (pluginActive && !p.disabledSkillIds.includes(s.id)) enabledManaged.add(s.id);
			else disabledManaged.add(s.id);
		}
	}
	for (const id of enabledManaged) disabledManaged.delete(id);
	const rootSt = stat(skillsRoot);
	if (!rootSt?.isDirectory() || rootSt.isSymbolicLink()) return active;
	let realSkillsRoot: string;
	try {
		realSkillsRoot = realpathNative(skillsRoot);
	} catch {
		return active;
	}
	for (const name of readdirSync(skillsRoot)) {
		if (name.startsWith(".") || name === "research-packs") continue;
		if (!hasRealSkillOnDisk(skillsRoot, realSkillsRoot, name)) continue;
		const ownerRec = Object.hasOwn(owners, `skill:${name}`) ? owners[`skill:${name}`] : undefined;
		if (disabledManaged.has(name) && ownerRec?.managedByDrone !== false) continue;
		active.add(name);
	}
	return active;
}

function hasTopLevelManagedMarker(dir: string): boolean {
	if (stat(join(dir, DRONE_SOURCE_LOCK_FILENAME))?.isFile()) {
		return verifySourceLockIntegrity(dir, { requireFiles: false });
	}
	return isValidPackJsonFileSync(join(dir, ".drone-pack.json"));
}

interface PackWalkResult {
	readonly skills: Array<[string, string, string]>;
	hasSymlink: boolean;
	hasUnknownDirOrFile: boolean;
}

function walkPackTree(
	dir: string,
	pfx: string,
	depth: number,
	acc: PackWalkResult,
	out: RedundancyAuditItem[],
) {
	if (depth > 5) {
		acc.hasUnknownDirOrFile = true;
		return;
	}
	for (const e of readdirSync(dir).sort()) {
		const [full, rel, st] = [join(dir, e), `${pfx}/${e}`, stat(join(dir, e))];
		if (st?.isSymbolicLink()) {
			acc.hasSymlink = true;
			add(out, "system_symlink_protected", rel);
		} else if (e.startsWith(".")) {
			const okMeta =
				depth === 0 &&
				((e === DRONE_SOURCE_LOCK_FILENAME && verifySourceLockIntegrity(dir, { requireFiles: false })) ||
					(e === ".drone-pack.json" && isValidPackJsonFileSync(full)));
			if (!okMeta) acc.hasUnknownDirOrFile = true;
		} else if (st?.isDirectory()) {
			const md = stat(join(full, "SKILL.md"));
			if (md?.isFile() && !md.isSymbolicLink()) acc.skills.push([e, rel, full]);
			else {
				const before = acc.skills.length;
				walkPackTree(full, rel, depth + 1, acc, out);
				if (acc.skills.length === before) acc.hasUnknownDirOrFile = true;
			}
		} else {
			acc.hasUnknownDirOrFile = true;
		}
	}
}

function scanPacks(
	packsRoot: string,
	owners: ComponentOwnersTable,
	activeSkills: ReadonlySet<string>,
	knownHashes: ReadonlyMap<string, readonly SkillFileHashMap[]>,
	threshold: number,
	out: RedundancyAuditItem[],
) {
	for (const pack of readdirSync(packsRoot).sort()) {
		if (pack.startsWith(".")) continue;
		const [dir, rel, st] = [join(packsRoot, pack), `research-packs/${pack}`, stat(join(packsRoot, pack))];
		if (st?.isSymbolicLink())
			add(out, "system_symlink_protected", rel, undefined, undefined, undefined, "pack");
		if (!st?.isDirectory() || st.isSymbolicLink()) continue;

		const knownPack = KNOWN_LEGACY_PACKS.has(pack.toLowerCase()) || hasTopLevelManagedMarker(dir);
		const walked: PackWalkResult = { skills: [], hasSymlink: false, hasUnknownDirOrFile: false };
		walkPackTree(dir, rel, 0, walked, out);

		if (!knownPack) {
			add(out, "user_authored_protected", rel, dir, undefined, measure(dir)[0] > threshold, "pack");
			continue;
		}
		let allLeavesVerifiedArchivable =
			walked.skills.length > 0 && !walked.hasSymlink && !walked.hasUnknownDirOrFile;
		for (const [leaf, sRel, sDir] of walked.skills) {
			const lo = leaf.toLowerCase();
			const sup = get(SUPERSEDED, lo);
			const legacyDup = get(LEGACY_DUPS, lo);
			const auth = conflict.findCapabilityFamily(leaf)?.authoritative.find((a) => activeSkills.has(a));
			const candidateRepl = sup ?? legacyDup ?? auth;
			const replReachable = Boolean(candidateRepl && activeSkills.has(candidateRepl));
			const verifiedManaged = isVerifiedManagedPackLeaf(sDir, leaf, sRel, candidateRepl, owners, knownHashes);
			if (verifiedManaged && replReachable && candidateRepl) {
				add(out, sup ? "superseded_by_builtin" : "duplicate_capability", sRel, sDir, candidateRepl);
			} else {
				allLeavesVerifiedArchivable = false;
				add(out, "user_authored_protected", sRel, sDir, undefined, measure(sDir)[0] > threshold);
			}
		}
		if (allLeavesVerifiedArchivable) {
			add(out, "legacy_pack_bloat", rel, dir, undefined, walked.skills.length);
		} else {
			add(out, "user_authored_protected", rel, dir, undefined, measure(dir)[0] > threshold, "pack");
		}
	}
}

function scanDups(
	managed: readonly Managed[],
	activeSkills: ReadonlySet<string>,
	out: RedundancyAuditItem[],
) {
	const groups = new Map<string, Managed[]>();
	for (const m of managed) {
		const c = conflict.canonicalizeSkillSlug(m.name);
		groups.set(c, [...(groups.get(c) ?? []), m]);
	}
	const flagged = new Set<string>();
	const rank = (x: Managed) =>
		`${conflict.isAuthoritativeSkillId(x.name) ? 0 : 1}${x.inReg ? 0 : 1}:${x.name}`;
	for (const g of groups.values()) {
		if (g.length < 2) continue;
		const [keep, ...dups] = [...g].sort((a, b) => rank(a).localeCompare(rank(b)));
		if (!keep || !activeSkills.has(keep.name)) continue;
		for (const d of dups) {
			flagged.add(d.name);
			add(out, "duplicate_capability", d.name, d.dir, keep.name);
		}
	}
	for (const m of managed) {
		if (flagged.has(m.name) || conflict.isAuthoritativeSkillId(m.name)) continue;
		const repl = conflict.findCapabilityFamily(m.name)?.authoritative.find((a) => activeSkills.has(a));
		if (repl) add(out, "duplicate_capability", m.name, m.dir, repl);
	}
}

function scanSkills(
	skillsRoot: string,
	owners: ComponentOwnersTable,
	activeSkills: ReadonlySet<string>,
	knownHashes: ReadonlyMap<string, readonly SkillFileHashMap[]>,
	threshold: number,
	out: RedundancyAuditItem[],
) {
	if (!stat(skillsRoot)?.isDirectory() || stat(skillsRoot)?.isSymbolicLink()) return;
	const managed: Managed[] = [];
	for (const name of readdirSync(skillsRoot).sort()) {
		if (name.startsWith(".") || name === "research-packs") continue;
		const [full, st] = [join(skillsRoot, name), stat(join(skillsRoot, name))];
		if (st?.isSymbolicLink()) add(out, "system_symlink_protected", name);
		if (!st?.isDirectory() || st.isSymbolicLink()) continue;
		const ownerRec = Object.hasOwn(owners, `skill:${name}`) ? owners[`skill:${name}`] : undefined;
		const explicitUser = ownerRec?.managedByDrone === false;
		const inReg = Boolean(ownerRec?.managedByDrone);
		if (explicitUser || (!inReg && !hasTopLevelManagedMarker(full))) {
			add(out, "user_authored_protected", name, full, undefined, measure(full)[0] > threshold);
			continue;
		}
		const sup = get(SUPERSEDED, name.toLowerCase());
		if (sup) {
			if (activeSkills.has(sup)) add(out, "superseded_by_builtin", name, full, sup);
			continue;
		}
		managed.push({ name, dir: full, inReg });
	}
	const packsDir = join(skillsRoot, "research-packs");
	if (stat(packsDir)?.isDirectory() && !stat(packsDir)?.isSymbolicLink()) {
		scanPacks(packsDir, owners, activeSkills, knownHashes, threshold, out);
	}
	scanDups(managed, activeSkills, out);
}

function scanMcp(agentDir: string, out: RedundancyAuditItem[]) {
	const [p, st] = [join(agentDir, "mcp.json"), stat(join(agentDir, "mcp.json"))];
	if (!st?.isFile() || st.isSymbolicLink() || !st.size || st.size > 1024 * 1024) return;
	let doc: unknown;
	try {
		doc = safeJsonParse(readFileSync(p, "utf8"));
	} catch {
		return;
	}
	if (!isObj(doc)) return;
	const a = isObj(doc["mcp-servers"]) ? doc["mcp-servers"] : {};
	const b = isObj(doc.mcpServers) ? doc.mcpServers : {};
	for (const [name, cfg] of Object.entries({ ...a, ...b })) {
		if (isPrototypeKey(name) || !isObj(cfg)) continue;
		if (cfg.enabled === false || cfg.disabled === true || cfg.exposure === "deferred") continue;
		const url = typeof cfg.url === "string" ? cfg.url.toLowerCase() : "";
		const ag = url.includes("alphagenome-mcp") ? "alphagenome_model" : undefined;
		const repl = get(REDUNDANT_MCP, name.toLowerCase()) ?? ag;
		if (repl) add(out, "redundant_mcp", name, undefined, repl);
	}
}

export function auditRedundancy(
	agentDir: string,
	opts: { readonly largeDirThresholdBytes?: number; readonly cwd?: string } = {},
) {
	const skillsRoot = resolve(agentDir, "skills");
	let owners: ComponentOwnersTable = {};
	let plugins: readonly InstalledPluginRecord[] = [];
	try {
		const reg = new PluginRegistryStore(agentDir).read();
		owners = reg.componentOwners;
		plugins = reg.plugins;
	} catch {
		owners = {};
		plugins = [];
	}
	const activeSkills = buildActiveReachableSkills(skillsRoot, plugins, owners, opts.cwd);
	const knownHashes = collectKnownManagedSkillHashes(agentDir, plugins);
	const items: RedundancyAuditItem[] = [];
	scanSkills(
		skillsRoot,
		owners,
		activeSkills,
		knownHashes,
		opts.largeDirThresholdBytes ?? LARGE_PROTECTED_DIR_BYTES,
		items,
	);
	scanMcp(agentDir, items);
	const byClassification = Object.fromEntries(CLS.map((c) => [c, 0])) as Record<
		RedundancyClassification,
		number
	>;
	for (const i of items) byClassification[i.classification] += 1;
	const archivableItems = items.filter((i) => i.archivable);
	const protectedItems = items.filter((i) => i.classification.endsWith("_protected"));
	const mcpAdvisories = items.filter((i) => i.classification === "redundant_mcp");
	const nested = (i: RedundancyAuditItem) =>
		archivableItems.some((o) => o !== i && i.relativePath?.startsWith(`${o.relativePath}/`));
	const estimatedSavingsBytes = archivableItems
		.filter((i) => !nested(i))
		.reduce((s, i) => s + i.sizeBytes, 0);
	const counts = {
		totalItems: items.length,
		archivableCount: archivableItems.length,
		protectedCount: protectedItems.length,
		mcpAdvisoryCount: mcpAdvisories.length,
	};
	const summary = { ...counts, estimatedSavingsBytes, byClassification };
	const auditedAt = new Date().toISOString();
	return { auditedAt, skillsRoot, items, archivableItems, protectedItems, mcpAdvisories, summary };
}
export type RedundancyAuditReport = ReturnType<typeof auditRedundancy>;
