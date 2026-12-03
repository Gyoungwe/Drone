import { dronePluginSource, type HostPluginPackage } from "@drone/shared";
import { isFirstPartyPackageName } from "../packages/first-party-releases";
import type { ScannedPackage } from "./installed-package-scan";

/**
 * Derive the host's package rows from the first-party packages that are actually installed.
 *
 * The host keeps no inventory: every `@gyoungwe/*` package found in the install
 * roots is a row, and everything about it — version, host, description,
 * declaration — is read from the package itself. A package that is not
 * installed is not listed; the Release index offers it instead.
 */
export function deriveHostPluginPackages(installed: Map<string, ScannedPackage>): HostPluginPackage[] {
	return [...installed.values()]
		.filter(({ name }) => isFirstPartyPackageName(name))
		.sort((left, right) => left.name.localeCompare(right.name))
		.map((scanned) => {
			const { name, manifest } = scanned;
			const entrypoints: Record<string, unknown> = { ...manifest?.entrypoints };
			const desktop = typeof entrypoints.ui === "string" || typeof entrypoints.desktopRuntime === "string";
			const source = scanned.packageJson ? dronePluginSource(scanned.packageJson, manifest) : undefined;
			return {
				name,
				host: desktop ? "desktop" : "pi",
				version: scanned.version,
				status: "available",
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
