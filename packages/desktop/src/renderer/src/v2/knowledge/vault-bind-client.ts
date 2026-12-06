import type { ExtensionCredentialStatus, KnowledgeSkeletonResult, KnowledgeVaultConfig } from "@drone/shared";
import { getPi } from "../../api";
import type { VaultProfile, VaultReviewMode } from "./VaultPolicyRows";

export async function fetchVaultBindContext(includeCred = false): Promise<{
	cfg: KnowledgeVaultConfig | null;
	formal: string | null;
	cred: ExtensionCredentialStatus | null;
}> {
	const pi = getPi();
	const [cfgRes, formalRes, credRes] = await Promise.allSettled([
		pi.getKnowledgeVaultConfig(),
		typeof pi.formalKnowledgeVault === "function" ? pi.formalKnowledgeVault() : Promise.resolve(null),
		includeCred && typeof pi.getExtensionCredentialStatus === "function"
			? pi.getExtensionCredentialStatus()
			: Promise.resolve(null),
	]);
	return {
		cfg: cfgRes.status === "fulfilled" ? cfgRes.value : null,
		formal: formalRes.status === "fulfilled" ? formalRes.value : null,
		cred: credRes.status === "fulfilled" ? credRes.value : null,
	};
}

export async function fetchVaultSkeletonPreview(
	dir: string,
	cwd?: string,
	swallowError = false,
): Promise<KnowledgeSkeletonResult | null> {
	if (!dir || typeof getPi().knowledgeAct !== "function") return null;
	try {
		return (await getPi().knowledgeAct({
			action: "initSkeleton",
			input: { vaultRoot: dir, dryRun: true },
			...(cwd ? { cwd } : {}),
		})) as KnowledgeSkeletonResult;
	} catch (error) {
		if (swallowError) return null;
		throw error;
	}
}

export async function saveVaultConfigAndReset(input: {
	vault: string | null;
	enabled: boolean;
	profile: VaultProfile;
	reviewMode: VaultReviewMode;
}): Promise<void> {
	const pi = getPi();
	await pi.saveKnowledgeVaultConfig(input);
	if (typeof pi.knowledgeAct === "function") await pi.knowledgeAct({ action: "resetHost" });
}
