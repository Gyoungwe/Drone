import type { BackendServices } from "@drone/backend";
import { ExtensionCredentialsContract } from "@drone/shared";
import { bindContract } from "./bind-contract";
import { assertMainFrame } from "./caller-guard";

const EXTENSION_CREDENTIAL_MUTATIONS = new Set(["saveZotero", "saveWebdav", "clearWebdav"]);

/** WebDAV / Zotero logins for the bundled extensions, kept in the system keychain by the backend. */
export function registerExtensionCredentialsIpc(
	services: Pick<BackendServices, "extensionCredentials" | "zotero">,
): void {
	const vault = services.extensionCredentials;
	bindContract(
		ExtensionCredentialsContract,
		{
			status: () => vault.status(),
			zoteroStatus: () => services.zotero.getStatus(),
			saveZotero: async (input) => {
				await vault.saveZotero(input);
				return vault.status();
			},
			saveWebdav: async ({ endpoint, username, password }) => {
				await vault.saveWebdav(endpoint, username, password);
				return vault.status();
			},
			clearWebdav: async (endpoint) => {
				await vault.clearWebdav(endpoint);
				return vault.status();
			},
		},
		{
			beforeInvoke: (event, _contract, method) => {
				if (EXTENSION_CREDENTIAL_MUTATIONS.has(method))
					assertMainFrame(event, "Extension credentials", method);
			},
		},
	);
}
