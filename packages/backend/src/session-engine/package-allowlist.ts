import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES, npmPackageName } from "@drone/shared";
import type { ExtensionFactory, LoadSkillsResult } from "@earendil-works/pi-coding-agent";
import { isInternalDroneScope } from "../packages/first-party-releases";
import { DefaultPackageManager, type LoadExtensionsResult, loadSkills, type SettingsManager } from "./sdk";

/** 被跳过的扩展：给 SDK 一个什么都不注册的扩展，让它不运行 */
const BLOCKED_EXTENSION = (): void => undefined;

/**
 * 用户装的第三方 Pi 包（npm / git / 本地源），bot 定义的 `extensions:` 名单只管这些。
 * 名单里按包名（package.json 的 name，npm 源没读到时取源里的包名）或 listConfiguredPackages 的 source 认包。
 */
export interface ThirdPartyPackage {
	source: string;
	scope: "user" | "project";
	/** 安装目录（本地单文件源就是那个文件）。 */
	root: string;
	name?: string;
}

type PathFactory = (path: string) => Promise<ExtensionFactory | string | undefined>;
type ExtensionsOverride = (base: LoadExtensionsResult) => LoadExtensionsResult;

export function insidePath(root: string, path: string): boolean {
	const part = relative(resolve(root), resolve(path));
	return part === "" || (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`));
}

function manifestOf(root: string): Record<string, unknown> | undefined {
	const path = join(root, "package.json");
	if (!existsSync(path)) return undefined;
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

/** 宿主内置与第一方插件（与 git / 本地安装拒收的身份相同）：`@gyoungwe/*`、内置包名、带 `drone` 声明或 plugin.manifest.json。 */
function isHostPackage(
	root: string,
	name: string | undefined,
	manifest: Record<string, unknown> | undefined,
) {
	if (name && (isInternalDroneScope(name) || DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES.includes(name))) return true;
	return manifest?.drone !== undefined || existsSync(join(root, "plugin.manifest.json"));
}

/** 设置里配置的第三方 Pi 包；项目级的只在项目受信任时算。 */
export function thirdPartyPackages(
	cwd: string,
	agentDir: string,
	settings: SettingsManager,
): ThirdPartyPackage[] {
	const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager: settings });
	const trusted = settings.isProjectTrusted();
	return manager.listConfiguredPackages().flatMap((pkg) => {
		const root = pkg.installedPath ?? manager.getInstalledPath(pkg.source, pkg.scope);
		if (!root || (pkg.scope === "project" && !trusted)) return [];
		const manifest = manifestOf(root);
		const name = typeof manifest?.name === "string" ? manifest.name : npmPackageName(pkg.source);
		if (isHostPackage(root, name, manifest)) return [];
		return [{ source: pkg.source, scope: pkg.scope, root, ...(name ? { name } : {}) }];
	});
}

export function isListedPackage(pkg: ThirdPartyPackage, allow: readonly string[]): boolean {
	return allow.includes(pkg.source) || (pkg.name !== undefined && allow.includes(pkg.name));
}

/** 子会话：名单里第三方包的安装目录（作为额外扩展源交给子会话的资源加载器）。 */
export function listedPackageRoots(
	packages: readonly ThirdPartyPackage[],
	allow: readonly string[],
): string[] {
	return packages.filter((pkg) => isListedPackage(pkg, allow)).map((pkg) => pkg.root);
}

type SkillsOverride = (base: LoadSkillsResult) => LoadSkillsResult;
type PackageLoaderBase = { extensionFactoryForPath?: PathFactory; extensionsOverride?: ExtensionsOverride };

const realOrSelf = (path: string) => (existsSync(path) ? realpathSync(path) : path);

/** Folders Pi auto-discovers extensions in. */
const autoExtensionDirs = (cwd: string, agentDir: string) => [
	join(agentDir, "extensions"),
	join(cwd, ".pi", "extensions"),
];

/**
 * An auto-discovered entry whose real file sits in a host package: a symlinked single file, the
 * `extensions/` folder itself as a package, or a host package nested in a wrapper. The nearest
 * package.json (or plugin.manifest.json) decides; a plain file never looks above its `extensions/`.
 */
function isDiscoveredHostEntry(autoDirs: readonly string[], path: string): boolean {
	const dir = autoDirs.find((candidate) => insidePath(candidate, path));
	if (!dir || !existsSync(path)) return false;
	const real = realpathSync(path);
	const stop = insidePath(realOrSelf(dir), real) ? realOrSelf(dir) : undefined;
	for (let at = dirname(real); ; at = dirname(at)) {
		if (existsSync(join(at, "package.json")) || existsSync(join(at, "plugin.manifest.json"))) {
			const manifest = manifestOf(at);
			return isHostPackage(at, typeof manifest?.name === "string" ? manifest.name : undefined, manifest);
		}
		if (at === stop || dirname(at) === at) return false;
	}
}

/** Package folders Pi auto-discovers in `<agentDir>/extensions/` and `<cwd>/.pi/extensions/`. */
function discoveredHostPackageRoots(cwd: string, agentDir: string): string[] {
	return autoExtensionDirs(cwd, agentDir).flatMap((dir) =>
		existsSync(dir)
			? readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
					const root = join(dir, entry.name);
					if (!entry.isDirectory() && !entry.isSymbolicLink()) return [];
					const manifest = manifestOf(root);
					const name = typeof manifest?.name === "string" ? manifest.name : undefined;
					return manifest && isHostPackage(root, name, manifest) ? [root] : [];
				})
			: [],
	);
}

/**
 * User or project copies of host packages (`@gyoungwe/*`, built-in names), configured in settings or
 * dropped into an auto-discovered `extensions/` folder: the App's bundled version wins.
 */
export function shadowedHostPackageRoots(cwd: string, agentDir: string, settings: SettingsManager): string[] {
	const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager: settings });
	const configured = manager.listConfiguredPackages().flatMap((pkg) => {
		const root = pkg.installedPath ?? manager.getInstalledPath(pkg.source, pkg.scope);
		if (!root) return [];
		const manifest = manifestOf(root);
		const name = typeof manifest?.name === "string" ? manifest.name : npmPackageName(pkg.source);
		return isHostPackage(root, name, manifest) ? [root] : [];
	});
	return [...configured, ...discoveredHostPackageRoots(cwd, agentDir)];
}

/**
 * Main session (T762, no isolation): every user/project package, `extensions/*.ts` and skill loads
 * as in plain Pi, except user/project copies of host packages. Their extensions never run and their
 * skills are dropped; bundled skills a copy pushed out by name come back.
 */
export function bundledWinsOptions(
	scope: { cwd: string; agentDir: string; settingsManager: SettingsManager },
	bundledSkillDirs: readonly string[],
	base: PackageLoaderBase,
): Required<PackageLoaderBase> & { skillsOverride: SkillsOverride } {
	const { cwd, agentDir, settingsManager } = scope;
	const shadowed = () => shadowedHostPackageRoots(cwd, agentDir, settingsManager);
	const inside = (roots: readonly string[], path: string | undefined) =>
		path !== undefined && roots.some((root) => insidePath(root, path));
	const autoDirs = autoExtensionDirs(cwd, agentDir);
	const blocked = (roots: readonly string[], path: string) =>
		inside(roots, path) || isDiscoveredHostEntry(autoDirs, path);
	const { extensionFactoryForPath: factory, extensionsOverride: override } = base;
	return {
		extensionFactoryForPath: async (path) =>
			blocked(shadowed(), path) ? BLOCKED_EXTENSION : factory?.(path),
		extensionsOverride: (result) => {
			const next = override ? override(result) : result;
			const roots = shadowed();
			return { ...next, extensions: next.extensions.filter((extension) => !blocked(roots, extension.path)) };
		},
		skillsOverride: (result) => {
			const roots = shadowed();
			if (!roots.length) return result;
			const kept = result.skills.filter((skill) => !inside(roots, skill.filePath));
			const names = new Set(kept.map((skill) => skill.name));
			const restored = loadSkills({
				cwd,
				agentDir,
				skillPaths: [...bundledSkillDirs],
				includeDefaults: false,
			});
			return {
				skills: [...kept, ...restored.skills.filter((skill) => !names.has(skill.name))],
				diagnostics: result.diagnostics.filter(
					(d) => !inside(roots, d.collision?.winnerPath) && !inside(roots, d.collision?.loserPath),
				),
			};
		},
	};
}
