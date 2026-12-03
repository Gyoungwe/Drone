import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DomainSource, IndexedEntry } from "./classify.ts";
import { fingerprintOf } from "./entries.ts";
import { DIRECTORY_SKILL, directoryBody, domainFile, listedDomains, renderDomain } from "./render.ts";

export interface CapabilityIndex {
	v: 1;
	generatedAt: string;
	fingerprint: string;
	entries: IndexedEntry[];
}

export interface IndexChange {
	added: number;
	changed: number;
	removed: number;
	sources: Partial<Record<DomainSource, number>>;
}

export function indexFile(indexDir: string): string {
	return join(indexDir, "index.json");
}

export function directorySkillFile(indexDir: string): string {
	return join(indexDir, "skill", DIRECTORY_SKILL, "SKILL.md");
}

/** Domain and brief count too: a Jev answer or a new brief changes the index without changing the source. */
export function indexFingerprint(
	entries: readonly { key: string; fingerprint: string; domain: string; brief: string }[],
): string {
	return fingerprintOf(
		entries.map((entry) => `${entry.key}=${entry.fingerprint}|${entry.domain}|${entry.brief}`).sort(),
	);
}

/** Temp file in the same directory, then rename: readers never see a half-written file. */
export async function writeAtomic(file: string, text: string): Promise<void> {
	await mkdir(dirname(file), { recursive: true });
	const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		await writeFile(temp, text, "utf8");
		await rename(temp, file);
	} catch (error) {
		await rm(temp, { force: true });
		throw error;
	}
}

async function writeIfChanged(file: string, text: string): Promise<void> {
	const current = existsSync(file) ? await readFile(file, "utf8") : undefined;
	if (current !== text) await writeAtomic(file, text);
}

function isIndex(value: unknown): value is CapabilityIndex {
	if (typeof value !== "object" || value === null) return false;
	const index = value as Record<string, unknown>;
	return index.v === 1 && Array.isArray(index.entries) && typeof index.fingerprint === "string";
}

/** A corrupt index is moved aside (kept for inspection) and rebuilt from what Pi loaded. */
export async function readIndex(indexDir: string): Promise<CapabilityIndex | undefined> {
	const file = indexFile(indexDir);
	if (!existsSync(file)) return undefined;
	const text = await readFile(file, "utf8");
	try {
		const parsed: unknown = JSON.parse(text);
		if (isIndex(parsed)) return parsed;
	} catch {
		// Falls through to quarantine below: unparsable and wrong-shape files are handled the same way.
	}
	// Another session or process may have moved the same corrupt file aside first.
	await rename(file, `${file}.corrupt-${Date.now()}`).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	return undefined;
}

/**
 * Another process (Drone or a terminal Pi) may share the index. Its skills stay while their SKILL.md still
 * exists; tools and servers belong to whoever wrote last, since only a live session can see them.
 */
function mergeEntries(current: readonly IndexedEntry[], previous: readonly IndexedEntry[]): IndexedEntry[] {
	const keys = new Set(current.map((entry) => entry.key));
	const kept = previous.filter(
		(entry) =>
			!keys.has(entry.key) && entry.kind === "skill" && entry.path !== undefined && existsSync(entry.path),
	);
	return [...current, ...kept].sort((a, b) => a.key.localeCompare(b.key));
}

function diff(next: readonly IndexedEntry[], previous: readonly IndexedEntry[]): IndexChange {
	const state = (entry: IndexedEntry) => `${entry.fingerprint}|${entry.domain}|${entry.brief}`;
	const before = new Map(previous.map((entry) => [entry.key, state(entry)]));
	const after = new Set(next.map((entry) => entry.key));
	const sources: IndexChange["sources"] = {};
	for (const entry of next) sources[entry.domainSource] = (sources[entry.domainSource] ?? 0) + 1;
	return {
		added: next.filter((entry) => !before.has(entry.key)).length,
		changed: next.filter((entry) => before.has(entry.key) && before.get(entry.key) !== state(entry)).length,
		removed: previous.filter((entry) => !after.has(entry.key)).length,
		sources,
	};
}

/**
 * Re-reads the index, merges, then writes `index.json`, every `domains/<id>.md` and the directory skill.
 * Project-scope entries stay in memory: the shared index serves every project.
 */
export async function persistIndex(
	indexDir: string,
	entries: readonly IndexedEntry[],
): Promise<{ index: CapabilityIndex; change: IndexChange }> {
	const existing = await readIndex(indexDir);
	const previous = existing?.entries ?? [];
	const merged = mergeEntries(
		entries.filter((entry) => entry.scope !== "project"),
		previous,
	);
	const fingerprint = indexFingerprint(merged);
	const index: CapabilityIndex =
		existing?.fingerprint === fingerprint
			? existing
			: { v: 1, generatedAt: new Date().toISOString(), fingerprint, entries: merged };
	if (index !== existing) await writeAtomic(indexFile(indexDir), `${JSON.stringify(index, null, "\t")}\n`);
	for (const domain of listedDomains(merged))
		await writeIfChanged(domainFile(indexDir, domain.id), renderDomain(domain, merged));
	await writeIfChanged(directorySkillFile(indexDir), directoryBody(merged, indexDir));
	return { index, change: diff(merged, previous) };
}
