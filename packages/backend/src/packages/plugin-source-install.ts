import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	type ConfiguredPackageInfo,
	DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES,
	isPackageName,
	isPackageVersion,
	npmPackageName,
	type PackageLifecycleReceipt,
	type PackageSourceInstallResult,
	type PackageSourcePreview,
	type PackageSourceRecord,
	type PackageSourceRequest,
} from "@drone/shared";
import { JsonStore } from "../json-store";
import { isFirstPartyPackageName, isInternalDroneScope } from "./first-party-releases";
import {
	copySingleFile,
	copySourceTree,
	fetchGitSnapshot,
	hashTree,
	type TreeStats,
	validateGitRef,
	validateGitUrl,
} from "./source-tree";

/**
 * Owner decision 2026-12-02 (docs/plugin-hot-reload-plan.md H1): third-party Pi packages may come
 * from git or a local path. They are previewed, re-resolved against the confirmed integrity, copied
 * into `<agentDir>/drone-sources/` (never loaded in place), recorded, and only then handed to the
 * normal package lifecycle as a local source. First-party names are refused so nothing can bypass
 * Release SHA verification; the code still loads through the regular third-party sandbox.
 */
type SourceRequest = PackageSourceRequest;
type InstallLocal = (packageName: string, path: string) => Promise<PackageLifecycleReceipt>;
type Manifest = Omit<
	PackageSourcePreview,
	"contentSha256" | "integrity" | "files" | "bytes" | "conflict" | "kind" | "source" | "ref" | "commit"
>;
type Snapshot = { commit?: string; stats: TreeStats; manifest: Manifest; contentSha256: string };
type RecordState = { version: 1; records: PackageSourceRecord[] };

export interface PackageSourceInstallerOptions {
	readonly agentDir: string;
	/** Installs runtime `dependencies` of a staged git package with lifecycle scripts disabled. */
	readonly installDependencies?: (directory: string) => Promise<void>;
	/** Pi resource discovery; the package must expose at least one extension/skill/prompt/theme. */
	readonly hasPiResources: (path: string) => Promise<boolean>;
	readonly isBuiltinPackage?: (name: string) => boolean;
}

function within(root: string, path: string): boolean {
	const rel = relative(root, path);
	return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function stringList(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function normalizeSourceRequest(request: SourceRequest): SourceRequest {
	if (request.kind === "git") {
		const ref = validateGitRef(request.ref);
		return { kind: "git", url: validateGitUrl(request.url), ...(ref ? { ref } : {}) };
	}
	if (!isAbsolute(request.path) || request.path.includes("\0"))
		throw new Error("Local plugin path must be absolute");
	return { kind: "local", path: resolve(request.path) };
}

export class PackageSourceInstaller {
	private readonly root: string;
	private readonly records: JsonStore<RecordState>;

	constructor(private readonly options: PackageSourceInstallerOptions) {
		this.root = join(options.agentDir, "drone-sources");
		this.records = new JsonStore<RecordState>({
			path: join(this.root, "records.json"),
			storageId: "agent-package-sources",
			defaultValue: () => ({ version: 1, records: [] }),
			mode: 0o600,
		});
	}

	list(): PackageSourceRecord[] {
		return this.records.readStrictSync().records;
	}

	async preview(
		request: SourceRequest,
		configured: readonly ConfiguredPackageInfo[],
	): Promise<PackageSourcePreview> {
		const normalized = normalizeSourceRequest(request);
		const temporary = await realpath(await mkdtemp(join(tmpdir(), "drone-plugin-preview-")));
		try {
			const snapshot = await this.snapshot(normalized, join(temporary, "package"));
			return {
				...identityOf(normalized, snapshot),
				...snapshot.manifest,
				files: snapshot.stats.files,
				bytes: snapshot.stats.bytes,
				conflict: this.conflictFor(snapshot.manifest.packageName, configured),
			};
		} finally {
			await rm(temporary, { recursive: true, force: true });
		}
	}

	async install(
		request: SourceRequest,
		integrity: string,
		configured: readonly ConfiguredPackageInfo[],
		installLocal: InstallLocal,
	): Promise<PackageSourceInstallResult> {
		const normalized = normalizeSourceRequest(request);
		const root = await this.ensureRoot();
		const stage = join(root, `.stage-${randomUUID()}`);
		try {
			const snapshot = await this.snapshot(normalized, stage);
			const identity = identityOf(normalized, snapshot);
			if (identity.integrity !== integrity)
				throw new Error(
					"The plugin source changed since it was previewed; preview it again before installing",
				);
			const conflict = this.conflictFor(identity.packageName, configured);
			if (conflict)
				throw new Error(`A package named ${identity.packageName} is already installed (${conflict.source})`);
			if (normalized.kind === "git" && snapshot.manifest.dependencies.length)
				await this.installDependencies(stage);
			const installPath = await this.promote(stage, identity);
			const record = await this.writeRecord({
				...identity,
				installPath,
				installedAt: new Date().toISOString(),
			});
			const receipt = await installLocal(identity.packageName, installPath);
			if (receipt.status !== "succeeded") await this.discard(installPath);
			return receipt.status === "succeeded" ? { receipt, record } : { receipt };
		} finally {
			await rm(stage, { recursive: true, force: true });
		}
	}

	/**
	 * Absolute staged path for a configured source, or undefined when it is not one of ours. Pi stores
	 * user-scope local sources relative to the agent dir but matches removal input against the cwd.
	 */
	stagedPath(source: string, scope: ConfiguredPackageInfo["scope"]): string | undefined {
		if (scope !== "user" || npmPackageName(source) || source.includes("\0")) return undefined;
		const path = resolve(this.options.agentDir, source);
		return within(this.root, path) ? path : undefined;
	}

	/** Remove the staged copy and record of a removed source; anything outside the root is left alone. */
	async discard(path: string): Promise<void> {
		if (!isAbsolute(path) || !within(this.root, path)) return;
		await this.records.update((state) => {
			state.records = state.records.filter((record) => record.installPath !== path);
		});
		await rm(path, { recursive: true, force: true });
	}

	private conflictFor(
		name: string,
		configured: readonly ConfiguredPackageInfo[],
	): ConfiguredPackageInfo | null {
		const nameOf = ({ source, scope }: ConfiguredPackageInfo) => {
			const npm = npmPackageName(source);
			if (npm) return npm;
			if (!isAbsolute(source) && scope !== "user") return undefined;
			return packageNameAt(resolve(this.options.agentDir, source));
		};
		return configured.find((entry) => nameOf(entry) === name) ?? null;
	}

	private async ensureRoot(): Promise<string> {
		await mkdir(this.root, { recursive: true, mode: 0o700 });
		if ((await realpath(this.root)) !== resolve(this.root))
			throw new Error("Plugin source root is redirected");
		return this.root;
	}

	private async installDependencies(directory: string): Promise<void> {
		if (!this.options.installDependencies)
			throw new Error("Dependency installation is unavailable in this host");
		await this.options.installDependencies(directory);
	}

	private async snapshot(request: SourceRequest, directory: string): Promise<Snapshot> {
		const { stats, commit } = await takeSnapshot(request, directory);
		const manifest = await readManifest(directory);
		this.assertThirdParty(manifest.packageName);
		if (!(await this.options.hasPiResources(directory)))
			throw new Error("The source does not declare any Pi extension, skill, prompt or theme");
		const contentSha256 = await hashTree(directory, request.kind === "git" ? ["node_modules"] : []);
		return { stats, manifest, contentSha256, ...(commit ? { commit } : {}) };
	}

	private assertThirdParty(name: string): void {
		if (
			isFirstPartyPackageName(name) ||
			isInternalDroneScope(name) ||
			DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES.includes(name) ||
			this.options.isBuiltinPackage?.(name)
		)
			throw new Error(
				`${name} is a first-party Drone package name; install it from its verified Release instead`,
			);
	}

	private async promote(stage: string, identity: ReturnType<typeof identityOf>): Promise<string> {
		const slug = identity.packageName.replace(/^@/u, "").replace(/[^a-z0-9.-]+/giu, "-");
		const installPath = join(this.root, `${slug}-${identity.integrity.slice(0, 12)}`);
		if (existsSync(installPath)) throw new Error("This plugin source is already staged; remove it first");
		await rename(stage, installPath);
		const skip = identity.kind === "git" ? ["node_modules"] : [];
		if ((await hashTree(installPath, skip)) !== identity.contentSha256) {
			await rm(installPath, { recursive: true, force: true });
			throw new Error("Staged plugin files could not be verified");
		}
		return installPath;
	}

	private async writeRecord(record: PackageSourceRecord): Promise<PackageSourceRecord> {
		await this.records.update((state) => {
			state.records = [...state.records.filter((item) => item.installPath !== record.installPath), record];
		});
		const stored = this.list().find((item) => item.installPath === record.installPath);
		if (stored?.integrity !== record.integrity || stored.contentSha256 !== record.contentSha256) {
			await rm(record.installPath, { recursive: true, force: true });
			throw new Error("Plugin source record could not be read back");
		}
		return stored;
	}
}

async function takeSnapshot(
	request: SourceRequest,
	directory: string,
): Promise<{ stats: TreeStats; commit?: string }> {
	if (request.kind === "local") {
		const info = await stat(request.path).catch(() => {
			throw new Error("Local plugin path does not exist");
		});
		return {
			stats: info.isFile()
				? await copySingleFile(request.path, directory)
				: await copySourceTree(request.path, directory),
		};
	}
	const clone = await realpath(await mkdtemp(join(tmpdir(), "drone-plugin-git-")));
	try {
		const commit = await fetchGitSnapshot(request.url, request.ref, clone);
		return { stats: await copySourceTree(clone, directory), commit };
	} finally {
		await rm(clone, { recursive: true, force: true });
	}
}

/** Ensure every relative Pi manifest entry stays strictly inside the package directory. */
function assertContainedPiEntries(directory: string, field: string, entries: readonly string[]): void {
	const root = resolve(directory);
	for (const entry of entries) {
		if (entry.includes("\0") || isAbsolute(entry) || /^[A-Za-z]:[\\/]/u.test(entry))
			throw new Error(`package.json pi.${field} entry must stay inside the package: ${entry}`);
		const target = resolve(root, entry);
		const rel = relative(root, target);
		if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`))
			throw new Error(`package.json pi.${field} entry escapes the package: ${entry}`);
	}
}

async function readManifest(directory: string): Promise<Manifest> {
	const path = join(directory, "package.json");
	if (!existsSync(path)) throw new Error("A plugin directory must contain package.json");
	const value: unknown = JSON.parse(await readFile(path, "utf8"));
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("package.json must be an object");
	const manifest = value as Record<string, unknown>;
	const { name, version, description } = manifest;
	if (!isPackageName(name)) throw new Error("package.json has no valid package name");
	if (version !== undefined && !isPackageVersion(version)) throw new Error("package.json version is invalid");
	if (manifest.drone !== undefined || existsSync(join(directory, "plugin.manifest.json")))
		throw new Error("Drone host/desktop declarations are only supported for verified npm installs");
	const pi = (manifest.pi && typeof manifest.pi === "object" ? manifest.pi : {}) as Record<string, unknown>;
	const extensions =
		pi.extensions === undefined && existsSync(join(directory, "extensions"))
			? ["extensions/"]
			: stringList(pi.extensions);
	const skills =
		pi.skills === undefined && existsSync(join(directory, "skills")) ? ["skills/"] : stringList(pi.skills);
	assertContainedPiEntries(directory, "extensions", extensions);
	assertContainedPiEntries(directory, "skills", skills);
	assertContainedPiEntries(directory, "prompts", stringList(pi.prompts));
	assertContainedPiEntries(directory, "themes", stringList(pi.themes));
	const dependencies =
		manifest.dependencies && typeof manifest.dependencies === "object"
			? Object.keys(manifest.dependencies)
			: [];
	return {
		packageName: name,
		...(typeof version === "string" ? { version } : {}),
		...(typeof description === "string" ? { description: description.slice(0, 1000) } : {}),
		extensions,
		skills,
		dependencies,
	};
}

function identityOf(request: SourceRequest, snapshot: Snapshot) {
	const { packageName, version } = snapshot.manifest;
	const source = request.kind === "git" ? request.url : request.path;
	const integrity = request.kind === "git" ? snapshot.commit : snapshot.contentSha256;
	if (!integrity) throw new Error("Git source did not resolve to a commit");
	return {
		packageName,
		...(version ? { version } : {}),
		kind: request.kind,
		source,
		...(request.kind === "git" && request.ref ? { ref: request.ref } : {}),
		...(snapshot.commit ? { commit: snapshot.commit } : {}),
		contentSha256: snapshot.contentSha256,
		integrity,
	};
}

/** Name declared by an installed local package (directory or single file's package root). */
function packageNameAt(path: string): string | undefined {
	const manifest = join(path, "package.json");
	if (!existsSync(manifest)) return undefined;
	try {
		const { name } = JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown };
		return typeof name === "string" ? name : undefined;
	} catch {
		return undefined;
	}
}
