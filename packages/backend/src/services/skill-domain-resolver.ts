import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SkillDomainSource } from "@drone/shared";
import { domainById, indexFile, projectIndexDir } from "@gyoungwe/drone-harness/contracts";
import { getAgentDir } from "../session-engine/sdk";
import { droneDir } from "../storage/drone-dir";

export interface SkillDomainInfo {
	readonly domain: string;
	readonly domainLabel?: string;
	readonly domainSource?: SkillDomainSource;
}

interface StoredIndexEntry {
	readonly kind?: unknown;
	readonly name?: unknown;
	readonly path?: unknown;
	readonly domain?: unknown;
	readonly domainSource?: unknown;
	readonly domainEngine?: unknown;
}

function mapDomainSource(rawSource: unknown, rawEngine: unknown): SkillDomainSource | undefined {
	if (rawSource === "declared" || rawSource === "override") return "frontmatter";
	if (rawSource === "model") return rawEngine === "laya-local" ? "laya-local" : "jev";
	if (rawSource === "rule") return "rule";
	return undefined;
}

function readIndexEntries(file: string): StoredIndexEntry[] {
	if (!existsSync(file)) return [];
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!parsed || typeof parsed !== "object") return [];
		const entries = (parsed as { entries?: unknown }).entries;
		return Array.isArray(entries) ? (entries as StoredIndexEntry[]) : [];
	} catch {
		return [];
	}
}

/**
 * Loads classified skill domains from the global capability index plus the active project's
 * isolated index (when `cwd` is provided), without leaking across projects.
 */
export function createSkillDomainResolver(
	cwd?: string,
	agentDir: string = getAgentDir(),
): (skill: { name: string; filePath: string }) => SkillDomainInfo | undefined {
	const indexDir = join(droneDir(agentDir), "capability-index");
	const byPath = new Map<string, SkillDomainInfo>();
	const byName = new Map<string, SkillDomainInfo>();
	const files = [indexFile(indexDir)];
	if (cwd) files.push(indexFile(projectIndexDir(indexDir, cwd)));

	for (const file of files) {
		for (const entry of readIndexEntries(file)) {
			if (entry.kind !== "skill" || typeof entry.name !== "string" || typeof entry.domain !== "string") {
				continue;
			}
			const domain = entry.domain.trim();
			if (!domain) continue;
			const label = domainById(domain)?.name;
			const source = mapDomainSource(entry.domainSource, entry.domainEngine);
			const info: SkillDomainInfo = {
				domain,
				...(label ? { domainLabel: label } : {}),
				...(source ? { domainSource: source } : {}),
			};
			if (typeof entry.path === "string" && entry.path) byPath.set(entry.path, info);
			byName.set(entry.name, info);
		}
	}

	return (skill) => byPath.get(skill.filePath) ?? byName.get(skill.name);
}
