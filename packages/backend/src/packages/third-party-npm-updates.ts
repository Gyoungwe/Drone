import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
	type ConfiguredPackageInfo,
	compareVersions,
	DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES,
	isPackageName,
	isPackageVersion,
	npmPackageName,
	type PackageLifecycleReceipt,
	type ThirdPartyNpmUpdateInfo,
	type ThirdPartyNpmUpdateResult,
} from "@drone/shared";
import { BUNDLED_EXTENSIONS } from "../extensions/bundled";
import type { PackageManager, PackageManagerFactory } from "../services/packages";
import { isFirstPartyPackageName, isInternalDroneScope } from "./first-party-releases";

const NPM_REGISTRY_ORIGIN = "https://registry.npmjs.org";
const REGISTRY_TIMEOUT_MS = 10_000;

function hasControlChars(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
}

export interface ThirdPartyNpmUpdateDeps {
	packageManagerFactory: PackageManagerFactory;
	defaultCwd?: string;
	fetchImpl?: typeof fetch;
	isBuiltinPackage?: (name: string) => boolean;
	isProjectTrusted?: (cwd: string) => boolean;
	timeoutMs?: number;
}

function isDisallowedPackage(name: string, isBuiltin?: (name: string) => boolean): boolean {
	return (
		isFirstPartyPackageName(name) ||
		isInternalDroneScope(name) ||
		DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES.includes(name) ||
		BUNDLED_EXTENSIONS.some((ext) => ext.name === name) ||
		Boolean(isBuiltin?.(name))
	);
}

const SAFE_NPM_TAG = /^[a-z0-9][a-z0-9._-]{0,63}$/iu;

/** Validate and extract a safe third-party npm package name from a Pi package source string. */
export function parseThirdPartyNpmPackageName(
	source: string,
	isBuiltin?: (name: string) => boolean,
): string | null {
	if (!source.startsWith("npm:") || hasControlChars(source)) return null;
	if (source.includes("..") || source.includes("\\") || source.includes("%")) return null;
	const name = npmPackageName(source);
	if (!name || !isPackageName(name)) return null;
	const rest = source.slice(4 + name.length);
	if (rest.length > 0) {
		if (!rest.startsWith("@")) return null;
		const spec = rest.slice(1);
		if (!spec || (!isPackageVersion(spec) && !SAFE_NPM_TAG.test(spec))) return null;
	}
	if (isDisallowedPackage(name, isBuiltin)) return null;
	return name;
}

/** Build a validated https://registry.npmjs.org/<encoded-pkg>/latest URL. */
export function buildNpmLatestUrl(packageName: string): string {
	if (hasControlChars(packageName) || packageName.includes("..") || packageName.includes("\\")) {
		throw new Error(`Invalid npm package name: ${packageName}`);
	}
	if (!isPackageName(packageName)) {
		throw new Error(`Invalid npm package name: ${packageName}`);
	}
	const encoded = packageName.replace("/", "%2F");
	const url = new URL(`${NPM_REGISTRY_ORIGIN}/${encoded}/latest`);
	if (url.origin !== NPM_REGISTRY_ORIGIN) {
		throw new Error(`Refusing non-registry URL for ${packageName}`);
	}
	return url.toString();
}

function pinnedVersionFromSource(source: string, packageName: string): string | null {
	const prefix = `npm:${packageName}@`;
	if (!source.startsWith(prefix)) return null;
	const candidate = source.slice(prefix.length).trim();
	return isPackageVersion(candidate) ? candidate : null;
}

function readInstalledVersion(
	manager: PackageManager,
	source: string,
	scope: "user" | "project",
	packageName: string,
): string | null {
	const installedPath = manager.getInstalledPath?.(source, scope);
	if (installedPath) {
		try {
			const raw = readFileSync(join(installedPath, "package.json"), "utf8");
			const parsed = JSON.parse(raw) as { version?: unknown };
			if (typeof parsed.version === "string" && parsed.version.length > 0) return parsed.version;
		} catch {
			// Fall back to pinned version in source when package.json cannot be read.
		}
	}
	return pinnedVersionFromSource(source, packageName);
}

function resolveTrustedProjectCwd(
	cwd: string | undefined,
	defaultCwd: string | undefined,
	isProjectTrusted?: (dir: string) => boolean,
): string {
	const raw = cwd ?? defaultCwd;
	if (!raw || hasControlChars(raw) || !isAbsolute(raw)) {
		throw Object.assign(new Error("Project-scoped package update requires an absolute project directory"), {
			code: "invalid-source",
		});
	}
	let canonical: string;
	try {
		canonical = realpathSync(resolve(raw));
	} catch {
		throw Object.assign(new Error(`Project directory does not exist: ${raw}`), {
			code: "invalid-source",
		});
	}
	if (!statSync(canonical).isDirectory()) {
		throw Object.assign(new Error(`Project path is not a directory: ${canonical}`), {
			code: "invalid-source",
		});
	}
	if (isProjectTrusted && !isProjectTrusted(canonical)) {
		throw Object.assign(new Error(`Project directory is not trusted: ${canonical}`), {
			code: "unavailable",
		});
	}
	return canonical;
}

async function queryLatestNpmVersion(
	packageName: string,
	fetchImpl: typeof fetch,
	timeoutMs: number,
): Promise<{ latestVersion: string | null; error?: string }> {
	const url = buildNpmLatestUrl(packageName);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetchImpl(url, {
			signal: controller.signal,
			redirect: "error",
			headers: { accept: "application/json" },
		});
		if (response.url) {
			let finalOrigin: string;
			try {
				finalOrigin = new URL(response.url).origin;
			} catch {
				return { latestVersion: null, error: "Invalid npm registry response URL" };
			}
			if (finalOrigin !== NPM_REGISTRY_ORIGIN) {
				return { latestVersion: null, error: "Unexpected redirect origin from npm registry" };
			}
		}
		if (!response.ok) {
			return { latestVersion: null, error: `npm registry HTTP ${response.status}` };
		}
		const body = (await response.json()) as { version?: unknown };
		if (typeof body.version !== "string" || body.version.trim().length === 0) {
			return { latestVersion: null, error: "Invalid npm registry response" };
		}
		return { latestVersion: body.version.trim() };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { latestVersion: null, error: message };
	} finally {
		clearTimeout(timer);
	}
}

function isProjectScopeAllowedForCheck(
	targetCwd: string,
	isProjectTrusted?: (dir: string) => boolean,
): boolean {
	if (!isProjectTrusted) return true;
	try {
		const canonical = realpathSync(resolve(targetCwd));
		return statSync(canonical).isDirectory() && isProjectTrusted(canonical);
	} catch {
		return false;
	}
}

function isNewerVersion(latestVersion: string | null, currentVersion: string | null): boolean {
	if (!latestVersion || currentVersion === null) return false;
	if (isPackageVersion(latestVersion) && isPackageVersion(currentVersion)) {
		return compareVersions(latestVersion, currentVersion) > 0;
	}
	return latestVersion !== currentVersion;
}

export async function checkThirdPartyNpmUpdates(
	deps: ThirdPartyNpmUpdateDeps,
	cwd?: string,
): Promise<ThirdPartyNpmUpdateInfo[]> {
	const targetCwd =
		cwd && isAbsolute(cwd) && !hasControlChars(cwd) ? resolve(cwd) : (deps.defaultCwd ?? process.cwd());
	const manager = deps.packageManagerFactory(targetCwd);
	await manager.refresh?.();
	const configured = manager.listConfiguredPackages();
	const fetchImpl = deps.fetchImpl ?? fetch;
	const timeoutMs = deps.timeoutMs ?? REGISTRY_TIMEOUT_MS;
	const projectAllowed = isProjectScopeAllowedForCheck(targetCwd, deps.isProjectTrusted);

	const candidates: Array<{ pkg: ConfiguredPackageInfo; packageName: string }> = [];
	for (const pkg of configured) {
		if (pkg.scope === "project" && !projectAllowed) continue;
		const packageName = parseThirdPartyNpmPackageName(pkg.source, deps.isBuiltinPackage);
		if (packageName) candidates.push({ pkg, packageName });
	}

	return Promise.all(
		candidates.map(async ({ pkg, packageName }) => {
			const currentVersion = readInstalledVersion(manager, pkg.source, pkg.scope, packageName);
			const { latestVersion, error } = await queryLatestNpmVersion(packageName, fetchImpl, timeoutMs);
			const updateAvailable = isNewerVersion(latestVersion, currentVersion);
			return {
				source: pkg.source,
				packageName,
				scope: pkg.scope,
				currentVersion,
				latestVersion,
				updateAvailable,
				...(error ? { error } : {}),
			};
		}),
	);
}

async function applyThirdPartyUpdate(
	manager: PackageManager,
	source: string,
	scope: "user" | "project",
	packageName: string,
	previousVersion: string | undefined,
): Promise<string> {
	const unpinnedSource = `npm:${packageName}`;
	const local = scope === "project";
	if (source !== unpinnedSource) {
		// Pi's DefaultPackageManager.installAndPersist replaces matching-identity entries in settings.json
		// in place; calling removeAndPersist afterwards would uninstall the package from disk.
		await manager.installAndPersist(unpinnedSource, { local });
		return unpinnedSource;
	}
	if (manager.update) {
		await manager.update(source);
		const afterUpdate = readInstalledVersion(manager, source, scope, packageName);
		if (previousVersion && afterUpdate === previousVersion) {
			await manager.installAndPersist(unpinnedSource, { local });
		}
		return unpinnedSource;
	}
	await manager.installAndPersist(unpinnedSource, { local });
	return unpinnedSource;
}

export async function updateThirdPartyNpmPackage(
	deps: ThirdPartyNpmUpdateDeps,
	source: string,
	scope: "user" | "project",
	cwd?: string,
): Promise<ThirdPartyNpmUpdateResult> {
	const packageName = parseThirdPartyNpmPackageName(source, deps.isBuiltinPackage);
	if (!packageName) {
		const rawName = npmPackageName(source);
		const builtin = Boolean(rawName && isDisallowedPackage(rawName, deps.isBuiltinPackage));
		throw Object.assign(
			new Error(
				builtin
					? `First-party or built-in package cannot be updated in place: ${rawName}`
					: `Only installed third-party npm packages can be updated in place: ${source}`,
			),
			{ code: builtin ? "builtin" : "invalid-source" },
		);
	}
	const targetCwd =
		scope === "project"
			? resolveTrustedProjectCwd(cwd, deps.defaultCwd, deps.isProjectTrusted)
			: (deps.defaultCwd ?? process.cwd());
	const manager = deps.packageManagerFactory(targetCwd);
	await manager.refresh?.();
	const matched = manager
		.listConfiguredPackages()
		.find((pkg) => pkg.source === source && pkg.scope === scope);
	if (!matched) {
		throw Object.assign(new Error(`Package is not installed in ${scope} scope: ${source}`), {
			code: "not-installed",
		});
	}
	const previousVersion = readInstalledVersion(manager, source, scope, packageName) ?? undefined;
	const unpinnedSource = await applyThirdPartyUpdate(manager, source, scope, packageName, previousVersion);
	await manager.refresh?.();
	const configured = manager.listConfiguredPackages().map(({ source: s, scope: sc }) => ({
		source: s,
		scope: sc,
	}));
	const nextSource = configured.some((pkg) => pkg.source === unpinnedSource && pkg.scope === scope)
		? unpinnedSource
		: source;
	const version = readInstalledVersion(manager, nextSource, scope, packageName) ?? undefined;
	const receipt: PackageLifecycleReceipt = {
		operation: "update",
		packageName,
		source: nextSource,
		scope,
		status: "succeeded",
		effect: "current-session",
		...(previousVersion ? { previousVersion } : {}),
		...(version ? { version } : {}),
		events: [{ type: "enabled", at: Date.now() }],
	};
	return {
		receipt,
		...(previousVersion ? { previousVersion } : {}),
		...(version ? { version } : {}),
		configured,
	};
}
