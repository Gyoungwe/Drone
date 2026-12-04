import { randomUUID } from "node:crypto";
import { existsSync, promises as fs, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { OFFICIAL_RESEARCH_SKILL_SOURCES, type OfficialResearchSkillSourceId } from "./sources.ts";

export const COMMIT_RE = /^[0-9a-f]{40}$/u;
export const HASH_RE = /^[0-9a-f]{64}$/u;
export const PACK_RECEIPT_FILENAME = ".drone-pack.json";

export interface ResearchSkillPackPin {
	commit: string;
	archiveSha256: string;
	skillCount: number;
	installedAt: string;
}

export interface ResearchSkillManifest {
	version: 2;
	packs: Partial<Record<OfficialResearchSkillSourceId, ResearchSkillPackPin>>;
}

export interface PackReceipt {
	version: 1;
	source: OfficialResearchSkillSourceId;
	repository: string;
	commit: string;
	archiveSha256: string;
	license: string;
	licenseAuthorization: "source-license";
	layout: "skills-v1";
	skills: Array<{ name: string; path: string }>;
	files: Record<string, string>;
}

export interface ActivePackSwap {
	id: OfficialResearchSkillSourceId;
	targetDir: string;
	backupDir: string | null;
}

/** Private state directory (manifest, staging, backups) outside Pi's skills discovery tree. */
export function researchSkillsStateDir(agentDir: string): string {
	return join(agentDir, "drone", "research-skills");
}

export function researchSkillsManifestPath(agentDir: string): string {
	return join(researchSkillsStateDir(agentDir), "manifest.json");
}

/** Pi native skills subdirectory where only the active version of each official pack lives. */
export function researchSkillsActiveRoot(agentDir: string): string {
	return join(agentDir, "skills", "research-packs");
}

export function researchSkillActiveDir(agentDir: string, id: OfficialResearchSkillSourceId): string {
	return join(researchSkillsActiveRoot(agentDir), id);
}

function realpathOrNull(target: string): string | null {
	try {
		return realpathSync(target);
	} catch {
		return null;
	}
}

function isWithin(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return (
		rel === "" ||
		(!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${candidate.includes("\\") ? "\\" : "/"}`))
	);
}

function readPackReceipt(dir: string): PackReceipt | null {
	try {
		const raw = JSON.parse(readFileSync(join(dir, PACK_RECEIPT_FILENAME), "utf8")) as Partial<PackReceipt>;
		if (raw.version !== 1 || typeof raw.commit !== "string" || typeof raw.archiveSha256 !== "string") {
			return null;
		}
		if (!Array.isArray(raw.skills) || !raw.files || typeof raw.files !== "object") return null;
		return raw as PackReceipt;
	} catch {
		return null;
	}
}

/** Read and validate installed official packs against their active Pi skills directory receipts. */
export function readInstalledResearchSkills(
	agentDir: string,
): Partial<Record<OfficialResearchSkillSourceId, ResearchSkillPackPin>> {
	let parsed: Partial<ResearchSkillManifest> | null = null;
	try {
		parsed = JSON.parse(
			readFileSync(researchSkillsManifestPath(agentDir), "utf8"),
		) as Partial<ResearchSkillManifest>;
	} catch {
		return {};
	}
	if (parsed?.version !== 2 || !parsed.packs || typeof parsed.packs !== "object") return {};
	const activeRoot = realpathOrNull(researchSkillsActiveRoot(agentDir));
	if (!activeRoot) return {};
	const verified: Partial<Record<OfficialResearchSkillSourceId, ResearchSkillPackPin>> = {};
	for (const source of OFFICIAL_RESEARCH_SKILL_SOURCES) {
		const pin = parsed.packs[source.id];
		if (!pin || !COMMIT_RE.test(pin.commit) || !HASH_RE.test(pin.archiveSha256)) continue;
		const activeDir = realpathOrNull(researchSkillActiveDir(agentDir, source.id));
		if (!activeDir || !isWithin(activeRoot, activeDir)) continue;
		const receipt = readPackReceipt(activeDir);
		if (!receipt || receipt.source !== source.id) continue;
		if (receipt.commit !== pin.commit || receipt.archiveSha256 !== pin.archiveSha256) continue;
		verified[source.id] = {
			commit: pin.commit,
			archiveSha256: pin.archiveSha256,
			skillCount: typeof pin.skillCount === "number" ? pin.skillCount : receipt.skills.length,
			installedAt: typeof pin.installedAt === "string" ? pin.installedAt : "",
		};
	}
	return verified;
}

/** Atomically swap a verified staging directory into `<agentDir>/skills/research-packs/<id>`. */
export async function swapActivePackDir(
	agentDir: string,
	id: OfficialResearchSkillSourceId,
	stageDir: string,
): Promise<ActivePackSwap> {
	const activeRoot = researchSkillsActiveRoot(agentDir);
	const stateDir = researchSkillsStateDir(agentDir);
	await fs.mkdir(activeRoot, { recursive: true });
	await fs.mkdir(stateDir, { recursive: true });
	const targetDir = researchSkillActiveDir(agentDir, id);
	const backupDir = join(stateDir, `.backup-${id}-${randomUUID()}`);
	let backedUp = false;
	if (existsSync(targetDir)) {
		await fs.rename(targetDir, backupDir);
		backedUp = true;
	}
	try {
		await fs.rename(stageDir, targetDir);
	} catch (error) {
		if (backedUp && existsSync(backupDir) && !existsSync(targetDir)) {
			await fs.rename(backupDir, targetDir).catch(() => undefined);
		}
		throw error;
	}
	return { id, targetDir, backupDir: backedUp ? backupDir : null };
}

/** Roll back swapped pack directories if a multi-pack update fails before manifest commit. */
export async function rollbackActivePackSwaps(swaps: readonly ActivePackSwap[]): Promise<void> {
	for (const swap of [...swaps].reverse()) {
		await fs.rm(swap.targetDir, { recursive: true, force: true }).catch(() => undefined);
		if (swap.backupDir && existsSync(swap.backupDir)) {
			await fs.rename(swap.backupDir, swap.targetDir).catch(() => undefined);
		}
	}
}

export async function cleanupActivePackBackups(swaps: readonly ActivePackSwap[]): Promise<void> {
	for (const swap of swaps) {
		if (swap.backupDir) {
			await fs.rm(swap.backupDir, { recursive: true, force: true }).catch(() => undefined);
		}
	}
}

/** Atomically write manifest.json with Windows-safe backup/restore replacement. */
export async function writeResearchSkillManifest(
	agentDir: string,
	packs: Partial<Record<OfficialResearchSkillSourceId, ResearchSkillPackPin>>,
): Promise<void> {
	const stateDir = researchSkillsStateDir(agentDir);
	await fs.mkdir(stateDir, { recursive: true });
	const temporary = join(stateDir, `.manifest-${randomUUID()}.tmp`);
	const target = researchSkillsManifestPath(agentDir);
	const body = `${JSON.stringify({ version: 2, packs } satisfies ResearchSkillManifest, null, 2)}\n`;
	try {
		await fs.writeFile(temporary, body, "utf8");
		await fs.rename(temporary, target);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "EEXIST" && code !== "EPERM") throw error;
		const backup = join(stateDir, `.manifest-${randomUUID()}.bak`);
		let backedUp = false;
		try {
			await fs.rename(target, backup);
			backedUp = true;
			await fs.rename(temporary, target);
			await fs.rm(backup, { force: true }).catch(() => undefined);
		} catch (replaceError) {
			if (backedUp && existsSync(backup) && !existsSync(target)) {
				await fs.rename(backup, target).catch(() => undefined);
			}
			throw replaceError;
		}
	} finally {
		await fs.rm(temporary, { force: true }).catch(() => undefined);
	}
}
