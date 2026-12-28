import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import {
	buildBuiltinPackManifest,
	type DronePluginManifest,
	getSciencePack,
	materializeBuiltinPackFiles,
	parsePluginManifestFromTree,
	readSafeSourceTree,
	type SafeSourceFile,
	type ScienceArchiveFetcher,
	type ScienceSkillFetcher,
	validateSourceTreeEntries,
} from "../../plugins";
import { type NshHostContext, NshHostError } from "../types";
import {
	assertNoSymlinkAncestors,
	assertNotProtectedDir,
	isPrototypeKey,
	isWithinDirectory,
} from "./settings-guards";
import { fetchRemoteSkillBundle } from "./skills-fetch";
import { isProtectedRoot } from "./workspace";

export interface ResolvePluginSourceDeps {
	readonly sciencePackFetcher?: ScienceSkillFetcher;
	readonly scienceArchiveFetcher?: ScienceArchiveFetcher;
}

export interface ResolvePluginSourceOptions {
	readonly allowOfflineDegrade?: boolean;
}

const GITHUB_OWNER_REPO_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u;
const GITHUB_OWNER_REPO_REF_RE = /^[^/\s@]+\/[^/\s@]+@/u;
const GITHUB_REPO_ROOT_URL_RE =
	/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/iu;

const ENCODED_PATH_ESCAPE_RE = /%2e%2e|%2e\.|\.%2e|%2f|%5c|%00/iu;

function isSafeRepoSegment(seg: string): boolean {
	return Boolean(seg && seg !== "." && seg !== ".." && !seg.includes("..") && !isPrototypeKey(seg));
}

function sanitizeSubPackagePath(raw: string | undefined): string | undefined {
	if (raw !== undefined && hasControlChar(raw, { includeLineSeparators: true })) {
		throw new NshHostError("INVALID_ARGS", "subPackage contains control characters");
	}
	const cleaned = (raw ?? "")
		.trim()
		.replaceAll("\\", "/")
		.replaceAll(/^\/+|\/+$/gu, "");
	if (!cleaned || cleaned === ".") return undefined;
	if (
		ENCODED_PATH_ESCAPE_RE.test(cleaned) ||
		cleaned.split("/").some((seg) => !seg || seg === "." || seg === ".." || isPrototypeKey(seg))
	) {
		throw new NshHostError("INVALID_ARGS", `Invalid subPackage path: ${raw}`);
	}
	return cleaned;
}

/**
 * Normalizes `owner/repo` shorthand (and optional `subPackage`) into a fetchable GitHub HTTPS URL.
 * Returns `null` when the input is not a remote source (i.e. local filesystem path).
 */
export function normalizeRemotePluginSource(source: string, subPackage?: string): string | null {
	if (hasControlChar(source, { includeLineSeparators: true })) {
		throw new NshHostError("INVALID_ARGS", "Plugin source contains control characters");
	}
	const trimmed = source.trim();
	const sub = sanitizeSubPackagePath(subPackage);
	const ownerRepoMatch = GITHUB_OWNER_REPO_RE.exec(trimmed);
	if (ownerRepoMatch) {
		const owner = ownerRepoMatch[1] ?? "";
		const repo = ownerRepoMatch[2] ?? "";
		if (!isSafeRepoSegment(owner) || !isSafeRepoSegment(repo)) {
			throw new NshHostError("INVALID_ARGS", `Invalid GitHub owner/repo source: ${trimmed}`);
		}
		const base = `https://github.com/${owner}/${repo}`;
		return sub ? `${base}/tree/HEAD/${sub}` : base;
	}
	if (GITHUB_OWNER_REPO_REF_RE.test(trimmed)) {
		return trimmed;
	}
	if (/^https?:\/\//iu.test(trimmed)) {
		if (sub && GITHUB_REPO_ROOT_URL_RE.test(trimmed)) {
			const base = trimmed.replace(/\.git\/?$/iu, "").replace(/\/+$/u, "");
			return `${base}/tree/HEAD/${sub}`;
		}
		return trimmed;
	}
	return null;
}

export function expandUserHomePath(rawPath: string): string {
	const trimmed = rawPath.trim();
	if (trimmed === "~") return homedir();
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return join(homedir(), trimmed.slice(2));
	}
	return trimmed;
}

async function resolveSafeLocalPluginDir(rawPath: string, agentDir: string): Promise<string> {
	if (hasControlChar(rawPath, { includeLineSeparators: true })) {
		throw new NshHostError("INVALID_PATH", "Plugin path contains invalid control characters");
	}
	const expanded = expandUserHomePath(rawPath);
	if (!isAbsolute(expanded)) {
		throw new NshHostError(
			"INVALID_PATH",
			`Local plugin path must be absolute (or use owner/repo for GitHub): ${rawPath}`,
		);
	}
	const resolvedPath = resolve(expanded);
	await assertNoSymlinkAncestors(resolvedPath);
	const st = await lstat(resolvedPath).catch(() => null);
	if (!st || st.isSymbolicLink() || !st.isDirectory()) {
		throw new NshHostError("INVALID_PATH", `Plugin directory does not exist or is unsafe: ${rawPath}`);
	}
	const realRoot = await realpath(resolvedPath);
	assertNotProtectedDir(realRoot);
	if (isProtectedRoot(realRoot)) {
		throw new NshHostError("INVALID_PATH", "Protected directory cannot be used as plugin source");
	}
	const realAgentDir = await realpath(resolve(agentDir)).catch(() => resolve(agentDir));
	if (isWithinDirectory(realRoot, realAgentDir) || isWithinDirectory(realAgentDir, realRoot)) {
		throw new NshHostError("INVALID_PATH", "Pi agent directory cannot be used as plugin source");
	}
	return realRoot;
}

export async function resolvePluginSource(
	ctx: NshHostContext,
	source: string,
	subPackage?: string,
	deps: ResolvePluginSourceDeps = {},
	options: ResolvePluginSourceOptions = {},
): Promise<{ readonly manifest: DronePluginManifest; readonly files: readonly SafeSourceFile[] }> {
	const trimmed = source.trim();
	if (!trimmed) throw new NshHostError("INVALID_ARGS", "Plugin source is required");

	const builtinPack = getSciencePack(trimmed);
	if (builtinPack) {
		const materialized = await materializeBuiltinPackFiles(ctx.agentDir, builtinPack, {
			fetcher: deps.sciencePackFetcher,
			archiveFetcher: deps.scienceArchiveFetcher,
			allowOfflineDegrade: options.allowOfflineDegrade ?? false,
		});
		const manifest = buildBuiltinPackManifest(builtinPack);
		const risks = materialized.degradedReason
			? [
					...manifest.risks,
					{
						severity: "warn" as const,
						code: "SCIENCE_SKILLS_OFFLINE",
						message: materialized.degradedReason,
					},
				]
			: manifest.risks;
		return { manifest: { ...manifest, risks }, files: materialized.files };
	}

	const remoteUrl = normalizeRemotePluginSource(trimmed, subPackage);
	if (remoteUrl) {
		const bundle = await fetchRemoteSkillBundle(remoteUrl);
		const files = validateSourceTreeEntries(
			bundle.files.map((f) => ({ relativePath: f.relativePath, content: f.content })),
		);
		const sourceKey = bundle.sourceRepo
			? `github:${bundle.sourceRepo}${bundle.subdirPath && bundle.subdirPath !== "." ? `/${bundle.subdirPath}` : ""}`
			: `remote:${bundle.sourceUrl}`;
		return {
			manifest: parsePluginManifestFromTree({ sourceKind: "github", sourceKey, files, subPackage }),
			files,
		};
	}

	const realRoot = await resolveSafeLocalPluginDir(trimmed, ctx.agentDir);
	const files = await readSafeSourceTree(realRoot);
	return {
		manifest: parsePluginManifestFromTree({
			sourceKind: "local_dir",
			sourceKey: `local:${realRoot}`,
			files,
			subPackage,
		}),
		files,
	};
}
