import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { AccountStore, ZOTERO_V1_ACCOUNT_ID } from "../extensions/account-store";
import { HostCredentialVault } from "../extensions/credential-vault";
import { type KeyProtector, localFileKeyProtector } from "../storage/host-signing-key";
import { AccountMigrationService } from "./account-migration";
import { GrantService } from "./grant-service";

async function makeTmpDir() {
	return mkdtemp(join(tmpdir(), "drone-account-store-"));
}

it("preserves strict v1 schema and adapts Zotero v1 record by reference without copying plaintext", async ({
	onTestFinished,
}) => {
	const dir = await makeTmpDir();
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const vaultFile = join(dir, "host-credentials.enc");
	const vault = new HostCredentialVault(vaultFile, () => localFileKeyProtector);
	const store = new AccountStore(vault);

	await vault.saveZotero({ apiKey: "zot_secret_987654321", libraryId: "4242", libraryType: "user" });
	const savedNcbi = await store.saveAccount({
		provider: "ncbi",
		label: "Lab NCBI",
		method: "api_key",
		secret: { apiKey: "ncbi_secret_abcdef1234" },
	});

	// Strict v1 vault still reads cleanly without companion keys
	const v1Doc = await vault.read();
	expect(v1Doc.v).toBe(1);
	expect(v1Doc.zotero?.apiKey).toBe("zot_secret_987654321");

	// Companion file must NOT contain the v1 Zotero plaintext key
	const companionRaw = await readFile(store.companionFile, "utf8");
	expect(companionRaw).not.toContain("zot_secret_987654321");

	// List returns sanitized DTOs only — never raw secrets
	const listed = await store.listAccounts();
	expect(listed.accounts.map((a) => a.accountId)).toEqual(
		expect.arrayContaining([ZOTERO_V1_ACCOUNT_ID, savedNcbi.account.accountId]),
	);
	const serializedDtos = JSON.stringify(listed.accounts);
	expect(serializedDtos).not.toContain("zot_secret_987654321");
	expect(serializedDtos).not.toContain("ncbi_secret_abcdef1234");

	const zotSecret = await store.resolveSecret(ZOTERO_V1_ACCOUNT_ID);
	expect(zotSecret?.source).toBe("zotero_v1");
	expect(zotSecret?.secret.apiKey).toBe("zot_secret_987654321");
	expect(zotSecret?.metadata?.libraryId).toBe("4242");
});

it("refuses to store credentials when key protector is unavailable or basic_text", async ({
	onTestFinished,
}) => {
	const dir = await makeTmpDir();
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const weakProtector: KeyProtector = {
		isEncryptionAvailable: () => true,
		encryptString: (s) => Buffer.from(s, "utf8"),
		decryptString: (b) => b.toString("utf8"),
		getSelectedStorageBackend: () => "basic_text",
	};
	const vault = new HostCredentialVault(join(dir, "vault.enc"), () => weakProtector);
	const store = new AccountStore(vault);
	expect(store.isProtectorAvailable()).toBe(false);
	await expect(
		store.saveAccount({ provider: "ncbi", label: "x", method: "api_key", secret: { apiKey: "abc123456" } }),
	).rejects.toThrow(/keychain/i);
});

it("serializes concurrent writes on the same companion path without losing records", async ({
	onTestFinished,
}) => {
	const dir = await makeTmpDir();
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const vault = new HostCredentialVault(join(dir, "vault.enc"), () => localFileKeyProtector);
	const store = new AccountStore(vault);

	await Promise.all(
		Array.from({ length: 8 }, (_, i) =>
			store.saveAccount({
				provider: "ncbi",
				label: `Account ${i}`,
				method: "api_key",
				secret: { apiKey: `ncbi_concurrent_key_${i}_0000` },
			}),
		),
	);
	const listed = await store.listAccounts("ncbi");
	expect(listed.accounts).toHaveLength(8);
});

it("migrates plaintext secrets out of mcp.json into vault and replaces with secretless reference", async ({
	onTestFinished,
}) => {
	const dir = await makeTmpDir();
	onTestFinished(() => rm(dir, { recursive: true, force: true }));
	const agentDir = join(dir, "agent");
	await mkdir(agentDir, { recursive: true });
	const mcpPath = join(agentDir, "mcp.json");
	await writeFile(
		mcpPath,
		JSON.stringify({
			mcpServers: {
				"zotero-mcp": {
					command: "uvx",
					args: ["zotero-mcp"],
					env: { ZOTERO_API_KEY: "zot_plain_1234567890", ZOTERO_LIBRARY_ID: "99", CUSTOM_FLAG: "1" },
				},
			},
		}),
		"utf8",
	);
	const vault = new HostCredentialVault(join(agentDir, "drone", "vault.enc"), () => localFileKeyProtector);
	const store = new AccountStore(vault);
	const migration = new AccountMigrationService(agentDir, vault, store, new GrantService(agentDir));
	const plan = await migration.buildPlan();
	expect(plan.items[0]?.secretKeys).toEqual(["ZOTERO_API_KEY"]);
	const result = await migration.runMigration(plan.planId);
	expect(result).toMatchObject({ ok: true, migratedIds: ["mcp:global:zotero-mcp"] });
	const updatedMcp = JSON.parse(await readFile(mcpPath, "utf8")) as {
		mcpServers: Record<string, { env?: Record<string, string>; accountRef?: string }>;
	};
	expect(updatedMcp.mcpServers["zotero-mcp"]?.env?.ZOTERO_API_KEY).toBeUndefined();
	expect(updatedMcp.mcpServers["zotero-mcp"]?.env?.CUSTOM_FLAG).toBe("1");
	expect(updatedMcp.mcpServers["zotero-mcp"]?.accountRef).toMatch(/^acct_/);
	expect((await migration.buildPlan()).items).toHaveLength(0);
});
