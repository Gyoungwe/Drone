import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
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
import { assertNoSymlinkAncestors, assertNotProtectedDir } from "./settings-guards";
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

function sanitizeSubPackagePath(raw: string | undefined): string | undefined {
	const cleaned = (raw ?? "")
		.trim()
		.replaceAll("\\", "/")
		.replace(/^\/+|\/+$/gu, "");
	if (!cleaned || cleaned === ".") return undefined;
	if (cleaned.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
		throw new NshHostError("INVALID_ARGS", `Invalid subPackage path: ${raw}`);
	}
	return cleaned;
}

/**
 * Normalizes `owner/repo` shorthand (and optional `subPackage`) into a fetchable GitHub HTTPS URL.
 * Returns `null` when the input is not a remote source (i.e. local filesystem path).
 */
export function normalizeRemotePluginSource(source: string, subPackage?: string): string | null {
	const trimmed = source.trim();
	const sub = sanitizeSubPackagePath(subPackage);
	if (GITHUB_OWNER_REPO_RE.test(trimmed)) {
		const base = `https://github.com/${trimmed}`;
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

async function resolveSafeLocalPluginDir(rawPath: string): Promise<string> {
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

	const realRoot = await resolveSafeLocalPluginDir(trimmed);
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
