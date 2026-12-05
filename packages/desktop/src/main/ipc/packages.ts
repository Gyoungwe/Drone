import type { BackendServices, SessionServicePort } from "@drone/backend";
import { type PackageLifecycleReceipt, PackagesContract } from "@drone/shared";
import { BrowserWindow } from "electron";
import { latestPackageVersions, registryPluginMetadata } from "../package-versions";
import { updateInstalledSkill } from "../skill-updater";
import { bindContract, type ContractImplementation } from "./bind-contract";

const PACKAGES_MUTATIONS = new Set(["updateInstalledSkill"]);

function assertMainFrame(event: unknown, method: string): void {
	const invokeEvent = event as { sender?: Electron.WebContents; senderFrame?: Electron.WebFrameMain | null };
	if (
		!invokeEvent?.sender ||
		!BrowserWindow.fromWebContents(invokeEvent.sender) ||
		!invokeEvent.senderFrame ||
		invokeEvent.senderFrame !== invokeEvent.sender.mainFrame
	) {
		throw new Error(`packages:${method} is only allowed from the main renderer frame`);
	}
}

type PackageServices = Pick<BackendServices, "packages">;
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
): void {
	const packages = resolvePackageService(backend, services);
	const notifyAfterMutation = async (mutate: () => Promise<PackageLifecycleReceipt>) => {
		const receipt = await mutate();
		await onPackagesChanged?.(receipt);
		return receipt;
	};
	const implementation = (): ContractImplementation<typeof PackagesContract> => ({
		searchCatalog: (...args) => {
			const [query, type, page] = args;
			return packages.searchPackages(query, type, page);
		},
		installPackage: (name, version) => notifyAfterMutation(() => packages.installPackage(name, version)),
		updatePackage: (name) => notifyAfterMutation(() => packages.updatePackage(name)),
		rollbackPackage: (name, version) => {
			const rollback = packages.rollbackPackage;
			if (!rollback) throw new Error("Package rollback is unavailable in this host");
			return notifyAfterMutation(() => rollback(name, version));
		},
		removePackage: (source, scope) => notifyAfterMutation(() => packages.removePackage(source, scope)),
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
		updateInstalledSkill: (input) => updateInstalledSkill(input),
	});
	bindContract(PackagesContract, implementation, {
		beforeInvoke(event, _contract, method) {
			if (PACKAGES_MUTATIONS.has(method)) assertMainFrame(event, method);
		},
	});
}
