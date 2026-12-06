import { mkdir, stat, writeFile } from "node:fs/promises";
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

function resolveInsideVault(vaultRoot: string, relPath: string): string {
	const target = resolve(vaultRoot, relPath);
	const rel = relative(vaultRoot, target);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(`Skeleton path escapes Vault root: ${relPath}`);
	}
	return target;
}

async function pathExists(filePath: string): Promise<boolean> {
	try {
		await stat(filePath);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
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
	const vaultRoot = resolve(rawRoot);
	const info = await stat(vaultRoot);
	if (!info.isDirectory()) {
		throw new Error("Vault root must be an existing directory");
	}

	const specs = buildSkeletonSpecs(options.cwd);
	const items: KnowledgeSkeletonItem[] = [];
	let createdCount = 0;
	let keptCount = 0;

	for (const spec of specs) {
		const target = resolveInsideVault(vaultRoot, spec.path);
		const exists = await pathExists(target);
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
		await mkdir(dirname(target), { recursive: true });
		try {
			await writeFile(target, spec.content, { encoding: "utf-8", flag: "wx" });
			createdCount += 1;
			items.push({ path: spec.path, status: "created", previewContent: spec.content });
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "EEXIST") {
				keptCount += 1;
				items.push({ path: spec.path, status: "kept", previewContent: spec.content });
			} else {
				throw error;
			}
		}
	}

	return {
		vaultRoot,
		dryRun: options.dryRun,
		items,
		createdCount,
		keptCount,
	};
}
