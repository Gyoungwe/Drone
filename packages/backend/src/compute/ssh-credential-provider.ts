import type { HostProfile } from "@drone/compute";
import type { HostCredentialVault } from "../extensions/credential-vault";
import type { ComputeCredential, ComputeCredentialProvider } from "./runner-helpers";

/**
 * Bridges HostCredentialVault SSH password/passphrase slots into Ssh2RunnerTransport.
 * Credentials are read lazily on connect and never logged or serialized to RPC responses.
 */
export function createVaultCredentialProvider(
	vault: Pick<HostCredentialVault, "ssh"> | undefined,
): ComputeCredentialProvider | undefined {
	if (!vault) return undefined;
	return {
		async get(host: HostProfile): Promise<ComputeCredential | undefined> {
			try {
				const cred = await vault.ssh(host.alias);
				if (!cred) return undefined;
				return {
					...(cred.password ? { password: cred.password } : {}),
					...(cred.passphrase ? { passphrase: cred.passphrase } : {}),
				};
			} catch {
				return undefined;
			}
		},
	};
}

export async function hostNeedsSsh2(
	hostId: string,
	vault: Pick<HostCredentialVault, "ssh"> | undefined,
	authType?: string,
): Promise<boolean> {
	if (authType === "password") return true;
	if (!vault) return false;
	try {
		const cred = await vault.ssh(hostId);
		return Boolean(cred?.password || cred?.passphrase);
	} catch {
		return false;
	}
}
