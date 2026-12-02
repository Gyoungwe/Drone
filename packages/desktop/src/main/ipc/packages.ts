import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { BackendServices, SessionServicePort } from "@drone/backend";
import { type PackageLifecycleReceipt, PackagesContract } from "@drone/shared";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { IpcMainInvokeEvent } from "electron";
import {
	type PluginHostDeclaration,
	type PluginHostLoaderDiscovery,
	requiresPluginHostRestart,
} from "../optional-plugin-hosts";
import { latestPackageVersions, registryPluginMetadata } from "../package-versions";
import { CandidateGrantSettlement } from "../ui-plugins/candidate-grants";
import { discoverInstalledPackages } from "../ui-plugins/installed-package-sources";
import type { UiPluginManager } from "../ui-plugins/manager";
import type { PluginGrantStore } from "../ui-plugins/plugin-grant-store";
import type {
	DesktopRuntimeBridge,
	DesktopRuntimeOwner,
	DesktopRuntimeSource,
} from "../ui-plugins/runtime-bridge";
import { bindContract, type ContractImplementation } from "./bind-contract";

type MutationHost = NonNullable<Parameters<BackendServices["packages"]["updatePackage"]>[1]>;
/** A mutation host that settles what its candidate probe recorded once the operation's receipt is known. */
export type DesktopMutationHost = MutationHost & {
	settle(receipt: PackageLifecycleReceipt | undefined): Promise<void>;
};
type PackageDeclaration = PluginHostDeclaration & {
	entrypoints?: { host?: string; worker?: string; desktopRuntime?: string };
};
type PackageServices = Pick<BackendServices, "packages">;

function contains(root: string, path: string): boolean {
	const suffix = relative(root, path);
	return !isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`);
}

async function readPackageMetadata<T>(root: string, filename: string): Promise<T | undefined> {
	try {
		const value: unknown = JSON.parse(await readFile(join(root, filename), "utf8"));
		if (!value || typeof value !== "object" || Array.isArray(value))
			throw new Error("Invalid package metadata");
		return value as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}
}

async function verifyPackageOutputs(root: string): Promise<void> {
	const build = await readPackageMetadata<{ outputs: Record<string, unknown> }>(root, "build-manifest.json");
	if (!build) return;
	for (const [entry, expected] of Object.entries(build.outputs)) {
		const file = await realpath(join(root, entry));
		if (
			typeof expected !== "string" ||
			!/^[0-9a-f]{64}$/u.test(expected) ||
			isAbsolute(entry) ||
			!contains(root, file)
		)
			throw new Error("Invalid package output integrity declaration");
		if (
			createHash("sha256")
				.update(await readFile(file))
				.digest("hex") !== expected
		)
			throw new Error("Package output failed integrity verification");
	}
}

async function inspectPackage(
	{ modules, path, packageName, scope }: Parameters<MutationHost["inspect"]>[0],
	bootLoaders: readonly PluginHostLoaderDiscovery[],
	candidate?: boolean,
) {
	const root = await realpath(path);
	const manifest =
		(await readPackageMetadata<PackageDeclaration>(root, "plugin.manifest.json")) ??
		(await readPackageMetadata<{ drone?: PackageDeclaration }>(root, "package.json"))?.drone;
	const { host, worker, desktopRuntime } = manifest?.entrypoints ?? {};
	const found = await discoverInstalledPackages(modules);
	const sources = found.flatMap((entry) =>
		"error" in entry || !entry.runtime || !contains(root, entry.packageRoot) ? [] : [entry.runtime],
	);
	if (
		desktopRuntime !== undefined &&
		!sources.some((source) => source.pluginId === packageName && source.packageRoot === root)
	)
		throw new Error("The declared package worker could not be verified");
	for (const entry of [host, worker]) {
		if (entry === undefined) continue;
		const file = await realpath(join(root, entry));
		if (isAbsolute(entry) || !contains(root, file) || !(await stat(file)).isFile())
			throw new Error("Invalid package worker entrypoint");
	}
	for (const source of sources) await verifyPackageOutputs(source.packageRoot);
	if (!sources.length && (host || worker)) await verifyPackageOutputs(root);
	return {
		sources,
		restart: requiresPluginHostRestart(root, scope, bootLoaders, candidate ? manifest : undefined),
	};
}

export function packageMutationHost(
	manager: UiPluginManager,
	runtime: DesktopRuntimeBridge,
	owner: DesktopRuntimeOwner,
	grants: PluginGrantStore,
	bootLoaders: readonly PluginHostLoaderDiscovery[] = [],
): DesktopMutationHost {
	const candidateGrants = new CandidateGrantSettlement(grants);
	return {
		inspect: (location, candidate) => {
			if (candidate) candidateGrants.stagedAt(location.modules);
			return inspectPackage(location, bootLoaders, candidate);
		},
		transition: (location, previous, action) => {
			candidateGrants.publishesTo(location.modules);
			return runtime.withPackageTransition(
				location.path,
				(source) =>
					contains(location.path, source.packageRoot) ||
					previous.some((item) => item.packageRoot === source.packageRoot),
				owner,
				action,
			);
		},
		probe: async (sources, _directory, occupiedTools, quarantine) => {
			const names = new Set(occupiedTools);
			for (const source of sources) {
				await candidateGrants.probing(source);
				const current = () => manager.runtimeSourceCurrent(source);
				const registry = runtime.packageProbeRegistry(source, owner, current);
				await verifyCandidateWorker(registry, source, names, current, quarantine);
			}
		},
		rescan: async ({ scope, modules }) => {
			await manager.scanAll(scope === "project" ? modules : undefined);
		},
		settle: (receipt) => candidateGrants.settle(receipt?.status === "succeeded"),
	};
}

async function verifyCandidateWorker(
	registry: ReturnType<DesktopRuntimeBridge["packageProbeRegistry"]>,
	source: DesktopRuntimeSource,
	names: Set<string>,
	current: () => boolean,
	quarantine: () => void,
): Promise<void> {
	const { pluginId } = source;
	try {
		await registry
			.activate(pluginId, () => undefined)
			.catch((error: unknown) => {
				if (error instanceof AggregateError) quarantine();
				throw error;
			});
		if (source.nativeEntrypoint) {
			const native = await registry.attachNative(pluginId, () => undefined, undefined, {
				kind: "primary",
				readOnly: false,
			});
			await native.extension(nativeRegistrationProbe(names));
		}
		if (!current()) throw new Error("Candidate source changed");
	} finally {
		await registry.deactivate(pluginId).catch((error: unknown) => {
			quarantine();
			throw error;
		});
	}
}

function nativeRegistrationProbe(names: Set<string>): ExtensionAPI {
	const registerTool: ExtensionAPI["registerTool"] = ({ name }) => {
		if (names.has(name)) throw new Error("Candidate native tool conflicts with the SDK scope");
		names.add(name);
	};
	const probe: Pick<ExtensionAPI, "registerTool" | "registerCommand" | "on" | "events"> = {
		registerTool,
		registerCommand: () => undefined,
		on: () => () => undefined,
		events: { emit: () => undefined, on: () => () => undefined },
	};
	return probe as ExtensionAPI;
}

type ResolvedPackageService = Omit<BackendServices["packages"], "rollbackPackage"> &
	Partial<Pick<BackendServices["packages"], "rollbackPackage">>;

function resolvePackageService(
	backend: PackageServices | SessionServicePort,
	services?: PackageServices,
): ResolvedPackageService {
	if (services) return services.packages;
	if ("packages" in backend) return backend.packages;
	const legacy: SessionServicePort & Partial<BackendServices["packages"]> = backend;
	if (
		!legacy.searchPackages ||
		!legacy.installPackage ||
		!legacy.updatePackage ||
		!legacy.removePackage ||
		!legacy.listConfiguredPackages
	)
		throw new Error("Package service is required by the desktop host");
	return {
		searchPackages: legacy.searchPackages.bind(backend),
		installPackage: legacy.installPackage.bind(backend),
		updatePackage: legacy.updatePackage.bind(backend),
		rollbackPackage: legacy.rollbackPackage?.bind(backend),
		removePackage: legacy.removePackage.bind(backend),
		listConfiguredPackages: legacy.listConfiguredPackages.bind(backend),
	};
}

function requireSourceMethod<T extends (...args: never[]) => unknown>(method: T | undefined): T {
	if (!method) throw new Error("git / local plugin sources are unavailable in this host");
	return method;
}

/** 社区包域：pi.dev 目录搜索 + 安装/卸载 + 已配置清单。 */
export function registerPackagesIpc(
	backend: PackageServices | SessionServicePort,
	services?: PackageServices,
	onPackagesChanged?: (receipt: PackageLifecycleReceipt) => Promise<void> | void,
	mutationHost?: (event: IpcMainInvokeEvent) => DesktopMutationHost,
): void {
	const packages = resolvePackageService(backend, services);
	const notifyAfterMutation = async (
		event: IpcMainInvokeEvent,
		mutate: (host: DesktopMutationHost | undefined) => Promise<PackageLifecycleReceipt>,
	) => {
		const host = mutationHost?.(event);
		const receipt = await mutate(host).catch(async (error: unknown) => {
			await host?.settle(undefined);
			throw error;
		});
		await host?.settle(receipt);
		await onPackagesChanged?.(receipt);
		return receipt;
	};
	const implementation = (event: IpcMainInvokeEvent): ContractImplementation<typeof PackagesContract> => ({
		searchCatalog: (...args) => {
			const [query, type, page] = args;
			return packages.searchPackages(query, type, page);
		},
		installPackage: (name) => notifyAfterMutation(event, (host) => packages.installPackage(name, host)),
		updatePackage: (name) => notifyAfterMutation(event, (host) => packages.updatePackage(name, host)),
		rollbackPackage: (name, version) => {
			const rollback = packages.rollbackPackage;
			if (!rollback) throw new Error("Package rollback is unavailable in this host");
			return notifyAfterMutation(event, (host) => rollback(name, version, host));
		},
		removePackage: (source, scope) =>
			notifyAfterMutation(event, (host) => packages.removePackage(source, scope, host)),
		listConfiguredPackages: () => packages.listConfiguredPackages(),
		previewPluginSource: (request) =>
			requireSourceMethod(packages.previewPluginSource?.bind(packages))(request),
		installPluginSource: async (request, integrity) => {
			const result = await requireSourceMethod(packages.installPluginSource?.bind(packages))(
				request,
				integrity,
			);
			await onPackagesChanged?.(result.receipt);
			return result;
		},
		listPluginSources: () => requireSourceMethod(packages.listPluginSources?.bind(packages))(),
		latestPackageVersions: (names) => latestPackageVersions(names),
		pluginPackageMetadata: (names) => registryPluginMetadata(names),
	});
	bindContract(PackagesContract, implementation);
}
