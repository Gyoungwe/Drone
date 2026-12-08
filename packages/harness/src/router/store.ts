import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { atomicWriteFile } from "../fs-json.ts";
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

/** Isolated per-project capability index dir so project skills never leak across projects. */
export function projectIndexDir(indexDir: string, cwd: string): string {
	const hash = createHash("sha256").update(resolve(cwd)).digest("hex").slice(0, 16);
	return join(indexDir, "projects", hash);
}

/** Skill root for resource discovery: the project-isolated directory once written, else the global one. */
export function directorySkillRoot(indexDir: string, cwd?: string): string | undefined {
	const candidates = cwd ? [projectIndexDir(indexDir, cwd), indexDir] : [indexDir];
	const dir = candidates.find((candidate) => existsSync(directorySkillFile(candidate)));
	return dir ? join(dir, "skill") : undefined;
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
	await atomicWriteFile(file, text);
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

async function writeIndexBundle(
	dir: string,
	merged: readonly IndexedEntry[],
	existing?: CapabilityIndex,
): Promise<CapabilityIndex> {
	const fingerprint = indexFingerprint(merged);
	const index: CapabilityIndex =
		existing?.fingerprint === fingerprint
			? existing
			: { v: 1, generatedAt: new Date().toISOString(), fingerprint, entries: [...merged] };
	if (index !== existing) await writeAtomic(indexFile(dir), `${JSON.stringify(index, null, "\t")}\n`);
	for (const domain of listedDomains(merged))
		await writeIfChanged(domainFile(dir, domain.id), renderDomain(domain, merged));
	await writeIfChanged(directorySkillFile(dir), directoryBody(merged, dir));
	return index;
}

/**
 * Re-reads the index, merges, then writes `index.json`, every `domains/<id>.md` and the directory skill.
 * Project-scope entries stay out of the shared global index; when `options.cwd` is given, they are
 * persisted into a project-isolated subdirectory so that project's capability-directory reflects them.
 */
export async function persistIndex(
	indexDir: string,
	entries: readonly IndexedEntry[],
	options?: { readonly cwd?: string },
): Promise<{ index: CapabilityIndex; change: IndexChange }> {
	const existing = await readIndex(indexDir);
	const previous = existing?.entries ?? [];
	const merged = mergeEntries(
		entries.filter((entry) => entry.scope !== "project"),
		previous,
	);
	const index = await writeIndexBundle(indexDir, merged, existing);
	const projectEntries = entries.filter((entry) => entry.scope === "project");
	if (options?.cwd) {
		const projDir = projectIndexDir(indexDir, options.cwd);
		if (projectEntries.length > 0) {
			const projExisting = await readIndex(projDir);
			const projMerged = mergeEntries(entries, projExisting?.entries ?? []);
			await writeIndexBundle(projDir, projMerged, projExisting);
		} else {
			await rm(projDir, { recursive: true, force: true });
		}
	}
	return { index, change: diff(merged, previous) };
}
