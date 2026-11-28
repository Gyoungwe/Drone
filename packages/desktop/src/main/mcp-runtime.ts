import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** One npm package staged under `pi-packages/node_modules` that provides the MCP runtime extension. */
export interface McpRuntimePackage {
	name: string;
	version: string;
}

export interface BundledMcpRuntime {
	/** Entry of the bundled MCP runtime extension, when staged next to the app. */
	mcpRuntimePath?: string;
	/** Declared runtime that is missing/stale; the host logs it and keeps starting. */
	warnings: string[];
}

/**
 * The MCP runtime the desktop ships, pinned the same way as `pi-packages/package.json`
 * (staged by `scripts/stage-pi-packages.mjs`; only its `node_modules` is packaged).
 */
export const BUNDLED_MCP_RUNTIME: McpRuntimePackage = { name: "pi-mcp-adapter", version: "5.1.0" };

const PACKAGE_NAME = /^[a-z0-9][a-z0-9-]*$/u;
const PACKAGE_VERSION = /^\d+\.\d+\.\d+$/u;

/**
 * Resolve the MCP runtime extension entry from `<packagesRoot>/<name>/package.json`.
 * `packagesRoot` is the node_modules directory holding the bundled pi packages
 * (`<resources>/pi-packages/node_modules` when packaged, `packages/desktop/pi-packages/node_modules` in dev).
 */
export function resolveBundledMcpRuntime(
	packagesRoot: string,
	runtime: McpRuntimePackage = BUNDLED_MCP_RUNTIME,
): BundledMcpRuntime {
	if (!PACKAGE_NAME.test(runtime.name) || !PACKAGE_VERSION.test(runtime.version))
		throw new Error("Invalid bundled MCP runtime package");
	const warnings: string[] = [];
	const dir = join(packagesRoot, runtime.name);
	const pkgPath = join(dir, "package.json");
	if (!existsSync(pkgPath)) {
		warnings.push(
			`MCP runtime ${runtime.name}@${runtime.version} is not installed at ${dir} (run npm run stage:pi-packages); mcp.json servers will not load`,
		);
		return { warnings };
	}
	try {
		const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
			version?: string;
			pi?: { extensions?: unknown };
		};
		if (pkg.version !== runtime.version) {
			warnings.push(`MCP runtime ${runtime.name} is ${pkg.version}, expected ${runtime.version}`);
			return { warnings };
		}
		const entries = Array.isArray(pkg.pi?.extensions) ? pkg.pi.extensions : [];
		const first = entries.find(
			(value): value is string => typeof value === "string" && !value.includes(".."),
		);
		const entry = first ? join(dir, first) : undefined;
		if (!entry || !existsSync(entry)) {
			warnings.push(`MCP runtime ${runtime.name} has no pi extension entry`);
			return { warnings };
		}
		return { mcpRuntimePath: entry, warnings };
	} catch (error) {
		warnings.push(
			`MCP runtime ${runtime.name} is unreadable: ${error instanceof Error ? error.message : String(error)}`,
		);
		return { warnings };
	}
}
