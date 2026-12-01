import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import type { StorageRegistry } from "@drone/backend";
import type { PluginDirectoryGrantKind } from "@drone/shared";

type DirectoryKind = PluginDirectoryGrantKind;

export interface ResourceAccessSelection {
	readonly profileDirectory: string;
	readonly storage: StorageRegistry;
	selectDirectories(kind: DirectoryKind): Promise<readonly string[]>;
	/** Grants the user made in an earlier activation; recalled grants are already realpath-checked. */
	readonly remembered?: {
		recall(kind: DirectoryKind): Promise<readonly string[] | undefined>;
		remember(kind: DirectoryKind, paths: readonly string[]): Promise<void>;
	};
}

/** A native picker may remain open after cancellation; its late answer grants nothing. */
function selectWhileActive(
	selection: ResourceAccessSelection,
	kind: DirectoryKind,
	signal: AbortSignal,
): Promise<readonly string[]> {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		void Promise.resolve()
			.then(() => {
				signal.throwIfAborted();
				return selection.selectDirectories(kind);
			})
			.then(
				(paths) => {
					signal.removeEventListener("abort", abort);
					resolve(paths);
				},
				(error: unknown) => {
					signal.removeEventListener("abort", abort);
					reject(error);
				},
			);
	});
}

/**
 * A writable root that is or contains the host profile would let the plugin
 * rewrite the host's own records there, including its remembered grants.
 */
async function holdsProfile(
	selection: ResourceAccessSelection,
	kind: DirectoryKind,
	paths: readonly string[],
): Promise<boolean> {
	if (!kind.endsWith("-write")) return false;
	const profile = await realpath(selection.profileDirectory);
	return paths.some((path) => {
		const toProfile = relative(path, profile);
		return !isAbsolute(toProfile) && toProfile !== ".." && !toProfile.startsWith(`..${sep}`);
	});
}

/**
 * The realpaths for one directory category: a remembered grant when one is
 * still valid, otherwise the user's selection, which is then remembered.
 */
export async function grantedDirectories(
	selection: ResourceAccessSelection,
	kind: DirectoryKind,
	signal: AbortSignal,
): Promise<string[]> {
	const remembered = await selection.remembered?.recall(kind);
	signal.throwIfAborted();
	if (remembered && !(await holdsProfile(selection, kind, remembered))) return [...remembered];
	const selected = await selectWhileActive(selection, kind, signal);
	signal.throwIfAborted();
	const single = !kind.startsWith("files");
	if (single ? selected.length !== 1 : selected.length === 0)
		throw new Error(
			kind.startsWith("state")
				? "Plugin state directory selection was canceled"
				: kind.startsWith("binary")
					? "Plugin binary state directory selection was canceled"
					: "Plugin data directory selection was canceled",
		);
	const paths = [...new Set(await Promise.all(selected.map((path) => realpath(path))))];
	if (await holdsProfile(selection, kind, paths))
		throw new Error("A plugin cannot be granted write access to a directory holding the Drone profile");
	await selection.remembered?.remember(kind, paths);
	signal.throwIfAborted();
	return paths;
}
