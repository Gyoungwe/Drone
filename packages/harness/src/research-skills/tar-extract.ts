import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { scanSkillMarkdown } from "../guards/skill-mcp-scanner.ts";
import {
	frontmatterField,
	isPermissiveLicense,
	type OfficialResearchSkillSource,
	resolveSkillLicense,
} from "./sources.ts";
import {
	archiveRelativePath,
	fallbackSkillName,
	hasHiddenSegment,
	isIgnoredDotfile,
	isSkillMarkdownPath,
	safeRelativePath,
} from "./tar-layout.ts";
import { isDirectoryType, isRegularType, streamTarEntries } from "./tar-stream.ts";

export { isDirectoryType, isRegularType, type StreamTarOptions, streamTarEntries } from "./tar-stream.ts";
export { archiveRelativePath, safeRelativePath };

export const MAX_EXTRACTED_BYTES = 150 * 1024 * 1024;
export const MAX_SINGLE_FILE_BYTES = 32 * 1024 * 1024;
const MAX_SKILL_MD_BYTES = 2 * 1024 * 1024;

export interface DiscoveredSkill {
	name: string;
	path: string;
	license: string;
}

export interface ArchiveSkillScan {
	allowed: DiscoveredSkill[];
	excludedCount: number;
}

/** Pass 1: discover SKILL.md entries in the archive and filter live by permissive license allowlist. */
export async function scanArchiveSkills(
	archivePath: string,
	source: OfficialResearchSkillSource,
): Promise<ArchiveSkillScan> {
	const allowed: DiscoveredSkill[] = [];
	const excludedNames = new Set(source.excludedSkillNames ?? []);
	let excludedCount = 0;
	await streamTarEntries(
		archivePath,
		(entry) => {
			if (!isSkillMarkdownPath(entry.relativePath, source)) return false;
			if (hasHiddenSegment(entry.relativePath)) {
				throw new Error(`${source.id}: hidden skill path refused (${entry.relativePath})`);
			}
			if (entry.size > MAX_SKILL_MD_BYTES) {
				throw new Error(`${source.id}: SKILL.md exceeds size limit (${entry.relativePath})`);
			}
			return true;
		},
		(entry, body) => {
			if (!isSkillMarkdownPath(entry.relativePath, source)) return;
			if (hasHiddenSegment(entry.relativePath)) {
				throw new Error(`${source.id}: hidden skill path refused (${entry.relativePath})`);
			}
			if (!isRegularType(entry.typeFlag)) {
				throw new Error(`${source.id}: non-regular SKILL.md refused (${entry.relativePath})`);
			}
			const text = (body ?? Buffer.alloc(0)).toString("utf8");
			const license = resolveSkillLicense(text, source.defaultLicense);
			if (
				!isPermissiveLicense(license) ||
				scanSkillMarkdown(text, `${source.id}:${entry.relativePath}`).blocked
			) {
				excludedCount += 1;
				return;
			}
			const name = frontmatterField(text, "name") ?? fallbackSkillName(entry.relativePath);
			if (excludedNames.has(name)) {
				excludedCount += 1;
				return;
			}
			allowed.push({ name, path: entry.relativePath, license });
		},
	);
	allowed.sort((a, b) => a.path.localeCompare(b.path));
	return { allowed, excludedCount };
}

/** Pass 2: extract license files and allowed skill folders into `stageDir`, returning SHA-256 hashes. */
export async function extractAllowedPack(
	archivePath: string,
	source: OfficialResearchSkillSource,
	allowedSkills: readonly DiscoveredSkill[],
	stageDir: string,
): Promise<Record<string, string>> {
	const licenseSet = new Set(source.licenseFiles);
	const prefixes = allowedSkills.map((skill) => `${dirname(skill.path)}/`);
	const matches = (rel: string): boolean => licenseSet.has(rel) || prefixes.some((p) => rel.startsWith(p));
	const hashes: Record<string, string> = {};
	const seen = new Set<string>();
	let extractedBytes = 0;
	await streamTarEntries(
		archivePath,
		(entry) => {
			if (!matches(entry.relativePath)) return false;
			if (isIgnoredDotfile(entry.relativePath)) return false;
			if (!licenseSet.has(entry.relativePath) && hasHiddenSegment(entry.relativePath)) {
				throw new Error(`${source.id}: hidden archive path refused (${entry.relativePath})`);
			}
			if (entry.size > MAX_SINGLE_FILE_BYTES) {
				throw new Error(`${source.id}: archive file exceeds 32 MB limit (${entry.relativePath})`);
			}
			if (extractedBytes + entry.size > MAX_EXTRACTED_BYTES) {
				throw new Error(`${source.id}: extracted files exceed size limit`);
			}
			return true;
		},
		async (entry, body) => {
			if (!matches(entry.relativePath)) return;
			if (!isDirectoryType(entry.typeFlag) && !isRegularType(entry.typeFlag)) {
				throw new Error(`${source.id}: non-regular file refused (${entry.relativePath})`);
			}
			if (isIgnoredDotfile(entry.relativePath) && isRegularType(entry.typeFlag)) return;
			if (!licenseSet.has(entry.relativePath) && hasHiddenSegment(entry.relativePath)) {
				throw new Error(`${source.id}: hidden archive path refused (${entry.relativePath})`);
			}
			if (isDirectoryType(entry.typeFlag)) return;
			const lowered = entry.relativePath.toLowerCase();
			if (seen.has(lowered)) throw new Error(`${source.id}: duplicate archive path (${entry.relativePath})`);
			seen.add(lowered);
			const bytes = body ?? Buffer.alloc(0);
			extractedBytes += bytes.length;
			if (extractedBytes > MAX_EXTRACTED_BYTES)
				throw new Error(`${source.id}: extracted files exceed size limit`);
			const target = join(stageDir, ...entry.relativePath.split("/"));
			await fs.mkdir(dirname(target), { recursive: true });
			await fs.writeFile(target, bytes, { flag: "wx" });
			hashes[entry.relativePath] = createHash("sha256").update(bytes).digest("hex");
		},
	);
	for (const required of [...source.licenseFiles, ...allowedSkills.map((skill) => skill.path)]) {
		if (!hashes[required]) throw new Error(`${source.id}: missing ${required} in archive`);
	}
	return hashes;
}
