import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveBundledMcpRuntime } from "./mcp-runtime";

interface BundledPackage {
	package: string;
	version: string;
	role?: string;
}

export interface ResearchBundlePaths {
	additionalExtensionPaths: string[];
	additionalSkillPaths: string[];
	/** Entry of the bundled MCP runtime extension, resolved only when `packagesRoot` is given. */
	mcpRuntimePath?: string;
	/** Bundled packages that are declared but missing/stale; the host logs them and keeps starting. */
	warnings: string[];
}

/**
 * Same explicit bundle in a clean install, any project, and the packaging smoke test.
 * `packagesRoot` is the node_modules directory holding the bundled pi packages
 * (`<resources>/pi-packages/node_modules` when packaged, `packages/desktop/pi-packages/node_modules` in dev).
 */
export function researchBundlePaths(root: string, packagesRoot?: string): ResearchBundlePaths {
	const manifest = JSON.parse(readFileSync(join(root, "extensions/workbench-manifest.json"), "utf8")) as {
		version: number;
		extensions: string[];
		skills: string[];
		bundledPackages?: BundledPackage[];
	};
	const bundled = manifest.bundledPackages ?? [];
	if (
		manifest.version !== 1 ||
		!Array.isArray(manifest.extensions) ||
		!Array.isArray(manifest.skills) ||
		!Array.isArray(bundled) ||
		manifest.extensions.some((p) => !/^[a-z0-9-]+\.mjs$/.test(p)) ||
		manifest.skills.some((p) => !/^[a-z0-9-]+$/.test(p)) ||
		bundled.some(
			(item) =>
				!item ||
				typeof item.package !== "string" ||
				!/^[a-z0-9][a-z0-9-]*$/.test(item.package) ||
				typeof item.version !== "string" ||
				!/^\d+\.\d+\.\d+$/.test(item.version),
		)
	)
		throw new Error("Invalid bundled research manifest");
	const warnings: string[] = [];
	let mcpRuntimePath: string | undefined;
	for (const item of bundled) {
		// Without a packages directory the host resolves the runtime itself (mcp-runtime.ts).
		if (item.role !== "mcp-runtime" || !packagesRoot) continue;
		const runtime = resolveBundledMcpRuntime(packagesRoot, { name: item.package, version: item.version });
		warnings.push(...runtime.warnings);
		mcpRuntimePath = runtime.mcpRuntimePath ?? mcpRuntimePath;
	}
	return {
		additionalExtensionPaths: manifest.extensions.map((name) => join(root, "extensions", name)),
		additionalSkillPaths: manifest.skills.map((name) => join(root, "skills", name, "SKILL.md")),
		...(mcpRuntimePath ? { mcpRuntimePath } : {}),
		warnings,
	};
}
