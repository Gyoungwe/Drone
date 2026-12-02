import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES, npmPackageName } from "@drone/shared";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { isInternalDroneScope } from "../packages/first-party-releases";
import { DefaultPackageManager, type LoadExtensionsResult, type SettingsManager } from "./sdk";

/** 不在白名单里的第三方插件：给 SDK 一个什么都不注册的扩展，让它不运行 */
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

/**
 * 主会话：主 bot 写了 `extensions:` 时，名单外第三方包的扩展不执行（换成空工厂），加载后从结果里拿掉。
 * 第一方 / 内置插件、宿主追加的扩展、顶层扩展与内联扩展都不在第三方包目录里，照旧加载。
 */
export function gatedExtensionOptions(
	packages: () => readonly ThirdPartyPackage[],
	allow: readonly string[],
	base: { extensionFactoryForPath?: PathFactory; extensionsOverride?: ExtensionsOverride },
): { extensionFactoryForPath: PathFactory; extensionsOverride: ExtensionsOverride } {
	const blocked = (path: string) =>
		packages().some((pkg) => !isListedPackage(pkg, allow) && insidePath(pkg.root, path));
	const { extensionFactoryForPath: factory, extensionsOverride: override } = base;
	return {
		extensionFactoryForPath: async (path) => (blocked(path) ? BLOCKED_EXTENSION : factory?.(path)),
		extensionsOverride: (result) => {
			const next = override ? override(result) : result;
			return { ...next, extensions: next.extensions.filter((extension) => !blocked(extension.path)) };
		},
	};
}

type PackageLoaderBase = Parameters<typeof gatedExtensionOptions>[2];

/**
 * 主会话的包扩展加载：会话自己的包副本（retainPath），再是桌面集成的工厂；
 * 主 bot 写了 `extensions:` 时套上 gatedExtensionOptions（缺省 = 全部，与原来相同）。
 */
export function mainPackageOptions(
	scope: { cwd: string; agentDir: string; settingsManager: SettingsManager },
	desktop: object,
	packageSources: { retainPath(path: string): string } | undefined,
	allow: readonly string[] | undefined,
): PackageLoaderBase {
	const base: PackageLoaderBase = {
		...(packageSources
			? { extensionFactoryForPath: async (path: string) => packageSources.retainPath(path) }
			: {}),
		...(desktop as PackageLoaderBase),
	};
	if (!allow) return base;
	const packages = () => thirdPartyPackages(scope.cwd, scope.agentDir, scope.settingsManager);
	return { ...base, ...gatedExtensionOptions(packages, allow, base) };
}
