import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, posix } from "node:path";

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
	{ name: "@gyoungwe/pi-studio", key: "pi-studio" },
	{ name: "@gyoungwe/pi-knowledge", key: "pi-knowledge" },
	{ name: "@gyoungwe/pi-research", key: "pi-research" },
	{ name: "@gyoungwe/pi-inquiry", key: "pi-inquiry" },
	{ name: "@gyoungwe/pi-discovery", key: "pi-discovery" },
	{ name: "@gyoungwe/pi-analysis", key: "pi-analysis" },
	{ name: "@gyoungwe/pi-evidence", key: "pi-evidence" },
	{ name: "@gyoungwe/pi-fastbrain", key: "pi-fastbrain" },
] as const;

type BundledExtensionName = (typeof BUNDLED_EXTENSIONS)[number]["name"];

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
	readonly services?: string;
}

interface PiManifest {
	exports?: Record<string, string>;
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
	const services = spec.key === "drone-harness" ? manifest.exports?.["./services"] : undefined;
	return {
		...(services ? { services: join(real, services) } : {}),
		name: spec.name,
		key: spec.key,
		version: manifest.version,
		root: real,
		entries,
		skills,
	};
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

/** Bundled packages that stay strictly on their read-only entries even for execution-capable child bots. */
const BOT_ALWAYS_READONLY_PACKAGES = new Set<BundledExtensionName>([
	"@gyoungwe/drone-harness",
	"@gyoungwe/pi-core",
	"@gyoungwe/pi-bots",
	"@gyoungwe/pi-fastbrain",
]);

/** Shared ModelRuntime registers provider-only entries before session creation. */
export const isProviderEntry = (entry: string) => entry.endsWith(".provider.mjs");

/**
 * Main sessions load every other declared entry; read-only bot child sessions load only `*.readonly.*` entries;
 * execution-capable child bots (`bot-exec`, e.g. `analysis`) load full domain entries plus complementary
 * `.readonly` entries while keeping `drone-harness` excluded and `pi-core`/`pi-bots` on their read-only entries.
 */
export function bundledExtensionPaths(
	packages: readonly BundledExtensionPackage[],
	kind: "main" | "bot" | "bot-exec",
): string[] {
	return packages.flatMap((pkg) => {
		const readonly = kind === "bot" || (kind === "bot-exec" && BOT_ALWAYS_READONLY_PACKAGES.has(pkg.name));
		return pkg.entries.filter((entry) => (readonly ? isReadonlyEntry(entry) : !isProviderEntry(entry)));
	});
}

export const bundledSkillPaths = (packages: readonly BundledExtensionPackage[]) =>
	packages.flatMap((pkg) => pkg.skills);

function normalizeBundledPath(value: string): string {
	let normalized = posix.normalize(value.replaceAll("\\", "/"));
	if (/^[A-Za-z]:(?:\/|$)/u.test(normalized)) {
		normalized = `${normalized[0]?.toLowerCase() ?? ""}${normalized.slice(1)}`;
	}
	if (normalized.length > 1 && !/^[a-z]:\/$/u.test(normalized)) {
		normalized = normalized.replace(/\/+$/u, "");
	}
	return normalized;
}

/** Whether a resolved extension path belongs to a bundled package. */
export function isBundledPath(packages: readonly BundledExtensionPackage[], path: string): boolean {
	const normalized = normalizeBundledPath(path);
	return packages.some((pkg) => {
		const root = normalizeBundledPath(pkg.root);
		const prefix = root.endsWith("/") ? root : `${root}/`;
		return normalized === root || normalized.startsWith(prefix);
	});
}

/** Headless sessions load the same workspace Pi package when no desktop bundle was selected. */
export function harnessPackage(bundled: readonly BundledExtensionPackage[] = []) {
	const pkg =
		bundled.find((item) => item.key === "drone-harness") ??
		describe(join(import.meta.dirname, "../../../../node_modules"), BUNDLED_EXTENSIONS[0]);
	if (!pkg) throw new Error("Missing bundled research harness");
	return pkg;
}
