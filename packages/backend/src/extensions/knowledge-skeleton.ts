import { lstat, mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import type { KnowledgeSkeletonItem, KnowledgeSkeletonResult } from "@drone/shared";

interface SkeletonSpec {
	readonly path: string;
	readonly content: string;
}

function managedBlock(heading: string, lines: readonly string[]): string {
	return [
		`# ${heading}`,
		"",
		"<!-- pi-agent:managed:start -->",
		...lines,
		"<!-- pi-agent:managed:end -->",
		"",
		"## Human review",
		"",
		"<!-- Notes written below are preserved and never overwritten by automated navigation updates. -->",
		"",
	].join("\n");
}

function deriveProjectSlug(cwd: string | undefined): string | null {
	if (!cwd) return null;
	const base = basename(cwd).trim().toLowerCase();
	const slug = base
		.replaceAll(/[^a-z0-9]+/gu, "-")
		.replaceAll(/^-+|-+$/gu, "")
		.slice(0, 64);
	return slug.length > 0 ? slug : null;
}

function buildSkeletonSpecs(cwd?: string): SkeletonSpec[] {
	const specs: SkeletonSpec[] = [
		{
			path: "Home.md",
			content: managedBlock("Knowledge Vault Home", [
				"- [[Wiki/Index]] — Concept & method wiki pages",
				"- [[Library/Index]] — Literature notes & reading excerpts",
				"- [[Inbox/Index]] — Incoming notes awaiting curation",
			]),
		},
		{
			path: "Wiki/Index.md",
			content: managedBlock("Wiki Index", [
				"- Curated concept, method, and protocol pages linked from primary sources.",
			]),
		},
		{
			path: "Library/Index.md",
			content: managedBlock("Library Index", [
				"- Literature summaries, PDF annotations, and citation anchors.",
			]),
		},
		{
			path: "Inbox/Index.md",
			content: managedBlock("Inbox Index", ["- Draft notes, raw excerpts, and uncategorized captures."]),
		},
	];
	const slug = deriveProjectSlug(cwd);
	if (slug) {
		specs.push({
			path: `Projects/${slug}/Context.md`,
			content: managedBlock(`Project · ${slug}`, [
				`- Project workspace context for \`${slug}\`.`,
				"- [[Home]]",
			]),
		});
	}
	return specs;
}

function isWithinRoot(realRoot: string, candidate: string, allowEqual: boolean): boolean {
	const rel = relative(realRoot, candidate);
	if (rel === "") return allowEqual;
	return !rel.startsWith("..") && !isAbsolute(rel);
}

function resolveInsideVault(vaultRoot: string, relPath: string): string {
	const target = resolve(vaultRoot, relPath);
	if (!isWithinRoot(vaultRoot, target, false)) {
		throw new Error(`Skeleton path escapes Vault root: ${relPath}`);
	}
	return target;
}

async function assertRealPathInsideVault(
	realRoot: string,
	pathToCheck: string,
	relPath: string,
): Promise<void> {
	const resolved = await realpath(pathToCheck);
	if (!isWithinRoot(realRoot, resolved, true)) {
		throw new Error(`Skeleton path resolves outside Vault root via symlink: ${relPath}`);
	}
}

async function lstatOrNull(filePath: string) {
	try {
		return await lstat(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
		throw error;
	}
}

async function inspectTarget(
	realRoot: string,
	relPath: string,
): Promise<{ target: string; exists: boolean }> {
	const target = resolveInsideVault(realRoot, relPath);
	const segments = relPath.split("/");
	let cursor = realRoot;
	for (let i = 0; i < segments.length - 1; i += 1) {
		cursor = resolve(cursor, segments[i] as string);
		const entry = await lstatOrNull(cursor);
		if (!entry) break;
		if (entry.isSymbolicLink()) await assertRealPathInsideVault(realRoot, cursor, relPath);
		else if (!entry.isDirectory()) throw new Error(`Skeleton parent is not a directory: ${relPath}`);
	}
	const targetStat = await lstatOrNull(target);
	if (!targetStat) return { target, exists: false };
	if (targetStat.isSymbolicLink()) {
		try {
			await assertRealPathInsideVault(realRoot, target, relPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
		}
	}
	return { target, exists: true };
}

async function writeSkeletonCreateOnly(
	realRoot: string,
	target: string,
	spec: SkeletonSpec,
): Promise<KnowledgeSkeletonItem> {
	await mkdir(dirname(target), { recursive: true });
	await assertRealPathInsideVault(realRoot, dirname(target), spec.path);
	try {
		await writeFile(target, spec.content, { encoding: "utf-8", flag: "wx" });
		return { path: spec.path, status: "created", previewContent: spec.content };
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
			return { path: spec.path, status: "kept", previewContent: spec.content };
		}
		throw error;
	}
}

/**
 * Preview (`dryRun: true`) or Create-Only initialize (`dryRun: false`, `flag: "wx"`) standard
 * navigation index files inside an existing Vault without ever overwriting user files.
 */
export async function initKnowledgeSkeleton(options: {
	vaultRoot: string;
	cwd?: string;
	dryRun: boolean;
}): Promise<KnowledgeSkeletonResult> {
	const rawRoot = options.vaultRoot.trim();
	if (!rawRoot || rawRoot.includes("\0") || !isAbsolute(rawRoot)) {
		throw new Error("Vault root must be an absolute directory path");
	}
	const vaultRoot = await realpath(resolve(rawRoot));
	const info = await stat(vaultRoot);
	if (!info.isDirectory()) {
		throw new Error("Vault root must be an existing directory");
	}

	const specs = buildSkeletonSpecs(options.cwd);
	// Validate every target before writing anything so a symlink escape fails closed without partial writes.
	const inspected = await Promise.all(
		specs.map(async (spec) => ({ spec, ...(await inspectTarget(vaultRoot, spec.path)) })),
	);
	const items: KnowledgeSkeletonItem[] = [];
	let createdCount = 0;
	let keptCount = 0;

	for (const { spec, target, exists } of inspected) {
		if (options.dryRun) {
			if (exists) keptCount += 1;
			else createdCount += 1;
			items.push({
				path: spec.path,
				status: exists ? "exists" : "will-create",
				previewContent: spec.content,
			});
			continue;
		}
		if (exists) {
			keptCount += 1;
			items.push({ path: spec.path, status: "kept", previewContent: spec.content });
			continue;
		}
		const item = await writeSkeletonCreateOnly(vaultRoot, target, spec);
		if (item.status === "created") createdCount += 1;
		else keptCount += 1;
		items.push(item);
	}

	return {
		vaultRoot,
		dryRun: options.dryRun,
		items,
		createdCount,
		keptCount,
	};
}
