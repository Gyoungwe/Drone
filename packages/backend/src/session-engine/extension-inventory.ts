import { bundledWinsOptions } from "./package-allowlist";
import { DefaultPackageManager, SettingsManager } from "./sdk";

/** Pi built-in extensions a Drone main session registers (`builtinMcp`); Pi's others are not loaded. */
export const DRONE_PI_BUILTIN_EXTENSIONS = ["mcp"] as const;
const BUILTIN_PREFIX = "builtin:";

export interface PiExtensionResource {
	/** The path Pi hands to `extensionFactoryForPath` (`builtin:<name>` for built-ins). */
	readonly path: string;
	readonly enabled: boolean;
	readonly builtin: boolean;
	/** Settings source (`auto`, a path, `npm:foo`, `builtin`). */
	readonly source: string;
	readonly scope: "user" | "project" | "temporary";
	readonly origin: "package" | "top-level";
	/** Package folder for package resources (npm/git root, or a local package's folder). */
	readonly packageRoot?: string;
	/** A user/project copy of a host package: the bundled version runs instead. */
	readonly shadowed: boolean;
}

export interface PiExtensionInventory {
	readonly resources: readonly PiExtensionResource[];
	/** Configured packages that are not installed (listing never installs them). */
	readonly missing: readonly { readonly source: string; readonly scope: "user" | "project" }[];
}

/**
 * Pi's own extension set for one cwd and trust state, read-only: Pi's `resolve()` with every missing
 * package answered "skip", so it never runs npm/git and never writes `node_modules` or settings.
 * Temporary (`-e`) sources, the only ones Pi refreshes on load, are never part of settings.
 */
export async function readPiExtensionInventory(options: {
	cwd: string;
	agentDir: string;
	projectTrusted: boolean;
	bundledRoots?: readonly string[];
}): Promise<PiExtensionInventory> {
	const { cwd, agentDir, projectTrusted } = options;
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
	const manager = new DefaultPackageManager({
		cwd,
		agentDir,
		settingsManager,
		builtinExtensions: [...DRONE_PI_BUILTIN_EXTENSIONS],
	});
	const skipped = new Set<string>();
	const resolved = await manager.resolve(async (source) => {
		skipped.add(source);
		return "skip";
	});
	const wins = bundledWinsOptions(
		{ cwd, agentDir, settingsManager },
		{ skillDirs: [], roots: options.bundledRoots ?? [] },
		{},
	);
	const resources: PiExtensionResource[] = [];
	for (const item of resolved.extensions) {
		const builtin = item.path.startsWith(BUILTIN_PREFIX);
		const shadowed = !builtin && (await wins.extensionFactoryForPath(item.path)) !== undefined;
		resources.push({
			path: item.path,
			enabled: item.enabled,
			builtin,
			source: item.metadata.source,
			scope: item.metadata.scope,
			origin: item.metadata.origin,
			...(item.metadata.packageRoot ? { packageRoot: item.metadata.packageRoot } : {}),
			...(!item.metadata.packageRoot && item.metadata.origin === "package" && item.metadata.baseDir
				? { packageRoot: item.metadata.baseDir }
				: {}),
			shadowed,
		});
	}
	const missing = manager
		.listConfiguredPackages()
		.filter((pkg) => skipped.has(pkg.source) && (pkg.scope === "user" || projectTrusted))
		.map((pkg) => ({ source: pkg.source, scope: pkg.scope }));
	return { resources, missing };
}

/** Whether Pi's settings leave the built-in MCP on (`-builtin:mcp` switches it off; project overrides). */
export function readBuiltinMcpState(options: { cwd: string; agentDir: string; projectTrusted: boolean }): {
	enabled: boolean;
	disabledBy?: "global" | "project";
} {
	const settings = SettingsManager.create(options.cwd, options.agentDir, {
		projectTrusted: options.projectTrusted,
	});
	// Pi's override order: `!` excludes, `+` force-includes, `-` force-excludes (last word).
	const verdict = (entries: unknown): boolean | undefined => {
		if (!Array.isArray(entries)) return undefined;
		const has = (mark: string) => entries.includes(`${mark}builtin:mcp`);
		if (has("-")) return false;
		if (has("+")) return true;
		return has("!") ? false : undefined;
	};
	const project = options.projectTrusted ? verdict(settings.getProjectSettings().extensions) : undefined;
	if (project !== undefined) return project ? { enabled: true } : { enabled: false, disabledBy: "project" };
	return verdict(settings.getGlobalSettings().extensions) === false
		? { enabled: false, disabledBy: "global" }
		: { enabled: true };
}
