import { createHash, randomBytes } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { JsonStore } from "@drone/backend";
import { isPackageName, isPackageVersion, npmPackageName } from "@drone/shared";

const ARCHIVE_LIMIT = 64 * 1024 * 1024;
const EXPANDED_LIMIT = 256 * 1024 * 1024;
const ARCHIVE_NAME = /^[\w.-]+\.tgz$/u;
const PRESET_ID = /^[a-z0-9][a-z0-9._-]*$/iu;
const SHA256 = /^[0-9a-f]{64}$/u;
const NESTED = /^node_modules\/((?:@[^/]+\/)?[^/]+)\/(.+)$/u;

/** One entry of `preset.json`: an `npm pack` archive stored next to it. */
export type PresetPackage = { name: string; version: string; archive: string; sha256: string };
type Preset = { version: 1; presetId: string; presetVersion: string; packages: PresetPackage[] };
type PresetRecord = { version: string; installedAt: string; packages: string[] };
type PresetMarker = { version: 1; presets: Record<string, PresetRecord> };
export type PresetInstallResult =
	| { status: "absent" }
	| { status: "recorded"; presetId: string }
	| { status: "installed"; presetId: string; installed: string[]; skipped: string[] };
type PresetInstallOptions = { presetDir?: string; userDataDir: string; agentDir: string; now?: () => Date };
type TarFile = { data: Buffer; mode: number };
type Unit = { name: string; version: string; files: Map<string, TarFile> };

/** Packaged builds ship the preset as a resource; development opts in with `DRONE_BUNDLED_PRESET_DIR`. */
export function bundledPresetDir(packaged: boolean, resourcesPath: string, env = process.env) {
	return packaged ? join(resourcesPath, "bundled-preset") : env.DRONE_BUNDLED_PRESET_DIR || undefined;
}

function invalid(message: string): Error {
	return new Error(`Bundled preset rejected: ${message}`);
}
function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}
function missing(error: NodeJS.ErrnoException): undefined {
	if (error.code === "ENOENT") return undefined;
	throw error;
}

function parsePackage(value: unknown): PresetPackage {
	const { name, version, archive, sha256 } = record(value) ?? {};
	if (!isPackageName(name) || name !== name.toLowerCase() || !isPackageVersion(version))
		throw invalid("invalid package name or version");
	if (typeof archive !== "string" || !ARCHIVE_NAME.test(archive) || archive.includes(".."))
		throw invalid("archive must be a plain .tgz file name");
	if (typeof sha256 !== "string" || !SHA256.test(sha256)) throw invalid("invalid sha256");
	return { name, version, archive, sha256 };
}
function parsePreset(value: unknown): Preset {
	const { version, presetId, presetVersion, packages } = record(value) ?? {};
	const id = typeof presetId === "string" && PRESET_ID.test(presetId) ? presetId : undefined;
	if (version !== 1 || !id || !isPackageVersion(presetVersion) || !Array.isArray(packages))
		throw invalid("invalid preset.json");
	const entries = packages.map(parsePackage);
	if (new Set(entries.map(({ name }) => name)).size !== entries.length) throw invalid("duplicate package");
	return { version: 1, presetId: id, presetVersion, packages: entries };
}

/** A missing file reads as undefined; anything but a JSON object fails rather than being overwritten. */
async function readObject(path: string): Promise<Record<string, unknown> | undefined> {
	const text = await readFile(path, "utf8").catch(missing);
	const value = text === undefined ? undefined : JSON.parse(text.replace(/^\uFEFF/u, ""));
	if (value !== undefined && !record(value)) throw new Error(`Expected a JSON object in ${path}`);
	return record(value);
}
/** Replace a JSON file atomically: a crash leaves the old file or the new one, never half of either. */
async function writeObject(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

async function readMarker(path: string): Promise<PresetMarker> {
	const marker = (await readObject(path)) ?? { version: 1, presets: {} };
	const presets = record(marker.presets);
	if (marker.version !== 1 || !presets) throw new Error(`Invalid preset install marker: ${path}`);
	return { version: 1, presets: presets as Record<string, PresetRecord> };
}

async function readVerifiedArchive(presetDir: string, entry: PresetPackage): Promise<Buffer> {
	const archivePath = join(presetDir, entry.archive);
	// Windows lacks O_NOFOLLOW; reject symlinked archives explicitly via lstat before opening.
	if (!constants.O_NOFOLLOW) {
		const linkStat = await lstat(archivePath);
		if (linkStat.isSymbolicLink()) {
			throw Object.assign(new Error(`ELOOP: too many symbolic links encountered, open '${archivePath}'`), {
				code: "ELOOP",
			});
		}
	}
	const file = await open(archivePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > ARCHIVE_LIMIT) throw invalid(`${entry.archive} is not a regular file`);
		const bytes = await file.readFile();
		if (createHash("sha256").update(bytes).digest("hex") !== entry.sha256)
			throw invalid(`${entry.archive} SHA-256 did not match`);
		return bytes;
	} finally {
		await file.close();
	}
}

function tarField(header: Buffer, start: number, end: number): string {
	return header.toString("utf8", start, end).split("\0", 1)[0] ?? "";
}
function tarNumber(header: Buffer, start: number, end: number): number {
	const text = tarField(header, start, end).trim();
	if (!/^[0-7]+$/u.test(text)) throw invalid("invalid tar header");
	return Number.parseInt(text, 8);
}
/** `package/<path>` → `<path>`; absolute, `..`, backslash and out-of-package entries are refused. */
function archivePath(raw: string): string {
	const parts = raw.replace(/\/$/u, "").split("/");
	if (parts[0] !== "package" || /[\\\0]/u.test(raw) || parts.some((part) => ["", ".", ".."].includes(part)))
		throw invalid(`unsafe archive path ${raw}`);
	return parts.slice(1).join("/");
}

function readArchive(bytes: Buffer): Map<string, TarFile> {
	const tar = gunzipSync(bytes, { maxOutputLength: EXPANDED_LIMIT });
	const files = new Map<string, TarFile>();
	for (let offset = 0; offset + 512 <= tar.length; ) {
		const header = tar.subarray(offset, offset + 512);
		if (header.every((byte) => byte === 0)) break;
		const checksum = header.reduce((sum, byte, index) => sum + (index < 148 || index >= 156 ? byte : 32), 0);
		if (checksum !== tarNumber(header, 148, 156)) throw invalid("invalid tar checksum");
		const size = tarNumber(header, 124, 136);
		const start = offset + 512;
		if (start + size > tar.length) throw invalid("truncated tar entry");
		const data = tar.subarray(start, start + size);
		const type = header.toString("latin1", 156, 157);
		offset = start + Math.ceil(size / 512) * 512;
		const prefix = tarField(header, 345, 500);
		const path = archivePath((prefix ? `${prefix}/` : "") + tarField(header, 0, 100));
		if (type === "5") continue;
		if (type !== "0" && type !== "\0") throw invalid(`tar entry type ${JSON.stringify(type)} is not allowed`);
		if (!path || files.has(path)) throw invalid(`duplicate archive path ${path}`);
		files.set(path, { data: Buffer.from(data), mode: tarNumber(header, 100, 108) & 0o111 ? 0o755 : 0o644 });
	}
	return files;
}

function packageJson(files: Map<string, TarFile>, path: string): Record<string, unknown> | undefined {
	return record(JSON.parse(files.get(path)?.data.toString("utf8") ?? "null"));
}

/** The package itself plus every bundled sub-package that is a plugin in its own right. */
function packageUnits(entry: PresetPackage, files: Map<string, TarFile>): Unit[] {
	const pkg = packageJson(files, "package.json");
	if (pkg?.name !== entry.name || pkg.version !== entry.version)
		throw invalid(`${entry.archive} package identity did not match`);
	const bundled: Set<unknown> = new Set([pkg.bundleDependencies, pkg.bundledDependencies].flat());
	const nested = new Map<string, Map<string, TarFile>>();
	for (const [path, file] of files) {
		const [, name, rest] = NESTED.exec(path) ?? [];
		if (!name || !rest) continue;
		nested.set(name, (nested.get(name) ?? new Map()).set(rest, file));
	}
	const promoted = [...nested].flatMap(([name, subFiles]): Unit[] => {
		const sub = packageJson(subFiles, "package.json");
		const plugin = subFiles.has("plugin.manifest.json") || bundled.has(name);
		const valid = plugin && isPackageName(name) && name === name.toLowerCase() && sub?.name === name;
		return valid && isPackageVersion(sub.version) ? [{ name, version: sub.version, files: subFiles }] : [];
	});
	return [{ name: entry.name, version: entry.version, files }, ...promoted];
}

/** Install one package unless the user already has a package of that name. */
async function placeUnit(modules: string, unit: Unit): Promise<string | undefined> {
	const target = join(modules, ...unit.name.split("/"));
	if (await lstat(target).catch(missing)) return undefined;
	await mkdir(dirname(target), { recursive: true, mode: 0o700 });
	const staging = await mkdtemp(join(modules, ".preset-"));
	try {
		for (const [path, file] of unit.files) {
			const destination = join(staging, ...path.split("/"));
			await mkdir(dirname(destination), { recursive: true });
			await writeFile(destination, file.data, { flag: "wx", mode: file.mode });
		}
		await rename(staging, target);
		return target;
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
}

/** Register in the `PackageAdmin` format, so Settings → Plugins can disable, update and remove each package. */
async function register(agentDir: string, units: readonly Unit[]): Promise<void> {
	if (!units.length) return;
	const settingsPath = join(agentDir, "settings.json");
	const npmPath = join(agentDir, "npm", "package.json");
	if ([settingsPath, npmPath].some((path) => lstatSync(path, { throwIfNoEntry: false })?.isFile() === false))
		throw new Error("Package configuration must be a regular file");
	const settingsStore = new JsonStore<Record<string, unknown>>({
		path: settingsPath,
		storageId: "agent-settings",
		defaultValue: () => ({}),
		mode: 0o600,
		parse: (raw) => {
			const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/u, ""));
			const obj = record(parsed);
			if (!obj) throw new Error(`Expected a JSON object in ${settingsPath}`);
			return obj;
		},
	});
	const npm = (await readObject(npmPath)) ?? { name: "pi-extensions", private: true };
	await settingsStore.readStrict();
	const pinned = Object.fromEntries(units.map(({ name, version }) => [name, version]));
	await writeObject(npmPath, { ...npm, dependencies: { ...pinned, ...record(npm.dependencies) } });
	await settingsStore.update((settings) => {
		const packages: unknown[] = Array.isArray(settings.packages) ? settings.packages : [];
		const sources = packages.map((item) => (typeof item === "string" ? item : record(item)?.source));
		const names = new Set(
			sources.map((source) => (typeof source === "string" ? npmPackageName(source) : undefined)),
		);
		const added = units.filter(({ name }) => !names.has(name)).map(({ name }) => `npm:${name}`);
		return { ...settings, packages: [...packages, ...added] };
	});
}

/**
 * Install the preset shipped with the app once per preset id (`D-P6-1=A`). Once
 * `<userData>/preset-install.json` records the id the preset is never installed again — not
 * after the user removes its packages, not after an upgrade raises `presetVersion`. Every
 * archive is verified before anything is written; a rejected preset leaves no trace.
 */
export async function installBundledPresetOnFirstRun(
	options: PresetInstallOptions,
): Promise<PresetInstallResult> {
	const { presetDir, userDataDir, agentDir, now = () => new Date() } = options;
	const text = presetDir ? await readFile(join(presetDir, "preset.json"), "utf8").catch(missing) : undefined;
	if (!presetDir || text === undefined) return { status: "absent" };
	const { presetId, presetVersion, packages } = parsePreset(JSON.parse(text));
	const markerPath = join(userDataDir, "preset-install.json");
	const marker = await readMarker(markerPath);
	if (Object.hasOwn(marker.presets, presetId)) return { status: "recorded", presetId };
	const units: Unit[] = [];
	for (const entry of packages) {
		const files = readArchive(await readVerifiedArchive(presetDir, entry));
		units.push(...packageUnits(entry, files).filter(({ name }) => !units.some((unit) => unit.name === name)));
	}
	const modules = join(agentDir, "npm", "node_modules");
	await mkdir(modules, { recursive: true, mode: 0o700 });
	if ((await realpath(modules)) !== join(await realpath(agentDir), "npm", "node_modules"))
		throw new Error("Managed npm root is redirected");
	const placed = new Map<string, Unit>();
	try {
		for (const unit of units) {
			const target = await placeUnit(modules, unit);
			if (target) placed.set(target, unit);
		}
		await register(agentDir, [...placed.values()]);
	} catch (error) {
		await Promise.all([...placed.keys()].map((target) => rm(target, { recursive: true, force: true })));
		throw error;
	}
	const installed = [...placed.values()].map(({ name }) => name);
	marker.presets[presetId] = {
		version: presetVersion,
		installedAt: now().toISOString(),
		packages: installed,
	};
	await writeObject(markerPath, marker);
	const skipped = units.map(({ name }) => name).filter((name) => !installed.includes(name));
	return { status: "installed", presetId, installed, skipped };
}
