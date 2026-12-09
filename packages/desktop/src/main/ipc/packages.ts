import type { BackendServices } from "@drone/backend";
import { type PackageLifecycleReceipt, PackagesContract } from "@drone/shared";
import { latestPackageVersions, registryPluginMetadata } from "../package-versions";
import { updateInstalledSkill } from "../skill-updater";
import { bindContract, type ContractImplementation } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

const PACKAGES_MUTATIONS = new Set([
	"installPackage",
	"updatePackage",
	"rollbackPackage",
	"removePackage",
	"previewPluginSource",
	"installPluginSource",
	"updateInstalledSkill",
	"updateThirdPartyNpmPackage",
]);

function requireSourceMethod<T extends (...args: never[]) => unknown>(method: T | undefined): T {
	if (!method) throw new Error("git / local plugin sources are unavailable in this host");
	return method;
}

/** 社区包域：pi.dev 目录搜索 + 安装/卸载 + 已配置清单。 */
export function registerPackagesIpc(
	services: Pick<BackendServices, "packages">,
	onPackagesChanged?: (receipt?: PackageLifecycleReceipt) => Promise<void> | void,
): void {
	const { packages } = services;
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
		updateInstalledSkill: async (input) => {
			const result = await updateInstalledSkill(input);
			await onPackagesChanged?.();
			return result;
		},
		checkThirdPartyNpmUpdates: (...args) => {
			const [cwd] = args;
			return requireSourceMethod(packages.checkThirdPartyNpmUpdates?.bind(packages))(cwd);
		},
		updateThirdPartyNpmPackage: async (...args) => {
			const [source, scope, cwd] = args;
			const result = await requireSourceMethod(packages.updateThirdPartyNpmPackage?.bind(packages))(
				source,
				scope,
				cwd,
			);
			await onPackagesChanged?.(result.receipt);
			return result;
		},
	});
	bindContract(PackagesContract, implementation, {
		beforeInvoke(event, _contract, method) {
			if (PACKAGES_MUTATIONS.has(method)) assertMainFrame(event, "packages", method);
		},
	});
}
