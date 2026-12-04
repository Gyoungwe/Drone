import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

/**
 * The pure Pi extensions Drone ships (HOST-CUTOVER-PLAN §3). Static and host-owned: package name,
 * the data-directory key under `<agentDir>/<key>/` and `<project>/.pi/<key>/`, nothing else. Entries
 * come from each installed package's own `pi.extensions`; this list grants no runtime capability.
 */
export const BUNDLED_EXTENSIONS = [
	// The harness (capability index, routing, briefs) must load first so its before_agent_start narrows
	// `systemPromptOptions.skills` before downstream bundled extensions read `event.systemPrompt` and
	// lock in a forced prompt string.
	{ name: "@gyoungwe/drone-harness", key: "drone-harness" },
	{ name: "@gyoungwe/pi-bots", key: "pi-bots" },
	{ name: "@gyoungwe/pi-core", key: "pi-core" },
	{ name: "@gyoungwe/pi-lab-tools", key: "pi-lab-tools" },
	{ name: "@gyoungwe/pi-knowledge", key: "pi-knowledge" },
	{ name: "@gyoungwe/pi-research", key: "pi-research" },
	{ name: "@gyoungwe/pi-inquiry", key: "pi-inquiry" },
	{ name: "@gyoungwe/pi-discovery", key: "pi-discovery" },
	{ name: "@gyoungwe/pi-analysis", key: "pi-analysis" },
	{ name: "@gyoungwe/pi-evidence", key: "pi-evidence" },
] as const;

export type BundledExtensionName = (typeof BUNDLED_EXTENSIONS)[number]["name"];

/** Read-only entries are the files whose base name ends in `.readonly.<ext>` (T732). */
export const isReadonlyEntry = (entry: string) => /\.readonly\.[cm]?[jt]s$/u.test(entry);

export interface BundledExtensionPackage {
	readonly name: BundledExtensionName;
	readonly key: string;
	readonly version: string;
	readonly root: string;
	/** Absolute paths of `pi.extensions`, in the package's own order. */
	readonly entries: readonly string[];
	/** Absolute skill directories from `pi.skills`. */
	readonly skills: readonly string[];
}

interface PiManifest {
	version?: unknown;
	pi?: { extensions?: unknown; skills?: unknown };
}

function relativeList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string" && !item.startsWith("!"));
}

function describe(
	modules: string,
	spec: (typeof BUNDLED_EXTENSIONS)[number],
): BundledExtensionPackage | undefined {
	const root = join(modules, spec.name);
	const manifestPath = join(root, "package.json");
	if (!existsSync(manifestPath)) return undefined;
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as PiManifest;
	if (typeof manifest.version !== "string") throw new Error(`${spec.name} has no version`);
	const real = realpathSync(root);
	const entries = relativeList(manifest.pi?.extensions).map((entry) => join(real, entry));
	if (!entries.length) throw new Error(`${spec.name} declares no pi.extensions entry`);
	const skills = relativeList(manifest.pi?.skills)
		.map((pattern) => join(real, pattern.replace(/\/\*$/u, "")))
		.filter((path) => existsSync(path));
	return { name: spec.name, key: spec.key, version: manifest.version, root: real, entries, skills };
}

/**
 * Each bundled package from the first install root that holds it (the read-only resource copies in a
 * packaged app, the staged copy and the workspace harness in development). Missing packages are skipped.
 */
export function readBundledExtensions(roots: readonly string[]): BundledExtensionPackage[] {
	return BUNDLED_EXTENSIONS.flatMap((spec) => {
		for (const modules of roots) {
			const found = describe(modules, spec);
			if (found) return [found];
		}
		return [];
	});
}

/** Main sessions load every declared entry; bot child sessions only the read-only ones. */
export function bundledExtensionPaths(
	packages: readonly BundledExtensionPackage[],
	kind: "main" | "bot",
): string[] {
	return packages.flatMap((pkg) => (kind === "main" ? pkg.entries : pkg.entries.filter(isReadonlyEntry)));
}

/**
 * Whether pi-core is bundled: it then owns `memory_save`, `todo` and the file-memory index of main
 * sessions, and the host registers or injects none of them (SDK custom tools would replace its tools).
 */
export const bundlesPiCore = (packages: readonly BundledExtensionPackage[]) =>
	packages.some((pkg) => pkg.key === "pi-core");

export const bundledSkillPaths = (packages: readonly BundledExtensionPackage[]) =>
	packages.flatMap((pkg) => pkg.skills);

/** Whether a resolved extension path belongs to a bundled package. */
export function isBundledPath(packages: readonly BundledExtensionPackage[], path: string): boolean {
	return packages.some((pkg) => path === pkg.root || path.startsWith(`${pkg.root}/`));
}
