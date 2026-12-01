import { PluginDirectoryGrantsContract } from "@drone/shared";
import type { PluginGrantStore } from "../ui-plugins/plugin-grant-store";
import { bindContract } from "./bind-contract";

/**
 * Settings page access to the directories the host remembers for managed
 * plugins.  Revoking takes effect at the plugin's next activation, which asks
 * again; disabling the plugin still ends the current activation's access.
 */
export function registerPluginDirectoryGrantsIpc(store: PluginGrantStore): void {
	bindContract(PluginDirectoryGrantsContract, {
		listPluginDirectoryGrants: () => store.list(),
		revokePluginDirectoryGrant: async ({ pluginId, kind }) => {
			await store.revoke(pluginId, kind);
			const remaining = await store.list();
			if (remaining.some((grant) => grant.pluginId === pluginId && grant.kind === kind))
				throw new Error("Directory grant was not revoked");
		},
	});
}
