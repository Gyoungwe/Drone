import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type CatalogPackageType,
	type CatalogSearchResult,
	type ConfiguredPackageInfo,
	DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES,
	isPackageName,
	isPackageVersion,
	npmPackageName,
	type PackageLifecycleOperation,
	type PackageLifecycleReceipt,
	type PackageSourceInstallResult,
	type PackageSourcePreview,
	type PackageSourceRecord,
	type PackageSourceRequest,
	type ThirdPartyNpmUpdateInfo,
	type ThirdPartyNpmUpdateResult,
} from "@drone/shared";
import { BUNDLED_EXTENSIONS } from "../extensions/bundled";
import { createLogger } from "../log";
import { fetchPackageCatalog } from "../packages/catalog";
import {
	type FirstPartyReleaseResolver,
	isFirstPartyPackageName,
	isInternalDroneScope,
} from "../packages/first-party-releases";
import type { PackageSourceInstaller } from "../packages/plugin-source-install";
import {
	checkThirdPartyNpmUpdates as runCheckThirdPartyNpmUpdates,
	updateThirdPartyNpmPackage as runUpdateThirdPartyNpmPackage,
} from "../packages/third-party-npm-updates";
import type { RegisteredSession, SessionRegistry } from "../session/registry";
import type { SessionTraces } from "../session/traces";
import { packageHasPiResources } from "../session-engine/package-resources";
import {
	deferPackageSessions,
	failPackageOperation,
	packageEvent,
	recordPackageLifecycle,
	relevantPackageSessions,
} from "./package-lifecycle";
import type { SessionPackageVersions } from "./session-package-versions";

const log = createLogger("backend");

export { NPM_NOT_FOUND_SENTINEL } from "@drone/shared";
export { isNpmSpawnEnoent } from "./package-lifecycle";

type PackageScope = PackageLifecycleReceipt["scope"];

/** Minimal package-manager boundary kept free of Pi SDK runtime imports. */
export interface PackageManager {
	listConfiguredPackages(): readonly ConfiguredPackageInfo[];
	installAndPersist(source: string, options?: { local?: boolean }): Promise<void>;
	update?(source?: string): Promise<void>;
	removeAndPersist(source: string, options?: { local?: boolean }): Promise<boolean>;
	setProgressCallback?(callback: ((event: PackageManagerProgressEvent) => void) | undefined): void;
	getInstalledPath?(source: string, scope: PackageScope): string | undefined;
	refresh?(): Promise<void>;
}

export interface PackageManagerProgressEvent {
	/** Pi 1.7.0 adds `result` (e.g. one changed package after update); the lifecycle receipt ignores it. */
	type: "start" | "progress" | "complete" | "error" | "result";
	action: "install" | "remove" | "update" | "clone" | "pull";
	source: string;
	message?: string;
}

export type PackageManagerFactory = (cwd: string) => PackageManager;

export interface PackageServiceDependencies {
	registry: SessionRegistry;
	defaultCwd?: string;
	traces?: Pick<SessionTraces, "recordCustom">;
	packageVersions?: SessionPackageVersions;
	packageManagerFactory: PackageManagerFactory;
	firstPartyReleaseResolver?: FirstPartyReleaseResolver;
	/** Read-only packages the host ships; they cannot be installed, updated or removed. */
	isBuiltinPackage?: (name: string) => boolean;
	/** git / local-path third-party packages (owner decision 2026-12-02). */
	sourceInstaller?: PackageSourceInstaller;
	/** Custom fetch implementation (e.g. Electron net.fetch for system proxy support). */
	fetchImpl?: typeof fetch;
	/** Verify whether a project directory is trusted before project-scoped mutations. */
	isProjectTrusted?: (cwd: string) => boolean;
}

export interface PackageServicePort {
	searchPackages(query: string, type?: CatalogPackageType | "", page?: number): Promise<CatalogSearchResult>;
	listConfiguredPackages(): Promise<ConfiguredPackageInfo[]>;
	/** Install exactly the version the user confirmed (`npm:<name>@<version>`, user scope). */
	installPackage(name: string, version: string): Promise<PackageLifecycleReceipt>;
	updatePackage(name: string): Promise<PackageLifecycleReceipt>;
	rollbackPackage(name: string, version: string): Promise<PackageLifecycleReceipt>;
	removePackage(source: string, scope: PackageScope): Promise<PackageLifecycleReceipt>;
	previewPluginSource?(request: PackageSourceRequest): Promise<PackageSourcePreview>;
	installPluginSource?(request: PackageSourceRequest, integrity: string): Promise<PackageSourceInstallResult>;
	listPluginSources?(): Promise<PackageSourceRecord[]>;
	checkThirdPartyNpmUpdates?(cwd?: string): Promise<ThirdPartyNpmUpdateInfo[]>;
	updateThirdPartyNpmPackage?(
		source: string,
		scope: PackageScope,
		cwd?: string,
	): Promise<ThirdPartyNpmUpdateResult>;
}

export class PackageService implements PackageServicePort {
	private packageManager: PackageManager | undefined;
	private mutating = false;

	constructor(private readonly deps: PackageServiceDependencies) {}

	private getPackageManager(): PackageManager {
		this.packageManager ??= this.deps.packageManagerFactory(this.deps.defaultCwd || process.cwd());
		return this.packageManager;
	}

	async searchPackages(
		query: string,
		type?: CatalogPackageType | "",
		page?: number,
	): Promise<CatalogSearchResult> {
		return fetchPackageCatalog({ query, type: type || undefined, page }, this.deps.fetchImpl);
	}

	async listConfiguredPackages(): Promise<ConfiguredPackageInfo[]> {
		const packages = this.getPackageManager().listConfiguredPackages();
		return packages.map(({ source, scope }) => ({ source, scope }));
	}

	async installPackage(name: string, version: string): Promise<PackageLifecycleReceipt> {
		return this.runOperation("install", name, `npm:${name}@${version}`, "user");
	}

	async updatePackage(name: string): Promise<PackageLifecycleReceipt> {
		return this.runOperation("update", name, `npm:${name}`, undefined);
	}

	async rollbackPackage(name: string, version: string): Promise<PackageLifecycleReceipt> {
		return this.runOperation("rollback", name, `npm:${name}@${version}`, undefined);
	}

	async removePackage(source: string, scope: PackageScope): Promise<PackageLifecycleReceipt> {
		const staged = this.deps.sourceInstaller?.stagedPath(source, scope);
		const target = staged ?? source;
		const receipt = await this.runOperation("remove", npmPackageName(target) ?? target, target, scope);
		if (staged && receipt.status === "succeeded") await this.deps.sourceInstaller?.discard(staged);
		return receipt;
	}

	async previewPluginSource(request: PackageSourceRequest): Promise<PackageSourcePreview> {
		return this.sources().preview(request, await this.configuredForSources());
	}

	async installPluginSource(
		request: PackageSourceRequest,
		integrity: string,
	): Promise<PackageSourceInstallResult> {
		const install = (name: string, path: string) => this.runOperation("install", name, path, "user");
		return this.sources().install(request, integrity, await this.configuredForSources(), install);
	}

	async listPluginSources(): Promise<PackageSourceRecord[]> {
		return this.deps.sourceInstaller?.list() ?? [];
	}

	checkThirdPartyNpmUpdates(cwd?: string) {
		return runCheckThirdPartyNpmUpdates(this.deps, cwd);
	}

	async updateThirdPartyNpmPackage(source: string, scope: PackageScope, cwd?: string) {
		if (this.mutating) throw new Error("A package mutation is already in progress");
		this.mutating = true;
		try {
			return await runUpdateThirdPartyNpmPackage(this.deps, source, scope, cwd);
		} finally {
			this.mutating = false;
		}
	}

	private sources(): PackageSourceInstaller {
		if (!this.deps.sourceInstaller)
			throw new Error("git / local plugin sources are unavailable in this host");
		return this.deps.sourceInstaller;
	}

	private async configuredForSources(): Promise<ConfiguredPackageInfo[]> {
		await this.getPackageManager().refresh?.();
		return this.listConfiguredPackages();
	}

	private assertInstallableName(name: string): void {
		if (!isPackageName(name))
			throw Object.assign(new Error(`Invalid package name: ${name}`), { code: "invalid-source" });
	}

	private assertNotBuiltin(name: string): void {
		if (this.deps.isBuiltinPackage?.(name) || DRONE_BUILTIN_PLUGIN_PACKAGE_NAMES.includes(name))
			throw Object.assign(new Error(`Built-in package cannot be changed: ${name}`), { code: "builtin" });
	}

	/**
	 * The bundled pure Pi extensions are pinned by the installer lock; a user-level copy would load
	 * twice. An old copy may still be removed.
	 */
	private assertNotBundled(name: string): void {
		if (BUNDLED_EXTENSIONS.some((bundled) => bundled.name === name))
			throw Object.assign(new Error(`${name} ships with Drone at its locked version`), { code: "builtin" });
	}

	private assertPackageVersion(version: string): void {
		if (!isPackageVersion(version))
			throw Object.assign(new Error(`Invalid package version: ${version}`), { code: "invalid-source" });
	}

	private configuredScope(manager: PackageManager, name: string): PackageScope | undefined {
		return manager.listConfiguredPackages().find(({ source }) => npmPackageName(source) === name)?.scope;
	}

	private installedVersion(manager: PackageManager, receipt: PackageLifecycleReceipt): string | undefined {
		const installedPath = manager.getInstalledPath?.(receipt.source, receipt.scope);
		if (!installedPath) return undefined;
		try {
			const text = readFileSync(join(installedPath, "package.json"), "utf8");
			const { version } = JSON.parse(text) as { version?: unknown };
			return typeof version === "string" && version.length > 0 ? version : undefined;
		} catch {
			return undefined;
		}
	}

	private async resolveOperationSource(receipt: PackageLifecycleReceipt, requestedVersion?: string) {
		const { operation, packageName } = receipt;
		const offered = isFirstPartyPackageName(packageName);
		if (operation === "remove" || (!offered && !isInternalDroneScope(packageName))) return requestedVersion;
		const resolve = this.deps.firstPartyReleaseResolver;
		if (!offered || !resolve)
			throw Object.assign(new Error("No first-party release source is available"), { code: "unavailable" });
		const release = await resolve(packageName, requestedVersion);
		receipt.source = release.installSource;
		return release.version;
	}

	private async runOperation(
		operation: PackageLifecycleOperation,
		packageName: string,
		source: string,
		scope: PackageScope | undefined,
	): Promise<PackageLifecycleReceipt> {
		const receipt: PackageLifecycleReceipt = {
			operation,
			packageName,
			source,
			scope: scope ?? "user",
			status: "succeeded",
			effect: "current-session",
			events: [],
		};
		if (this.mutating)
			return failPackageOperation(receipt, new Error("A package mutation is already in progress"));
		const observed = new Map<RegisteredSession, number>();
		const observeStages = () => {
			if (this.deps.traces)
				recordPackageLifecycle(this.deps.traces, receipt, this.affectedSessions(receipt), observed);
		};
		this.mutating = true;
		try {
			this.assertNotBuiltin(packageName);
			if (operation !== "remove") this.assertNotBundled(packageName);
			const npm = source.startsWith("npm:");
			if (npm) this.assertInstallableName(packageName);
			const pinned = npm && (operation === "install" || operation === "rollback");
			const requestedVersion = pinned ? source.slice(packageName.length + 5) : undefined;
			if (requestedVersion !== undefined) this.assertPackageVersion(requestedVersion);
			const expectedVersion = await this.resolveOperationSource(receipt, requestedVersion);
			const manager = this.getPackageManager();
			await manager.refresh?.();
			receipt.scope = scope ?? this.configuredScope(manager, packageName) ?? "user";
			await this.runLegacy(receipt, manager, expectedVersion);
			return receipt;
		} catch (err) {
			return failPackageOperation(receipt, err);
		} finally {
			this.mutating = false;
			observeStages();
		}
	}

	private affectedSessions(receipt: PackageLifecycleReceipt) {
		return relevantPackageSessions(
			this.deps.registry,
			receipt,
			this.deps.packageVersions?.workspace ?? this.deps.defaultCwd ?? process.cwd(),
		);
	}

	private async runLegacy(
		receipt: PackageLifecycleReceipt,
		manager: PackageManager,
		expectedVersion?: string,
	): Promise<void> {
		const { packageVersions } = this.deps;
		const { source, scope, operation } = receipt;
		const hasPi = async () => {
			const path = manager.getInstalledPath?.(source, scope);
			return path ? packageHasPiResources(path) : false;
		};
		const mutate = async () => {
			const previousPi = await hasPi();
			const restore = this.installProgressCallback(manager, receipt);
			try {
				await this.applyLegacyOperation(receipt, manager, expectedVersion);
			} finally {
				restore();
			}
			const hasNext = operation !== "remove" && (await hasPi());
			const sessionScoped = previousPi || hasNext;
			packageVersions?.settle(receipt, sessionScoped, hasNext);
			if (sessionScoped) deferPackageSessions(receipt, this.affectedSessions(receipt));
			return sessionScoped;
		};
		const sessionScoped = await (packageVersions ? packageVersions.withSelection(mutate) : mutate());
		if (!sessionScoped) await this.reloadSessions(receipt);
	}

	private async applyLegacyOperation(
		receipt: PackageLifecycleReceipt,
		manager: PackageManager,
		expectedVersion?: string,
	): Promise<void> {
		const { operation, source, scope } = receipt;
		const previousVersion = this.installedVersion(manager, receipt);
		if (previousVersion) receipt.previousVersion = previousVersion;
		if (operation === "remove") {
			if (!(await manager.removeAndPersist(source, { local: scope === "project" })))
				throw Object.assign(new Error("Package is not installed"), { code: "not-installed" });
			receipt.events.push(packageEvent("disabled"));
			return;
		}
		if (operation === "update" && expectedVersion === undefined) {
			if (!manager.update) throw new Error("Package updates are unavailable in this host");
			await manager.update(source);
			if (previousVersion && this.installedVersion(manager, receipt) === previousVersion)
				await manager.installAndPersist(source);
		} else {
			if (operation !== "install" && !previousVersion)
				throw Object.assign(new Error("Package is not installed"), { code: "not-installed" });
			if (scope === "project" && source.startsWith(`npm:${receipt.packageName}@file://`))
				await manager.installAndPersist(source, { local: true });
			else await manager.installAndPersist(source);
		}
		receipt.version = this.installedVersion(manager, receipt);
		if (expectedVersion !== undefined && receipt.version !== expectedVersion)
			throw new Error("Installed package version could not be verified");
		receipt.events.push(packageEvent(operation === "rollback" ? "rolled_back" : "enabled"));
	}

	private installProgressCallback(manager: PackageManager, receipt: PackageLifecycleReceipt): () => void {
		if (!manager.setProgressCallback) return () => {};
		manager.setProgressCallback((progress) => {
			if (progress.action === "remove") return;
			if (progress.type === "start") receipt.events.push(packageEvent("staged"));
			if (progress.type === "complete") receipt.events.push(packageEvent("verified"));
		});
		return () => manager.setProgressCallback?.(undefined);
	}

	private async reloadSessions(receipt: PackageLifecycleReceipt): Promise<void> {
		const reloaded: string[] = [];
		const deferred: string[] = [];
		for (const entry of this.affectedSessions(receipt)) {
			if (entry.session.isStreaming) {
				log.info("skip reload while streaming", entry.session.sessionId);
				deferred.push(entry.session.sessionId);
				continue;
			}
			try {
				await entry.session.reload();
				reloaded.push(entry.session.sessionId);
			} catch (err) {
				log.warn("session reload failed", entry.session.sessionId, err);
				deferred.push(entry.session.sessionId);
			}
		}
		if (reloaded.length) {
			receipt.reloadedSessionIds = reloaded;
			for (const sessionId of reloaded) receipt.events.push(packageEvent("reloaded", sessionId));
		}
		if (deferred.length) {
			receipt.deferredSessionIds = deferred;
			receipt.effect = "app-restart";
			for (const sessionId of deferred) receipt.events.push(packageEvent("reload_deferred", sessionId));
		}
	}
}
