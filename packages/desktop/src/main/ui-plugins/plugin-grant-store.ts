import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, parse, relative } from "node:path";
import { consentCovers, JsonStore, JsonStoreCorruptedError, type PluginRuntimeSource } from "@drone/backend";
import type { PluginDirectoryGrant, PluginDirectoryGrantKind } from "@drone/shared";

/**
 * What the user approved for one plugin, remembered across activations:
 * starting its runtime for one package content, and the directories it may
 * use, by category.  Records are bound to both pluginId and canonical source
 * root (`packageRoot`); directories are realpaths at grant time; nothing
 * secret is stored.
 */
interface PluginGrantRecord {
	sourceRoot: string;
	startup?: { contentHash: string };
	directories: Partial<Record<PluginDirectoryGrantKind, { paths: string[]; grantedAt: string }>>;
}

interface PluginGrantFile {
	version: 1;
	plugins: Record<string, PluginGrantRecord>;
}

const kinds: readonly PluginDirectoryGrantKind[] = [
	"state",
	"state-write",
	"files",
	"files-write",
	"binary-state",
	"binary-state-write",
];

const isSingleKind = (kind: PluginDirectoryGrantKind): boolean => !kind.startsWith("files");
const emptyFile = (): PluginGrantFile => ({ version: 1, plugins: {} });

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
}

function parseRecord(value: unknown): PluginGrantRecord {
	if (!value || typeof value !== "object") throw new Error("Invalid plugin grant record");
	const { sourceRoot, startup, directories } = value as Record<string, unknown>;
	if (typeof sourceRoot !== "string" || !isAbsolute(sourceRoot))
		throw new Error("Invalid plugin grant source root");
	const record: PluginGrantRecord = { sourceRoot, directories: {} };
	if (startup !== undefined) {
		const hash = (startup as { contentHash?: unknown } | null)?.contentHash;
		if (typeof hash !== "string" || !hash) throw new Error("Invalid plugin startup grant");
		record.startup = { contentHash: hash };
	}
	if (!directories || typeof directories !== "object") throw new Error("Invalid plugin directory grants");
	for (const [kind, entry] of Object.entries(directories)) {
		const { paths, grantedAt } = (entry ?? {}) as Record<string, unknown>;
		if (
			!kinds.includes(kind as PluginDirectoryGrantKind) ||
			!isStringArray(paths) ||
			paths.length === 0 ||
			(isSingleKind(kind as PluginDirectoryGrantKind) && paths.length !== 1) ||
			!paths.every((path) => isAbsolute(path))
		)
			throw new Error("Invalid plugin directory grant");
		if (typeof grantedAt !== "string") throw new Error("Invalid plugin directory grant time");
		record.directories[kind as PluginDirectoryGrantKind] = { paths: [...paths], grantedAt };
	}
	return record;
}

/** A file that fails this check is corrupted: it is read as no grant at all, so the user is asked again. */
function parseGrantFile(raw: string): PluginGrantFile {
	const value: unknown = JSON.parse(raw);
	const { version, plugins } = (value ?? {}) as Record<string, unknown>;
	if (version !== 1 || !plugins || typeof plugins !== "object" || Array.isArray(plugins))
		throw new Error("Invalid plugin grant file");
	const file = emptyFile();
	for (const [pluginId, record] of Object.entries(plugins)) file.plugins[pluginId] = parseRecord(record);
	return file;
}

const EXPIRED_CODES = new Set(["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "ENAMETOOLONG"]);

/** Never remember or recall a filesystem/drive root, the user's home directory, or an ancestor of home. */
function isBroadRoot(resolved: string, home: string | undefined): boolean {
	if (resolved === parse(resolved).root) return true;
	if (!home) return false;
	const toHome = relative(resolved, home);
	return !isAbsolute(toHome) && !toHome.startsWith("..");
}

function canonicalHome(): Promise<string | undefined> {
	return realpath(homedir()).catch(() => undefined);
}

/** A remembered directory is still valid only while it is an existing non-broad directory whose realpath is itself. */
async function stillGranted(path: string, home: string | undefined): Promise<boolean> {
	if (!isAbsolute(path)) return false;
	try {
		const resolved = await realpath(path);
		if (resolved !== path || isBroadRoot(resolved, home)) return false;
		return (await stat(resolved)).isDirectory();
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code && EXPIRED_CODES.has(code)) return false;
		throw error;
	}
}

/** The kinds whose grant also satisfies a request for `kind`: itself, then its write form. */
function covering(kind: PluginDirectoryGrantKind): readonly PluginDirectoryGrantKind[] {
	return kind.endsWith("-write") ? [kind] : [kind, `${kind}-write` as PluginDirectoryGrantKind];
}

export class PluginGrantStore {
	private readonly store: JsonStore<PluginGrantFile>;

	constructor(path: string) {
		this.store = new JsonStore<PluginGrantFile>({
			path,
			storageId: "desktop-plugin-grants",
			defaultValue: emptyFile,
			mode: 0o600,
			parse: parseGrantFile,
		});
	}

	/** Change the file; a corrupted file grants nothing, so it is replaced rather than kept. */
	private async change(mutate: (file: PluginGrantFile) => void): Promise<void> {
		try {
			await this.store.update((file) => {
				mutate(file);
			});
		} catch (error) {
			if (!(error instanceof JsonStoreCorruptedError)) throw error;
			const file = emptyFile();
			mutate(file);
			await this.store.write(file);
		}
	}

	/** Whether the user already allowed this exact plugin source and content to start. */
	async startupApproved(
		pluginId: string,
		contentHash: string | undefined,
		sourceRoot: string | undefined,
	): Promise<boolean> {
		if (!contentHash || !sourceRoot || !isAbsolute(sourceRoot)) return false;
		const record = (await this.store.read()).plugins[pluginId];
		return record?.sourceRoot === sourceRoot && record.startup?.contentHash === contentHash;
	}

	async rememberStartup(pluginId: string, contentHash: string, sourceRoot: string): Promise<void> {
		if (!contentHash || !isAbsolute(sourceRoot)) return;
		await this.change((file) => {
			const existing = file.plugins[pluginId];
			const record = existing?.sourceRoot === sourceRoot ? existing : { sourceRoot, directories: {} };
			record.startup = { contentHash };
			file.plugins[pluginId] = record;
		});
	}

	/**
	 * The remembered directories for a requested category and plugin source root,
	 * or undefined when the user must be asked.  A grant whose directory was
	 * removed, moved, replaced by a link resolving elsewhere, or tampered into a
	 * broad system/home root has expired and is dropped.
	 */
	async recall(
		pluginId: string,
		kind: PluginDirectoryGrantKind,
		sourceRoot: string,
	): Promise<readonly string[] | undefined> {
		if (!sourceRoot || !isAbsolute(sourceRoot)) return undefined;
		const record = (await this.store.read()).plugins[pluginId];
		if (!record || record.sourceRoot !== sourceRoot) return undefined;
		const home = await canonicalHome();
		for (const candidate of covering(kind)) {
			const entry = record.directories[candidate];
			if (!entry) continue;
			const countOk = !isSingleKind(kind) || entry.paths.length === 1;
			const valid = countOk
				? await Promise.all(entry.paths.map((path) => stillGranted(path, home)))
				: [false];
			if (valid.every(Boolean)) return entry.paths;
			await this.revoke(pluginId, candidate);
		}
		return undefined;
	}

	/** Remember realpaths the user just granted; refuses to persist broad system/home roots. */
	async remember(
		pluginId: string,
		kind: PluginDirectoryGrantKind,
		paths: readonly string[],
		sourceRoot: string,
	): Promise<void> {
		if (!isAbsolute(sourceRoot)) throw new Error("A directory grant needs a canonical plugin source root");
		if (paths.length === 0 || (isSingleKind(kind) && paths.length !== 1))
			throw new Error("A directory grant needs a valid directory selection");
		const home = await canonicalHome();
		const valid = await Promise.all(paths.map((path) => stillGranted(path, home)));
		if (!valid.every(Boolean)) return;
		await this.change((file) => {
			const existing = file.plugins[pluginId];
			const record = existing?.sourceRoot === sourceRoot ? existing : { sourceRoot, directories: {} };
			record.directories[kind] = { paths: [...paths], grantedAt: new Date().toISOString() };
			file.plugins[pluginId] = record;
		});
	}

	async list(): Promise<PluginDirectoryGrant[]> {
		const grants: PluginDirectoryGrant[] = [];
		for (const [pluginId, record] of Object.entries((await this.store.read()).plugins))
			for (const kind of kinds) {
				const entry = record.directories[kind];
				if (entry) grants.push({ pluginId, kind, paths: [...entry.paths], grantedAt: entry.grantedAt });
			}
		return grants;
	}

	async revoke(pluginId: string, kind: PluginDirectoryGrantKind): Promise<void> {
		await this.change((file) => {
			const record = file.plugins[pluginId];
			if (record) delete record.directories[kind];
		});
	}

	/**
	 * Settle what the user answered while a candidate package ran from its
	 * staging root: carried to the root the same content was published at, or
	 * dropped.  A record already bound elsewhere is left alone.
	 */
	async settleCandidate(pluginId: string, candidateRoot: string, publishedRoot?: string): Promise<void> {
		await this.change((file) => {
			const record = file.plugins[pluginId];
			if (record?.sourceRoot !== candidateRoot) return;
			if (publishedRoot && isAbsolute(publishedRoot)) record.sourceRoot = publishedRoot;
			else delete file.plugins[pluginId];
		});
	}

	/** Uninstalling a plugin forgets everything the user granted it. */
	async forget(pluginId: string): Promise<void> {
		await this.change((file) => {
			delete file.plugins[pluginId];
		});
	}
}

/**
 * Whether starting this plugin's runtime was already approved for its current
 * content: by the install-time policy approval, or by an earlier start of the
 * same source root and content.  A content change voids both, so the user is
 * asked again.
 */
export async function startupPreapproved(
	store: PluginGrantStore,
	source: PluginRuntimeSource,
): Promise<boolean> {
	if (!source.contentHash) return false;
	if (source.policyConsent && consentCovers(source.policyConsent, source)) return true;
	return store.startupApproved(source.pluginId, source.contentHash, source.packageRoot);
}
