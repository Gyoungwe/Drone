import { basename, dirname } from "node:path";
import { type BundledExtensionPackage, readBundledExtensions } from "../../extensions/bundled";
import {
	type PiExtensionInventory,
	type PiExtensionResource,
	readPiExtensionInventory,
} from "../../session-engine/extension-inventory";
import { insidePath } from "../../session-engine/package-allowlist";
import { disabledExtensions } from "../extension-state";
import type { DiscoveredExtensionEntry, LocalExtensionEntry, NshHostContext } from "../types";
import { resolveProjectScope } from "./project-scope";

/** The harness is protected: Drone never lets Settings switch it off. */
const PROTECTED_IDS: ReadonlySet<string> = new Set(["drone-harness"]);

type LocalRecord = { installPath: string; source: string; packageName: string; installedAt: string };

/** One row of the old `local` list, with the new metadata added. */
export type LocalExtensionRow = LocalExtensionEntry & DiscoveredExtensionEntry;

const covered = (ids: readonly string[], path: string) => ids.some((id) => insidePath(id, path));

function entryLabel(path: string): string {
	const name = basename(path);
	return /^index\.[cm]?[jt]s$/u.test(name) ? basename(dirname(path)) : name;
}

function piRow(
	resource: PiExtensionResource,
	group: readonly PiExtensionResource[],
	off: readonly string[],
): DiscoveredExtensionEntry {
	if (resource.builtin) {
		return {
			id: resource.path,
			path: resource.path,
			label: resource.path.slice("builtin:".length),
			sourceKind: "pi-builtin",
			scope: "builtin",
			enabled: resource.enabled,
			enabledNative: resource.enabled,
			disabledByDrone: false,
			// Pi never calls extensionFactoryForPath for builtins; `-builtin:<name>` in Pi settings decides.
			toggleable: false,
			removable: false,
			source: "builtin",
		};
	}
	const isPackage = resource.origin === "package" && resource.packageRoot !== undefined;
	const id = isPackage && resource.packageRoot ? resource.packageRoot : resource.path;
	const enabledNative = group.some((item) => item.enabled);
	const shadowed = group.every((item) => item.shadowed);
	const disabledByDrone = covered(off, id);
	return {
		id,
		path: id,
		label: isPackage ? resource.source : entryLabel(resource.path),
		sourceKind: isPackage ? "pi-package" : resource.scope === "project" ? "pi-project" : "pi-user",
		scope: resource.scope === "project" ? "project" : "global",
		enabled: enabledNative && !disabledByDrone && !shadowed,
		enabledNative,
		disabledByDrone,
		...(shadowed ? { shadowedByBundled: true } : {}),
		toggleable: !shadowed,
		removable: false,
		source: resource.source,
	};
}

/** Pi's resources as rows: a package is one row (its root), a plain file or folder one row each. */
function piRows(
	resources: readonly PiExtensionResource[],
	skipRoots: readonly string[],
	off: readonly string[],
): DiscoveredExtensionEntry[] {
	const groups = new Map<string, PiExtensionResource[]>();
	for (const item of resources) {
		if (!item.builtin && covered(skipRoots, item.path)) continue;
		const key = item.origin === "package" && item.packageRoot ? item.packageRoot : item.path;
		groups.set(key, [...(groups.get(key) ?? []), item]);
	}
	return [...groups.values()].flatMap((group) => (group[0] ? [piRow(group[0], group, off)] : []));
}

function droneLocalRows(records: readonly LocalRecord[], off: readonly string[]): LocalExtensionRow[] {
	return records.map((r) => {
		const disabledByDrone = off.includes(r.installPath);
		return {
			id: r.installPath,
			path: r.source,
			source: r.source,
			label: r.packageName,
			enabled: !disabledByDrone,
			loadedAt: Date.parse(r.installedAt),
			sourceKind: "drone-local",
			scope: "global",
			enabledNative: true,
			disabledByDrone,
			toggleable: true,
			removable: true,
		};
	});
}

function bundledRows(
	bundled: readonly BundledExtensionPackage[],
	off: readonly string[],
): DiscoveredExtensionEntry[] {
	return bundled.map((pkg) => ({
		id: pkg.key,
		path: pkg.root,
		label: pkg.name,
		sourceKind: "drone-bundled",
		scope: "builtin",
		enabled: !off.includes(pkg.key),
		enabledNative: true,
		disabledByDrone: off.includes(pkg.key),
		toggleable: !PROTECTED_IDS.has(pkg.key),
		removable: false,
		version: pkg.version,
	}));
}

function missingRows(missing: PiExtensionInventory["missing"]): DiscoveredExtensionEntry[] {
	return missing.map((pkg) => ({
		id: `missing:${pkg.scope}:${pkg.source}`,
		path: "",
		label: pkg.source,
		sourceKind: "pi-package",
		scope: pkg.scope === "project" ? "project" : "global",
		enabled: false,
		enabledNative: false,
		disabledByDrone: false,
		missing: true,
		toggleable: false,
		removable: false,
		source: pkg.source,
	}));
}

/**
 * Every extension a Drone main session for `cwd` loads (bundled, Drone-local, Pi user/project/
 * package/builtin), read-only: nothing is installed and no settings file is written.
 */
export function extensionDiscovery(ctx: NshHostContext) {
	const disabled = disabledExtensions(ctx);
	const bundled = readBundledExtensions(ctx.extensionRoots ?? []);
	const listDroneLocal = async (off: readonly string[]): Promise<LocalExtensionRow[]> =>
		droneLocalRows(
			((await ctx.backend.packages?.listPluginSources?.()) ?? []).filter((r) => r.kind === "local"),
			off,
		);

	const discover = async (rawCwd?: unknown): Promise<DiscoveredExtensionEntry[]> => {
		const scope = resolveProjectScope(ctx, rawCwd, ctx.defaultCwd);
		const off = await disabled.read();
		const locals = await listDroneLocal(off);
		const inventory = await readPiExtensionInventory({
			...scope,
			agentDir: ctx.agentDir,
			bundledRoots: bundled.map((pkg) => pkg.root),
		});
		const skipRoots = [...bundled.map((pkg) => pkg.root), ...locals.map((row) => row.id)];
		return [
			...bundledRows(bundled, off),
			...locals,
			...piRows(inventory.resources, skipRoots, off),
			...missingRows(inventory.missing),
		];
	};

	/** Validates a toggle against what is discovered right now; ids are exact, never a free path. */
	const toggle = async (id: unknown, enabled: unknown, rawCwd?: unknown) => {
		if (typeof id !== "string" || typeof enabled !== "boolean" || PROTECTED_IDS.has(id)) return false;
		const off = await disabled.read();
		const entry = (await discover(rawCwd)).find((row) => row.id === id);
		if (!entry?.toggleable && !(enabled && off.includes(id))) return false;
		await disabled.update((ids) => (enabled ? ids.filter((i) => i !== id) : [...new Set([...ids, id])]));
		return true;
	};

	return { disabled, discover, toggle, listDroneLocal };
}
