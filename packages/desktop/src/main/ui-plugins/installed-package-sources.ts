import { createHash } from "node:crypto";
import { type BigIntStats, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { HostEventTopic, PluginPolicyConsent } from "@drone/backend";
import type {
	PluginRecordAdoptions,
	PluginServiceProvision,
	PluginServiceRequirement,
	PluginServiceRole,
} from "@gyoungwe/plugin-api/runtime";
import { parseHostEventsDeclaration } from "./host-event-manifest";
import { type InstalledP5Declaration, p5Optins } from "./installed-p5-optins";
import { installedRecordAdoptions, installedServices } from "./installed-package-declarations";
import { installedPackageGraph } from "./installed-package-graph";
import { readInstalledPackageManifest } from "./installed-package-manifest";
import { type NetworkDeclaration, networkDeclaration } from "./network-declaration";

type PackageSnapshot = [path: string, metadata: string, target?: string][];
const statStamp = (stat: BigIntStats) =>
	`${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;

export function createInstalledPackageHasher(): (root: string) => string {
	const cache = new Map<string, { hash: string; snapshot: PackageSnapshot }>();
	return (root) => {
		const canonical = realpathSync(root);
		const cached = cache.get(canonical);
		if (
			cached?.snapshot.every(([path, metadata, target]) => {
				const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
				return (
					stat && statStamp(stat) === metadata && (target === undefined || realpathSync(path) === target)
				);
			})
		)
			return cached.hash;
		cache.delete(canonical);
		const snapshot: PackageSnapshot = [];
		const hash = hashInstalledPackage(canonical, snapshot);
		const oldest = cache.keys().next().value;
		if (cache.size >= 64 && oldest !== undefined) cache.delete(oldest);
		cache.set(canonical, { hash, snapshot });
		return hash;
	};
}

/** Full package identity, including nested dependencies and canonical symlink targets. */
export function installedPackageHash(root: string): string {
	return hashInstalledPackage(realpathSync(root));
}

function hashInstalledPackage(canonicalRoot: string, snapshot?: PackageSnapshot): string {
	const hash = createHash("sha256");
	const visited = new Set<string>();
	if (snapshot) snapshot.push([canonicalRoot, statStamp(lstatSync(canonicalRoot, { bigint: true }))]);
	const walk = (directory: string, relativeDirectory: string): void => {
		const canonical = realpathSync(directory);
		if (visited.has(canonical)) return;
		visited.add(canonical);
		const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		);
		for (const entry of entries) {
			const absolute = join(directory, entry.name);
			const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
			const stat = lstatSync(absolute, { bigint: true });
			const target = stat.isSymbolicLink() ? realpathSync(absolute) : undefined;
			snapshot?.push([absolute, statStamp(stat), target]);
			if (target !== undefined) {
				hash.update(`symlink:${relativePath}\0${target}\0`);
				const targetRelative = relative(canonicalRoot, target);
				if (
					!isAbsolute(targetRelative) &&
					targetRelative !== ".." &&
					!targetRelative.startsWith(`..${sep}`)
				) {
					const targetStat = lstatSync(target, { bigint: true });
					snapshot?.push([target, statStamp(targetStat)]);
					if (targetStat.isDirectory()) walk(target, targetRelative);
					else if (targetStat.isFile()) hash.update(readFileSync(target));
				}
			} else if (stat.isDirectory()) {
				walk(absolute, relativePath);
			} else if (stat.isFile())
				hash.update(`file:${relativePath}\0`).update(readFileSync(absolute)).update("\0");
		}
	};
	walk(canonicalRoot, "");
	return hash.digest("hex");
}
export interface InstalledUiRuntimeSource extends NetworkDeclaration, InstalledP5Declaration {
	pluginId: string;
	contentHash: string;
	hostEvents?: readonly HostEventTopic[];
	deliveryProjection?: "required";
	/** The package's native entry may serve host subagent child sessions, read-only. */
	nativeChildSessions?: "read-only";
	provides?: Readonly<Record<string, PluginServiceProvision>>;
	requires?: Readonly<Record<string, PluginServiceRequirement>>;
	consumes?: Readonly<Record<string, PluginServiceRole>>;
	recordAdoptions?: PluginRecordAdoptions;
	packageRoot: string;
	installationPath: string;
	nativeDeclaredPath?: string;
	entrypoint: string;
	nativeEntrypoint?: string;
	requestsStateRead?: boolean;
	requestsStateWrite?: boolean;
	requestsBinaryStateRead?: boolean;
	requestsBinaryStateWrite?: boolean;
	requestsFileRead?: boolean;
	requestsFileWrite?: boolean;
	requestsModel?: boolean;
	requestsModelSpend?: boolean;
	requestsExecution?: boolean;
	requestsTaskGrant?: boolean;
	requestsWorkspaceRead?: boolean;
	requestsInquiryRerun?: boolean;
	/**
	 * The user's approval of this package's credential and network policy.
	 *
	 * The host grants it at install time; it is not a manifest declaration, so it
	 * never comes from the package's own files.
	 */
	policyConsent?: PluginPolicyConsent;
	resources?: Readonly<Record<string, string>>;
}
export type InstalledPackageDiscovery =
	| { packageName: string; packageRoot: string; uiDir?: string; runtime?: InstalledUiRuntimeSource }
	| { packageName: string; error: string };

export type InstalledUiDiscovery =
	| (Exclude<InstalledPackageDiscovery, { error: string }> & { uiDir: string })
	| { packageName: string; error: string };

/** Resolve declarations without importing plugin code. All entries belong to one canonical package. */
async function installedRuntimeFile(packageRoot: string, value: unknown, field: string): Promise<string> {
	if (typeof value !== "string" || value.length === 0 || isAbsolute(value)) {
		throw new Error(`entrypoints.${field} must be a nonempty relative path`);
	}
	const entrypoint = await realpath(resolve(packageRoot, value));
	const entryRelative = relative(packageRoot, entrypoint);
	if (isAbsolute(entryRelative) || entryRelative === ".." || entryRelative.startsWith(`..${sep}`)) {
		throw new Error(`entrypoints.${field} escapes the installed package`);
	}
	if (!(await stat(entrypoint)).isFile()) {
		throw new Error(`entrypoints.${field} must point to a file`);
	}
	return entrypoint;
}

export async function discoverInstalledPackages(root: string): Promise<InstalledPackageDiscovery[]> {
	const graph = await installedPackageGraph(root);
	const discoveries: InstalledPackageDiscovery[] = [...graph.diagnostics];
	const packageDirs = graph.packages.map((item) => item.directory);
	const directRoots = new Set(graph.packages.filter((item) => item.direct).map((item) => item.directory));
	const versions = new Map<string, string | undefined>();

	for (const packageDir of packageDirs) {
		const packageJsonPath = join(packageDir, "package.json");
		const manifestPath = join(packageDir, "plugin.manifest.json");
		const packageJson = await readFile(packageJsonPath, "utf8")
			.then((value) => JSON.parse(value) as { name?: string; version?: string })
			.catch(() => null);
		const packageName = typeof packageJson?.name === "string" ? packageJson.name : basename(packageDir);
		versions.set(packageDir, typeof packageJson?.version === "string" ? packageJson.version : undefined);
		const manifest = await readInstalledPackageManifest(manifestPath);
		if (!manifest && existsSync(manifestPath)) {
			discoveries.push({ packageName, error: "plugin.manifest.json is not valid JSON" });
			continue;
		}
		if (!manifest) continue;
		if (!Array.isArray(manifest.hosts) || !manifest.hosts.includes("drone-desktop")) {
			discoveries.push({ packageName, error: "plugin.manifest.json does not declare host drone-desktop" });
			continue;
		}
		const packageRoot = await realpath(packageDir);
		let canonicalUiDir: string | undefined;
		if (manifest.entrypoints?.ui !== undefined) {
			try {
				const uiManifest = await installedRuntimeFile(packageRoot, manifest.entrypoints.ui, "ui");
				if (basename(uiManifest) !== "plugin.json")
					throw new Error("entrypoints.ui must point to plugin.json");
				canonicalUiDir = dirname(uiManifest);
			} catch (error) {
				discoveries.push({ packageName, error: `Invalid UI entrypoint: ${String(error)}` });
				continue;
			}
		}
		let runtime: InstalledUiRuntimeSource | undefined;
		const declaredRuntime = manifest.entrypoints?.desktopRuntime;
		if (declaredRuntime === undefined && manifest.entrypoints?.resources !== undefined) {
			discoveries.push({ packageName, error: "entrypoints.resources requires a desktopRuntime owner" });
			continue;
		}
		if (declaredRuntime !== undefined) {
			try {
				if (typeof packageJson?.name !== "string" || packageJson.name.length === 0) {
					throw new Error("desktopRuntime requires a package.json name");
				}
				const entrypoint = await installedRuntimeFile(packageRoot, declaredRuntime, "desktopRuntime");
				runtime = {
					pluginId: packageName,
					packageRoot,
					installationPath: resolve(packageDir),
					entrypoint,
					contentHash: installedPackageHash(packageRoot),
				};
				if (manifest.drone?.deliveryProjection !== undefined) {
					if (manifest.drone.deliveryProjection !== "required")
						throw new Error("drone.deliveryProjection must be required when declared");
					runtime.deliveryProjection = "required";
				}
				if (manifest.drone?.nativeChildSessions !== undefined) {
					if (manifest.drone.nativeChildSessions !== "read-only")
						throw new Error("drone.nativeChildSessions must be read-only when declared");
					runtime.nativeChildSessions = "read-only";
				}
				if (manifest.drone?.taskGrants !== undefined) {
					if (manifest.drone.taskGrants !== "request")
						throw new Error("drone.taskGrants must be request when declared");
					runtime.requestsTaskGrant = true;
				}
				if (manifest.drone?.inquiryRerun !== undefined) {
					if (manifest.drone.inquiryRerun !== "request")
						throw new Error("drone.inquiryRerun must be request when declared");
					runtime.requestsInquiryRerun = true;
				}
				if (manifest.drone?.workspaceRead !== undefined) {
					if (manifest.drone.workspaceRead !== "session")
						throw new Error("drone.workspaceRead must be session when declared");
					runtime.requestsWorkspaceRead = true;
				}
				if (manifest.drone?.hostEvents !== undefined)
					runtime.hostEvents = parseHostEventsDeclaration(manifest.drone.hostEvents);
				Object.assign(runtime, installedServices(manifest.drone ?? {}), p5Optins(manifest.drone?.p5));
				if (manifest.drone?.recordAdoptions !== undefined)
					runtime.recordAdoptions = installedRecordAdoptions(
						manifest.drone.recordAdoptions,
						packageJson?.version,
					);
				if (Array.isArray(manifest.permissions?.filesystem)) {
					const filesystem = manifest.permissions.filesystem;
					if (filesystem.includes("binary-state-write")) runtime.requestsBinaryStateWrite = true;
					if (filesystem.includes("binary-state-read") || runtime.requestsBinaryStateWrite)
						runtime.requestsBinaryStateRead = true;
					if (filesystem.includes("application-state-write")) runtime.requestsStateWrite = true;
					if (filesystem.includes("application-state") || runtime.requestsStateWrite)
						runtime.requestsStateRead = true;
					if (filesystem.includes("workspace-write") || filesystem.includes("configured-vault-write"))
						runtime.requestsFileWrite = true;
					if (
						// drone.workspaceRead "session": the session's read permission covers the workspace.
						(!runtime.requestsWorkspaceRead && filesystem.some((item) => /^workspace(-read)?$/.test(item))) ||
						filesystem.includes("configured-vault") ||
						filesystem.includes("vault-read") ||
						runtime.requestsFileWrite
					)
						runtime.requestsFileRead = true;
				}
				if (
					Array.isArray(manifest.permissions?.network) &&
					manifest.permissions.network.includes("configured-services")
				)
					runtime.requestsModel = true;
				const model = manifest.permissions && "model" in manifest.permissions && manifest.permissions.model;
				if (runtime.requestsModel && Array.isArray(model) && model.includes("background-model-spend"))
					runtime.requestsModelSpend = true;
				Object.assign(runtime, networkDeclaration(manifest));
				if (
					Array.isArray(manifest.permissions?.subprocess) &&
					manifest.permissions.subprocess.includes("container")
				)
					runtime.requestsExecution = true;
				if (manifest.entrypoints?.extension !== undefined) {
					runtime.nativeEntrypoint = await installedRuntimeFile(
						packageRoot,
						manifest.entrypoints?.extension,
						"extension",
					);
					runtime.nativeDeclaredPath = resolve(packageDir, manifest.entrypoints.extension as string);
				}
				const declaredResources = manifest.entrypoints?.resources;
				if (declaredResources !== undefined) {
					if (
						declaredResources === null ||
						typeof declaredResources !== "object" ||
						Array.isArray(declaredResources)
					) {
						throw new Error("entrypoints.resources must be an object mapping resource IDs to relative files");
					}
					const resources: [string, string][] = [];
					for (const [id, resource] of Object.entries(declaredResources)) {
						if (id.length === 0) throw new Error("entrypoints.resources IDs must be nonempty");
						resources.push([id, await installedRuntimeFile(packageRoot, resource, `resources.${id}`)]);
					}
					runtime.resources = Object.freeze(Object.fromEntries(resources));
				}
			} catch (error) {
				discoveries.push({ packageName, error: `Invalid desktopRuntime: ${String(error)}` });
				continue;
			}
		}
		if (manifest.drone?.deliveryProjection !== undefined && !runtime) {
			discoveries.push({ packageName, error: "drone.deliveryProjection requires a desktopRuntime owner" });
			continue;
		}
		if (manifest.drone?.nativeChildSessions !== undefined && !runtime) {
			discoveries.push({ packageName, error: "drone.nativeChildSessions requires a desktopRuntime owner" });
			continue;
		}
		if (manifest.drone?.workspaceRead !== undefined && !runtime) {
			discoveries.push({ packageName, error: "drone.workspaceRead requires a desktopRuntime owner" });
			continue;
		}
		if (manifest.drone?.hostEvents !== undefined && !runtime) {
			discoveries.push({ packageName, error: "drone.hostEvents requires a desktopRuntime owner" });
			continue;
		}
		if (manifest.drone?.inquiryRerun !== undefined && !runtime) {
			discoveries.push({ packageName, error: "drone.inquiryRerun requires a desktopRuntime owner" });
			continue;
		}
		if (manifest.drone?.networkReads !== undefined && !runtime) {
			discoveries.push({ packageName, error: "drone.networkReads requires a desktopRuntime owner" });
			continue;
		}
		if (manifest.drone?.taskGrants !== undefined && !runtime) {
			discoveries.push({ packageName, error: "drone.taskGrants requires a desktopRuntime owner" });
			continue;
		}
		if (
			(manifest.drone?.provides !== undefined ||
				manifest.drone?.requires !== undefined ||
				manifest.drone?.consumes !== undefined) &&
			!runtime
		) {
			discoveries.push({ packageName, error: "drone service declarations require a desktopRuntime owner" });
			continue;
		}
		if (manifest.drone?.recordAdoptions !== undefined && !runtime) {
			discoveries.push({ packageName, error: "drone.recordAdoptions requires a desktopRuntime owner" });
			continue;
		}
		discoveries.push({
			packageName,
			packageRoot,
			...(canonicalUiDir ? { uiDir: canonicalUiDir } : {}),
			runtime,
		});
	}
	type Source = Exclude<InstalledPackageDiscovery, { error: string }>;
	const grouped = new Map<string, [Source, ...Source[]]>();
	const output: InstalledPackageDiscovery[] = discoveries.filter((item) => "error" in item);
	for (const item of discoveries) {
		if ("error" in item) continue;
		const group = grouped.get(item.packageName);
		if (group) group.push(item);
		else grouped.set(item.packageName, [item]);
	}
	for (const [packageName, sources] of grouped) {
		if (sources.length === 1) {
			output.push(sources[0]);
			continue;
		}
		const direct = sources.find((source) => directRoots.has(source.packageRoot));
		const version = versions.get(sources[0].packageRoot);
		if (
			direct &&
			version !== undefined &&
			sources.every((source) => versions.get(source.packageRoot) === version)
		) {
			output.push(direct);
			output.push({
				packageName,
				error: `Direct installation selected; shadowed UI sources: ${sources
					.filter((source) => source !== direct)
					.map((source) => source.packageRoot)
					.join(", ")}. Equal versions do not verify equal contents.`,
			});
		} else {
			output.push({
				packageName,
				error: `Conflicting installed UI sources: ${sources.map((source) => `${source.packageRoot} (${versions.get(source.packageRoot) ?? "version undeclared"})`).join(", ")}`,
			});
		}
	}
	return output;
}

/** UI contributions are a projection of the same validated package discovery. */
export async function discoverInstalledUiPackages(root: string): Promise<InstalledUiDiscovery[]> {
	return (await discoverInstalledPackages(root)).filter(
		(item): item is InstalledUiDiscovery => "error" in item || item.uiDir !== undefined,
	);
}
