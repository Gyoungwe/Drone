import { realpathSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface ShellDependencyHooksOptions {
	/** Absolute path to the active hot-update slot directory. */
	readonly slotDir: string;
	/** File URL of the immutable shell entry inside `app.asar` (e.g. `import.meta.url`). */
	readonly shellEntryUrl: string;
}

function isBareSpecifier(specifier: string): boolean {
	if (!specifier) return false;
	if (specifier.startsWith(".") || specifier.startsWith("/")) return false;
	if (specifier.startsWith("node:") || specifier.startsWith("file:") || specifier.startsWith("data:")) {
		return false;
	}
	return true;
}

function canonicalDirUrlPrefix(dir: string): string {
	let target: string;
	try {
		target = realpathSync(dir);
	} catch {
		target = resolve(dir);
	}
	return `${pathToFileURL(target).href.replace(/\/$/, "")}/`;
}

/**
 * Installs a synchronous Node 22.15+/24 `module.registerHooks` resolver bridge so a hot-updated
 * `core.js` loaded from `<userData>/core-updates/slots/<id>/main/core.js` resolves:
 * 1. Slot-local `node_modules` first (allowing future pure-JS `@earendil-works/pi-coding-agent` updates),
 * 2. Shell `app.asar/node_modules` fallback (e.g. native `ssh2`, `electron-updater`, `ws`, etc.).
 */
export function registerShellDependencyHooks(opts: ShellDependencyHooksOptions): () => void {
	const rawPrefix = `${pathToFileURL(resolve(opts.slotDir)).href.replace(/\/$/, "")}/`;
	const canonicalPrefix = canonicalDirUrlPrefix(opts.slotDir);
	const shellRequire = createRequire(opts.shellEntryUrl);
	const handle = registerHooks({
		resolve(specifier, context, nextResolve) {
			const parent = context.parentURL;
			if (
				!isBareSpecifier(specifier) ||
				!parent ||
				(!parent.startsWith(canonicalPrefix) && !parent.startsWith(rawPrefix))
			) {
				return nextResolve(specifier, context);
			}
			try {
				return nextResolve(specifier, context);
			} catch {
				try {
					return nextResolve(specifier, { ...context, parentURL: opts.shellEntryUrl });
				} catch {
					const resolved = shellRequire.resolve(specifier);
					return {
						url: pathToFileURL(resolved).href,
						shortCircuit: true,
					};
				}
			}
		},
	});
	return () => {
		handle.deregister();
	};
}
