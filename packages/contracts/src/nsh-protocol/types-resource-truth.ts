/**
 * Item #544: what a Drone session really loads, as Pi resolves it (extensions, MCP, context files).
 * Every field is additive to the older settings shapes; older clients keep working.
 */

/** Where an extension comes from. */
export type ExtensionSourceKind =
	/** Bundled with the App (locked by plugins.lock.json). */
	| "drone-bundled"
	/** Installed through Drone's "add local extension". */
	| "drone-local"
	/** Pi user scope: `~/.pi/agent/extensions/*` or a path in the global settings `extensions`. */
	| "pi-user"
	/** Trusted project scope: `<cwd>/.pi/extensions/*` or a path in the project settings `extensions`. */
	| "pi-project"
	/** A package from settings `packages` (npm / git / local), global or trusted project. */
	| "pi-package"
	/** Pi built-in extension (`builtin:<name>`), switched with `-builtin:<name>` in Pi settings. */
	| "pi-builtin";

export interface DiscoveredExtensionEntry {
	/** Toggle id: bundled key, or the absolute path Pi loads (package root for a package). */
	readonly id: string;
	readonly path: string;
	readonly label: string;
	readonly sourceKind: ExtensionSourceKind;
	readonly scope: "global" | "project" | "builtin";
	/** Runs in Drone main sessions: enabledNative && !disabledByDrone && !shadowedByBundled. */
	readonly enabled: boolean;
	/** Pi's own verdict from settings (`!`/`-`/`+` patterns, `-builtin:*`). */
	readonly enabledNative: boolean;
	/** Switched off in Drone only (`drone/nsh/disabled-extensions.json`); Pi CLI is unaffected. */
	readonly disabledByDrone: boolean;
	/** A user/project copy of a host package: the bundled version runs instead. */
	readonly shadowedByBundled?: boolean;
	/** Configured package that is not installed; listing never installs it. */
	readonly missing?: boolean;
	/** `settings.setExtensionEnabled(id, …)` accepts it. */
	readonly toggleable: boolean;
	/** `settings.removeLocalExtension(id)` accepts it. */
	readonly removable: boolean;
	/** Settings source string (`npm:foo`, `./ext.ts`, `auto`). */
	readonly source?: string;
	readonly version?: string;
}

/** Extra fields on MCP rows of `settings.listIntegrations(cwd?)`. */
export interface McpIntegrationScopeMeta {
	readonly scope: "global" | "project";
	/** A trusted project's `.pi/mcp.json` overrides `enabled/exposure/toolExposure` of a global server. */
	readonly overriddenByProject?: boolean;
	/** Path of the mcp.json that defines (or overrides) the row. */
	readonly configPath?: string;
	/** False when `-builtin:mcp` switches the whole built-in MCP off. */
	readonly builtinMcpEnabled: boolean;
}

export interface McpStatusSnapshot {
	readonly cwd: string;
	readonly projectTrusted: boolean;
	readonly builtinMcpEnabled: boolean;
	/** Where `-builtin:mcp` comes from when disabled. */
	readonly builtinMcpDisabledBy?: "global" | "project";
	/** A third-party `/mcp` extension (e.g. pi-mcp-adapter) replaces the built-in one. */
	readonly thirdPartyMcp: boolean;
	readonly globalConfig: string;
	readonly projectConfig?: string;
	readonly errors: readonly string[];
}

/** `sessions.loadedResources(sessionId)`: the files the live session really loaded. */
export interface SessionLoadedResources {
	readonly sessionId: string;
	readonly cwd: string;
	readonly projectTrusted: boolean;
	/** Load order: global agent dir first, then from the filesystem root down to `cwd`. */
	readonly contextFiles: readonly LoadedResourceFile[];
	readonly systemPromptSource?: LoadedResourceFile;
	readonly appendSystemPromptSources: readonly LoadedResourceFile[];
	readonly extensionErrors: readonly { readonly path: string; readonly error: string }[];
}

export interface LoadedResourceFile {
	/** Normalized absolute path. */
	readonly path: string;
	/** Same path with the home directory shown as `~`. */
	readonly displayPath: string;
	readonly scope: "global" | "project" | "ancestor";
}

/**
 * ACP rows of `settings.listIntegrations`: only a probe of a local CLI. Nothing routes sessions to
 * it, so there is no switch (`settings.toggleIntegration("acp:…")` answers UNSUPPORTED).
 */
export interface AcpDetectedMeta {
	readonly readOnly: true;
	readonly mode: "detected-only";
}
