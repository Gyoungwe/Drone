import { constants, lstatSync, realpathSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { assertNoSymlinkAncestors, isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import { safeJsonParse } from "../nsh-host/handlers/skills-fetch";
import { isIsolatedCredentialSkill } from "./managed-env-hint";
import { PluginRegistryStore } from "./registry";
import { detectSpdxLicenseFromText } from "./source-tree";

export interface LocalAgPluginSummary {
	readonly pluginId: string;
	readonly name: string;
	readonly displayName: string;
	readonly description: string;
	readonly version: string;
	readonly license: string;
	readonly skillCount: number;
	readonly mcpCount: number;
	readonly sidecarCount: number;
	readonly dirPath: string;
	readonly alreadyImported: boolean;
}

export interface DiscoverLocalAgOptions {
	readonly pluginsDir?: string;
	readonly agentDir?: string;
	readonly importedDirs?: ReadonlySet<string>;
	readonly maxPlugins?: number;
}

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_LICENSE_FILE_BYTES = 256 * 1024;
const LICENSE_FILENAMES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "COPYING"];
const CONTROL_STRIP_RE = /\p{Cc}+/gu;
const IGNORED_INTERNAL_AG_PLUGINS = new Set(["drone-jev-bridge"]);

export const isIgnoredInternalAgPlugin = (name: string): boolean => {
	const lo = name.trim().toLowerCase();
	return IGNORED_INTERNAL_AG_PLUGINS.has(lo) || lo.startsWith("drone-jev-");
};

export const defaultLocalAgPluginsDir = (): string => join(homedir(), ".gemini", "config", "plugins");
const isRecord = (v: unknown): v is Record<string, unknown> =>
	Boolean(v) && typeof v === "object" && !Array.isArray(v);
const cleanText = (raw: unknown, fallback: string, maxLen = 240): string =>
	typeof raw === "string"
		? raw.replaceAll(CONTROL_STRIP_RE, " ").trim().slice(0, maxLen) || fallback
		: fallback;
const safeRealpath = (p: string): string | null => {
	try {
		return realpathSync.native ? realpathSync.native(p) : realpathSync(p);
	} catch {
		return null;
	}
};
const isSameCanonicalPath = (a: string, b: string): boolean =>
	process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
const isDirectRealChild = (entryPath: string, realParent: string, entryName: string): string | null => {
	const realTarget = safeRealpath(entryPath);
	const expected = join(realParent, entryName);
	if (!realTarget || !isInside(realTarget, realParent) || !isSameCanonicalPath(realTarget, expected)) {
		return null;
	}
	return realTarget;
};
const parseJsonRecord = (text: string | null): Record<string, unknown> | null => {
	if (!text) return null;
	try {
		const parsed = safeJsonParse(text);
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
};
const isInside = (candidate: string, root: string): boolean => {
	const rel = relative(root, candidate);
	return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
};

async function readNoFollow(filePath: string, maxRead: number, maxSize = maxRead): Promise<string | null> {
	const lst = lstatSync(filePath, { throwIfNoEntry: false });
	if (!lst || lst.isSymbolicLink() || !lst.isFile() || lst.nlink > 1 || lst.size > maxSize) return null;
	const realParent = safeRealpath(dirname(filePath));
	if (!realParent || !isDirectRealChild(filePath, realParent, basename(filePath))) return null;
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
	const handle = await open(filePath, flags).catch(() => null);
	if (!handle) return null;
	try {
		const st = await handle.stat();
		if (!st.isFile() || st.nlink > 1 || st.size > maxSize || st.dev !== lst.dev || st.ino !== lst.ino) {
			return null;
		}
		const buf = Buffer.allocUnsafe(Math.min(st.size, maxRead));
		const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
		return buf.subarray(0, bytesRead).toString("utf8");
	} catch {
		return null;
	} finally {
		await handle.close().catch(() => undefined);
	}
}

async function countSubdirs(
	realParent: string,
	subName: string,
	marker: string,
	skip?: (n: string) => boolean,
): Promise<number> {
	const dir = join(realParent, subName);
	const st = lstatSync(dir, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isDirectory()) return 0;
	const realDir = isDirectRealChild(dir, realParent, subName);
	if (!realDir) return 0;
	let count = 0;
	for (const e of await readdir(realDir, { withFileTypes: true }).catch(() => [])) {
		if (e.isSymbolicLink() || !e.isDirectory() || e.name.startsWith(".")) continue;
		if (isPrototypeKey(e.name.toLowerCase()) || skip?.(e.name)) continue;
		const realSub = isDirectRealChild(join(realDir, e.name), realDir, e.name);
		if (!realSub) continue;
		const markerPath = join(realSub, marker);
		const m = lstatSync(markerPath, { throwIfNoEntry: false });
		if (
			m &&
			!m.isSymbolicLink() &&
			m.isFile() &&
			m.nlink === 1 &&
			isDirectRealChild(markerPath, realSub, marker)
		) {
			count += 1;
		}
	}
	return count;
}

async function countMcpEntries(pluginDir: string): Promise<number> {
	const doc = parseJsonRecord(await readNoFollow(join(pluginDir, "mcp_config.json"), MAX_MANIFEST_BYTES));
	if (!doc) return 0;
	const table = isRecord(doc.mcpServers) ? doc.mcpServers : doc;
	return Object.entries(table).filter(([k, v]) => !isPrototypeKey(k.toLowerCase()) && isRecord(v)).length;
}

async function detectLocalLicense(pluginDir: string, explicit: unknown): Promise<string> {
	const trimmed = cleanText(explicit, "", 64);
	if (trimmed) return trimmed;
	for (const name of LICENSE_FILENAMES) {
		const text = await readNoFollow(join(pluginDir, name), 4096, MAX_LICENSE_FILE_BYTES);
		const spdx = text ? detectSpdxLicenseFromText(text) : null;
		if (spdx) return spdx;
	}
	return "UNSPECIFIED";
}

function collectImportedDirs(options: DiscoverLocalAgOptions): Set<string> {
	const out = new Set<string>();
	const add = (raw: string) => out.add(safeRealpath(resolve(raw)) ?? resolve(raw));
	for (const dir of options.importedDirs ?? []) add(dir);
	if (options.agentDir) {
		try {
			for (const p of new PluginRegistryStore(options.agentDir).read().plugins) {
				if (p.sourceKind === "local_dir" && p.sourceKey.startsWith("local:")) add(p.sourceKey.slice(6));
			}
		} catch {
			// Registry may not exist yet
		}
	}
	return out;
}

async function inspectPluginDir(
	realRoot: string,
	entryName: string,
	importedDirs: ReadonlySet<string>,
): Promise<LocalAgPluginSummary | null> {
	const entryPath = join(realRoot, entryName);
	const entrySt = lstatSync(entryPath, { throwIfNoEntry: false });
	if (!entrySt || entrySt.isSymbolicLink() || !entrySt.isDirectory()) return null;
	const realDir = isDirectRealChild(entryPath, realRoot, entryName);
	if (!realDir) return null;
	const doc = parseJsonRecord(await readNoFollow(join(realDir, "plugin.json"), MAX_MANIFEST_BYTES));
	if (!doc || doc.internal === true) return null;
	const rawName = cleanText(doc.name, entryName, 128);
	const name =
		!rawName || rawName.includes("/") || rawName.includes("\\") || rawName.includes("..")
			? entryName
			: rawName;
	if (
		isPrototypeKey(name.toLowerCase()) ||
		isIgnoredInternalAgPlugin(entryName) ||
		isIgnoredInternalAgPlugin(name)
	)
		return null;
	const [license, skillCount, mcpCount, sidecarCount] = await Promise.all([
		detectLocalLicense(realDir, doc.license),
		countSubdirs(realDir, "skills", "SKILL.md", isIsolatedCredentialSkill),
		countMcpEntries(realDir),
		countSubdirs(realDir, "sidecars", "sidecar.json"),
	]);
	return {
		pluginId: name,
		name,
		displayName: cleanText(doc.displayName, name, 128),
		description: cleanText(doc.description, "", 240),
		version: cleanText(doc.version, "0.1.0", 48),
		license,
		skillCount,
		mcpCount,
		sidecarCount,
		dirPath: realDir,
		alreadyImported: importedDirs.has(realDir),
	};
}

/** Read-only, symlink-safe discovery of local Antigravity plugin directories; never reads credentials or secrets. */
export async function discoverLocalAntigravityPlugins(
	options: DiscoverLocalAgOptions = {},
): Promise<readonly LocalAgPluginSummary[]> {
	const rawRoot = resolve(options.pluginsDir ?? defaultLocalAgPluginsDir());
	const rootSt = lstatSync(rawRoot, { throwIfNoEntry: false });
	if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) return [];
	const safeAncestors = await assertNoSymlinkAncestors(rawRoot).then(
		() => true,
		() => false,
	);
	const realRoot = safeAncestors ? safeRealpath(rawRoot) : null;
	const realParent = realRoot ? safeRealpath(dirname(rawRoot)) : null;
	if (!realRoot || (realParent && !isSameCanonicalPath(realRoot, join(realParent, basename(rawRoot))))) {
		return [];
	}
	const importedDirs = collectImportedDirs(options);
	const limit = Math.max(1, Math.min(options.maxPlugins ?? 64, 256));
	const results: LocalAgPluginSummary[] = [];
	for (const e of await readdir(realRoot, { withFileTypes: true }).catch(() => [])) {
		if (results.length >= limit) break;
		if (e.isSymbolicLink() || !e.isDirectory() || e.name.startsWith(".")) continue;
		if (isPrototypeKey(e.name.toLowerCase())) continue;
		const summary = await inspectPluginDir(realRoot, e.name, importedDirs);
		if (summary) results.push(summary);
	}
	return results.sort((a, b) => a.pluginId.localeCompare(b.pluginId));
}
