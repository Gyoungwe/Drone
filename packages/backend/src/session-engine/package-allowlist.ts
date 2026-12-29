import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES, npmPackageName } from "@drone/shared";
import type { ExtensionFactory, LoadSkillsResult } from "@earendil-works/pi-coding-agent";
import { isInternalDroneScope } from "../packages/first-party-releases";
import { stabilizeHotSlotSkillsResult } from "./hot-slot-skill-path";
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

function isListedPackage(pkg: ThirdPartyPackage, allow: readonly string[]): boolean {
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
	return nearestIsHostPackage(real, insidePath(realOrSelf(dir), real) ? realOrSelf(dir) : undefined);
}

/** Whether the nearest package.json (or plugin.manifest.json) at or above `real`'s folder is a host package. */
function nearestIsHostPackage(real: string, stop: string | undefined): boolean {
	for (let at = dirname(real); ; at = dirname(at)) {
		if (existsSync(join(at, "package.json")) || existsSync(join(at, "plugin.manifest.json"))) {
			const manifest = manifestOf(at);
			return isHostPackage(at, typeof manifest?.name === "string" ? manifest.name : undefined, manifest);
		}
		if (at === stop || dirname(at) === at) return false;
	}
}

/** Plain paths in settings' top-level `extensions`: the user's resolve from agentDir, the project's from `<cwd>/.pi`. */
function configuredExtensionPaths(scope: {
	cwd: string;
	agentDir: string;
	settingsManager: SettingsManager;
}) {
	const plain = (entries: unknown, base: string) =>
		(Array.isArray(entries) ? entries : []).flatMap((raw) => {
			const entry = typeof raw === "string" ? raw.trim() : "";
			if (!entry || /^[!+-]|[*?[]/u.test(entry)) return [];
			return [entry.startsWith("~") ? join(homedir(), entry.slice(1)) : resolve(base, entry)];
		});
	return [
		...plain(scope.settingsManager.getGlobalSettings().extensions, scope.agentDir),
		...plain(scope.settingsManager.getProjectSettings().extensions, join(scope.cwd, ".pi")),
	];
}

/**
 * An extension loaded from a path written in settings' top-level `extensions` that is a host package copy:
 * a configured folder is its own boundary, a configured file looks up to its nearest package.json. The
 * App's own bundled roots never count.
 */
function isConfiguredHostEntry(configured: readonly string[], bundledRoots: readonly string[], path: string) {
	const entry = configured.find((candidate) => insidePath(candidate, path));
	if (!entry || !existsSync(path)) return false;
	const real = realpathSync(path);
	if (bundledRoots.some((root) => insidePath(root, real))) return false;
	const top = realOrSelf(entry);
	return nearestIsHostPackage(real, statSync(top).isDirectory() && insidePath(top, real) ? top : undefined);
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
function shadowedHostPackageRoots(
	cwd: string,
	agentDir: string,
	settings: SettingsManager,
	optionalRoot?: string,
): string[] {
	const manager = new DefaultPackageManager({ cwd, agentDir, settingsManager: settings });
	const configured = manager.listConfiguredPackages().flatMap((pkg) => {
		const root = pkg.installedPath ?? manager.getInstalledPath(pkg.source, pkg.scope);
		if (!root) return [];
		const manifest = manifestOf(root);
		const name = typeof manifest?.name === "string" ? manifest.name : npmPackageName(pkg.source);
		if (
			optionalRoot &&
			root === optionalRoot &&
			pkg.scope === "user" &&
			pkg.source === "npm:@gyoungwe/pi-fastbrain" &&
			manifest?.name === "@gyoungwe/pi-fastbrain" &&
			realpathSync(root) === join(realpathSync(agentDir), "npm/node_modules/@gyoungwe/pi-fastbrain")
		)
			return [];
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
	bundled: { skillDirs: readonly string[]; roots: readonly string[] },
	base: PackageLoaderBase,
): Required<PackageLoaderBase> & { skillsOverride: SkillsOverride } {
	const { cwd, agentDir, settingsManager } = scope;
	const bundledSkillDirs = bundled.skillDirs;
	const classifier = join(agentDir, "npm/node_modules/@gyoungwe/pi-fastbrain");
	const hasBundled = bundled.roots.some((root) => manifestOf(root)?.name === "@gyoungwe/pi-fastbrain");
	const shadowed = (path?: string) => {
		const optionalRoot =
			path &&
			!hasBundled &&
			insidePath(classifier, path) &&
			existsSync(path) &&
			insidePath(realOrSelf(classifier), realpathSync(path))
				? classifier
				: undefined;
		return shadowedHostPackageRoots(cwd, agentDir, settingsManager, optionalRoot);
	};
	const inside = (roots: readonly string[], path: string | undefined) =>
		path !== undefined && roots.some((root) => insidePath(root, path));
	const autoDirs = autoExtensionDirs(cwd, agentDir);
	const blocked = (roots: readonly string[], path: string) =>
		inside(roots, path) ||
		isDiscoveredHostEntry(autoDirs, path) ||
		isConfiguredHostEntry(configuredExtensionPaths(scope), bundled.roots, path);
	const { extensionFactoryForPath: factory, extensionsOverride: override } = base;
	return {
		extensionFactoryForPath: async (path) =>
			blocked(shadowed(path), path) ? BLOCKED_EXTENSION : factory?.(path),
		extensionsOverride: (result) => {
			const next = override ? override(result) : result;
			return {
				...next,
				extensions: next.extensions.filter((extension) => !blocked(shadowed(extension.path), extension.path)),
			};
		},
		skillsOverride: (result) => {
			const roots = shadowed();
			if (!roots.length) return stabilizeHotSlotSkillsResult(result);
			const kept = result.skills.filter((skill) => !inside(roots, skill.filePath));
			const names = new Set(kept.map((skill) => skill.name));
			const restored = loadSkills({
				cwd,
				agentDir,
				skillPaths: [...bundledSkillDirs],
				includeDefaults: false,
			});
			return stabilizeHotSlotSkillsResult({
				skills: [...kept, ...restored.skills.filter((skill) => !names.has(skill.name))],
				diagnostics: result.diagnostics.filter(
					(d) => !inside(roots, d.collision?.winnerPath) && !inside(roots, d.collision?.loserPath),
				),
			});
		},
	};
}
