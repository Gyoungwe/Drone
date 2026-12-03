import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { type PackageManager, PackageService, type PackageServiceDependencies } from "../services/packages";
import { packageHasPiResources } from "../session-engine/package-resources";
import { DefaultPackageManager, getAgentDir, SettingsManager } from "../session-engine/sdk";
import { createFirstPartyReleaseResolver } from "./first-party-releases";
import { PackageSourceInstaller } from "./plugin-source-install";

function createDefaultPackageManager(cwd: string): PackageManager {
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.create(cwd, agentDir);
	return Object.assign(new DefaultPackageManager({ cwd, agentDir, settingsManager }), {
		refresh: () => settingsManager.reload(),
	});
}

/** Runtime dependencies of a staged git package, installed like Pi's own git installs: no lifecycle scripts. */
async function installSourceDependencies(cwd: string, directory: string): Promise<void> {
	const [command = "npm", ...prefix] = SettingsManager.create(cwd, getAgentDir()).getNpmCommand() ?? ["npm"];
	const args = ["install", "--ignore-scripts", "--omit=dev", "--omit=peer", "--no-audit", "--no-fund"];
	await promisify(execFile)(command, [...prefix, ...args, "--legacy-peer-deps"], {
		cwd: directory,
		timeout: 300_000,
		maxBuffer: 8 * 1024 * 1024,
	});
}

function createSourceInstaller(cwd: string, isBuiltinPackage?: (name: string) => boolean) {
	return new PackageSourceInstaller({
		agentDir: getAgentDir(),
		installDependencies: (directory) => installSourceDependencies(cwd, directory),
		hasPiResources: (path) => packageHasPiResources(path),
		isBuiltinPackage,
	});
}

/**
 * @deprecated Import PackageService from `../services/packages` and inject a
 * package-manager factory instead. This adapter keeps the Pi SDK construction
 * in the existing R1 compatibility location during the v2 migration.
 */
export class PackageAdmin extends PackageService {
	constructor(
		deps: Omit<PackageServiceDependencies, "packageManagerFactory"> & {
			packageManagerFactory?: PackageServiceDependencies["packageManagerFactory"];
		},
	) {
		super({
			...deps,
			packageManagerFactory: deps.packageManagerFactory ?? createDefaultPackageManager,
			firstPartyReleaseResolver:
				deps.firstPartyReleaseResolver ?? createFirstPartyReleaseResolver(getAgentDir()),
			sourceInstaller:
				deps.sourceInstaller ??
				createSourceInstaller(deps.defaultCwd ?? process.cwd(), deps.isBuiltinPackage),
		});
	}
}

export {
	isNpmSpawnEnoent,
	NPM_NOT_FOUND_SENTINEL,
} from "../services/packages";
