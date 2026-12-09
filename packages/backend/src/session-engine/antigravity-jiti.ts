import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readSmallJson } from "./antigravity-exec";
import { PI_SDK_VERSION } from "./sdk";

export const ANTIGRAVITY_JITI_SPECS: readonly (string | readonly [string, string])[] = [
	"@earendil-works/pi-coding-agent",
	"@earendil-works/pi-ai",
	"@earendil-works/pi-ai/compat",
	"@earendil-works/pi-ai/models",
	"@earendil-works/pi-ai/oauth",
	"@earendil-works/pi-ai/providers/all",
	"typebox",
	"typebox/compile",
	"typebox/value",
	["@sinclair/typebox", "typebox"],
	["@sinclair/typebox/compile", "typebox/compile"],
	["@sinclair/typebox/value", "typebox/value"],
	"@agentclientprotocol/sdk",
	"@agentclientprotocol/sdk/unstable",
	"@modelcontextprotocol/sdk/types.js",
	"@modelcontextprotocol/sdk/server/index.js",
	"@modelcontextprotocol/sdk/server/streamableHttp.js",
	"zod",
	"proper-lockfile",
	"unzipper",
];

type PiJitiInstance = {
	import(id: string): Promise<unknown>;
	esmResolve(id: string, opts?: { try?: boolean }): string | undefined;
};
type PiJitiModule = { createJiti: (id: string, opts?: Record<string, unknown>) => PiJitiInstance };

const toFilePath = (resolved: string): string =>
	resolved.startsWith("file:") ? fileURLToPath(resolved) : resolved;

/**
 * Resolve a package specifier relative to the active core module.
 * Under Node 24+, `module.registerHooks` applies to CJS, ESM, and jiti alike:
 * a hot-update slot shipping its own `slot/node_modules/<pkg>` resolves to the physical slot directory
 * via `createRequire` first, falling back to `import.meta.resolve` to bridge to `app.asar` when absent.
 */
function resolvePackageFromHere(specifier: string): string {
	try {
		return createRequire(import.meta.url).resolve(specifier);
	} catch (error) {
		if (typeof import.meta.resolve === "function") return toFilePath(import.meta.resolve(specifier));
		throw error;
	}
}

const tryResolvePackage = (specifier: string): string | null => {
	try {
		return resolvePackageFromHere(specifier);
	} catch {
		return null;
	}
};

const resolveAntigravityPkgJsonPath = (): string =>
	resolvePackageFromHere("pi-antigravity-acp-provider/package.json");

const piPkgJsonPath = () =>
	resolve(dirname(dirname(resolveAntigravityPkgJsonPath())), "@earendil-works/pi-coding-agent/package.json");

function buildAntigravityJitiAliases(
	resolver: PiJitiInstance,
	pkgJsonPath: string | null,
): Record<string, string> {
	const alias: Record<string, string> = {};
	const add = (key: string, spec: string) => {
		const hit = resolver.esmResolve(spec, { try: true });
		if (hit) alias[key] = toFilePath(hit);
	};
	for (const entry of ANTIGRAVITY_JITI_SPECS) {
		const [key, spec] = typeof entry === "string" ? [entry, entry] : entry;
		add(key, spec);
	}
	if (pkgJsonPath) {
		const raw = readSmallJson(pkgJsonPath);
		const deps = [
			...Object.keys((raw?.dependencies as Record<string, unknown> | undefined) ?? {}),
			...Object.keys((raw?.peerDependencies as Record<string, unknown> | undefined) ?? {}),
		];
		for (const dep of deps) if (!(dep in alias)) add(dep, dep);
	}
	return alias;
}

export function createPiJiti(options?: { fsCache?: boolean }): { import(id: string): Promise<unknown> } {
	const pkgJsonPath = tryResolvePackage("pi-antigravity-acp-provider/package.json");
	const anchor = pkgJsonPath ?? tryResolvePackage("jiti/package.json") ?? import.meta.url;
	const jitiMod = createRequire(anchor)("jiti") as PiJitiModule;
	const resolver = jitiMod.createJiti(anchor, { interopDefault: true, fsCache: false });
	const alias = buildAntigravityJitiAliases(resolver, pkgJsonPath);
	return jitiMod.createJiti(anchor, { interopDefault: true, fsCache: options?.fsCache ?? true, alias });
}

/**
 * Rewrite an Electron `app.asar` path to its physical `app.asar.unpacked` counterpart when present on disk.
 * For hot-update slot paths (already physical directories outside `app.asar`), this is a no-op so
 * `supervisor.mjs` spawns directly from the active slot directory.
 */
export function preferUnpackedAsarPath(
	filePath: string,
	exists: (candidate: string) => boolean = existsSync,
): string {
	const unpacked = filePath.replace(/([/\\])app\.asar([/\\])/u, "$1app.asar.unpacked$2");
	return unpacked !== filePath && exists(unpacked) ? unpacked : filePath;
}

export function resolveAntigravityPackageDir(
	resolvePkgJson: () => string = resolveAntigravityPkgJsonPath,
): string {
	return preferUnpackedAsarPath(dirname(resolvePkgJson()));
}

export function readPiSdkVersion(): string {
	try {
		const pkg = JSON.parse(readFileSync(piPkgJsonPath(), "utf8")) as { version?: unknown };
		if (typeof pkg.version === "string" && pkg.version.trim()) return pkg.version.trim();
	} catch {
		// Fall back to imported SDK constant.
	}
	return PI_SDK_VERSION;
}
