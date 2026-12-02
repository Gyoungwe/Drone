import type { PluginNativeBootstrap } from "../../plugins/coordinator";
import { insidePath, listedPackageRoots, thirdPartyPackages } from "../../session-engine/package-allowlist";
import { sandboxExtensionFactory } from "../../session-engine/sandbox-loader";
import type { HostExtensionSelectionReceipt, SettingsManager } from "../../session-engine/sdk";
import type { NativeChildSessions } from "./runner";

interface ChildExtensionInput {
	cwd: string;
	agentDir: string;
	settings: SettingsManager;
	/** The bot's `extensions:` list (third-party Pi packages); missing or empty = none, as before. */
	allow: readonly string[] | undefined;
	/** Present only for trusted projects that have child-capable managed packages. */
	native?: { children: NativeChildSessions; paths: readonly string[]; bootstrap: PluginNativeBootstrap };
	/** Process-sandbox runtime for third-party packages (desktop host only). */
	sandboxDirectory: string | undefined;
}

/**
 * Extension sources of a read-only child session: managed native packages that declared child
 * support (first-party, unchanged), plus the third-party packages listed in the bot's `extensions:`,
 * which run only through the process sandbox. Nothing else loads (`noExtensions` stays on).
 */
export function childExtensionOptions(input: ChildExtensionInput) {
	const { cwd, native } = input;
	const packages = input.allow?.length
		? listedPackageRoots(thirdPartyPackages(cwd, input.agentDir, input.settings), input.allow)
		: [];
	if (!native && !packages.length) return {};
	const sandbox =
		packages.length && input.sandboxDirectory
			? sandboxExtensionFactory(input.sandboxDirectory, [], cwd)
			: undefined;
	const delivery = native?.bootstrap.delivery;
	return {
		additionalExtensionPaths: [...(native?.paths ?? []), ...packages],
		extensionFactoryForPath: async (path: string) => {
			const selected = delivery?.observeSelectedPath(path);
			if (selected?.kind === "unconfirmed")
				throw new Error("Native extension source authority is unavailable");
			if (selected?.kind === "managed" && selected.state !== "enabled")
				throw new Error("Native extension source is not enabled");
			if (native?.children.integration.manages(path)) return native.bootstrap.factoryForPath(path);
			if (!packages.some((root) => insidePath(root, path)))
				throw new Error("A child session loads only managed native packages and the bot's listed plugins");
			if (!sandbox) throw new Error("Third-party plugins need the plugin sandbox runtime");
			return sandbox(path);
		},
		...(delivery
			? {
					hostExtensionSelection: (receipt: HostExtensionSelectionReceipt) => {
						if (receipt.phase === "loading") delivery.invalidateSelection();
						else delivery.confirmSelection(receipt.paths);
					},
				}
			: {}),
	};
}
