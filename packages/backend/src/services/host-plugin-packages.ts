import { dronePluginSource, type HostPluginPackage } from "@drone/shared";
import type { KnowledgeWorkerLifecycleSnapshot } from "../knowledge/ui";
import { isFirstPartyPackageName } from "../packages/first-party-releases";
import { declaresWorker, type ScannedPackage } from "./installed-package-scan";

/**
 * Derive the host's package rows from the first-party packages that are actually installed.
 *
 * The host keeps no inventory: every `@gyoungwe/*` package found in the install
 * roots is a row, and everything about it — version, host, description,
 * declaration — is read from the package itself. A package that is not
 * installed is not listed; the Release index offers it instead.
 */
export function deriveHostPluginPackages(
	installed: Map<string, ScannedPackage>,
	workerLifecycles: Map<string, KnowledgeWorkerLifecycleSnapshot> = new Map(),
): HostPluginPackage[] {
	return [...installed.values()]
		.filter(({ name }) => isFirstPartyPackageName(name))
		.sort((left, right) => left.name.localeCompare(right.name))
		.map((scanned) => {
			const { name, manifest } = scanned;
			const entrypoints: Record<string, unknown> = { ...manifest?.entrypoints };
			const desktop = typeof entrypoints.ui === "string" || typeof entrypoints.desktopRuntime === "string";
			const source = scanned.packageJson ? dronePluginSource(scanned.packageJson, manifest) : undefined;
			const lifecycle = workerLifecycles.get(name);
			return {
				name,
				host: desktop ? "desktop" : "pi",
				version: scanned.version,
				status: "available",
				...(lifecycle
					? {
							currentVersion: lifecycle.currentVersion,
							nextSessionVersion: lifecycle.nextSessionVersion,
							lifecycleState: lifecycle.state,
							...(lifecycle.lastError ? { lastLifecycleError: lifecycle.lastError } : {}),
						}
					: {}),
				...(scanned.description ? { description: scanned.description } : {}),
				source: source ? "drone" : "unknown",
				...(source
					? {
							packageKind: source.packageKind,
							description: source.description,
							capabilities: [...source.capabilities],
							piApiVersion: source.piApiVersion,
							pluginApi: source.pluginApi,
							minHostVersion: source.minHostVersion,
							hosts: [...source.hosts],
							tools: [...source.tools],
							permissions: source.permissions,
							manifestDeclared: Boolean(manifest),
						}
					: {}),
			};
		});
}

/**
 * The worker lifecycle of every installed package that ships a worker.
 *
 * A package declares its worker entrypoint; the host tracks the lifecycle of
 * the ones it sees. The lifecycle event names the worker it belongs to by
 * path, so the host attributes it to the package that owns that path instead
 * of to a package name it would have to know.
 */
export function attributeWorkerLifecycles(
	installed: Map<string, ScannedPackage>,
	snapshot: KnowledgeWorkerLifecycleSnapshot,
): Map<string, KnowledgeWorkerLifecycleSnapshot> {
	const lifecycles = new Map<string, KnowledgeWorkerLifecycleSnapshot>();
	const workers = [...installed.entries()].filter(([, scanned]) => declaresWorker(scanned.manifest));
	if (workers.length === 0) return lifecycles;
	const owner = snapshot.source
		? workers.find(([, scanned]) => snapshot.source?.startsWith(scanned.packageRoot))
		: undefined;
	// Without a path to attribute the event to, an unambiguous single worker
	// still belongs to the package that declared it.
	const attributed = owner ?? (workers.length === 1 ? workers[0] : undefined);
	if (!attributed) return lifecycles;
	lifecycles.set(attributed[0], snapshot);
	return lifecycles;
}
