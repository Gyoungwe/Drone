import { realpathSync } from "node:fs";
import type { PluginRuntimeScope } from "@gyoungwe/plugin-api/runtime";
import { canonicalProjectId } from "../project-id";
import type { SessionDirectory } from "../session/registry";
import type { PluginRuntimeCaller } from "./runtime";
import type { PluginCapabilityContext } from "./runtime-capabilities";

/** Main-process facts; never serialized into a renderer-selected identity. */
export interface PluginSessionCallerContext extends PluginRuntimeCaller {
	readonly scope: Extract<PluginRuntimeScope, { kind: "session" }>;
	readonly readOnly: boolean;
	readonly nativeKind?: "primary" | "child";
	readonly nativeChildFiles?: "none" | "read";
	readonly projectTrusted: boolean;
}

/**
 * 发给插件的工作目录：realpath 规范（macOS `/tmp` → `/private/tmp`），与宿主登记的授权根同一写法，
 * 插件按 `roots.describe` 做包含比较时才对得上。规范失败（目录已不在）时保持原样。
 */
export function pluginWorkspaceDirectory(cwd: string): string {
	try {
		return realpathSync.native(cwd);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return cwd;
		throw error;
	}
}

export function getPluginSessionCaller(
	registry: SessionDirectory,
	sessionId: string,
): PluginSessionCallerContext | undefined {
	const entry = registry.get(sessionId);
	if (!entry) return undefined;
	const signal = registry.signalFor(entry);
	if (signal.aborted) return undefined;
	return {
		identity: entry,
		sessionIdentity: entry,
		scope: {
			kind: "session",
			workspaceId: canonicalProjectId(entry.cwd),
			workspaceDirectory: pluginWorkspaceDirectory(entry.cwd),
			sessionId: entry.session.sessionId,
		},
		signal,
		readOnly: entry.readOnly === true,
		nativeKind: entry.nativeKind ?? "primary",
		nativeChildFiles: entry.nativeChildFiles,
		projectTrusted: entry.session.settingsManager.isProjectTrusted(),
	};
}

/** Resolve only the host's exact live entry, never a plugin-selected target. */
export function requirePluginSession(registry: SessionDirectory, context: PluginCapabilityContext) {
	context.signal.throwIfAborted();
	if (context.scope.kind !== "session") throw new Error("Plugin capability requires a selected live session");
	const entry = registry.get(context.scope.sessionId);
	if (!entry || entry !== context.sessionIdentity || registry.signalFor(entry).aborted)
		throw new Error("Plugin capability caller is stale or belongs to another session");
	return entry;
}
