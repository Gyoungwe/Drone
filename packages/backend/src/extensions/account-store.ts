import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { AccountSummaryDto, PluginAuthMethod } from "@gyoungwe/drone-contracts/nsh-protocol";
import {
	type HostCredentialVault,
	resolveUsableProtector,
	withVaultPathLock,
	writeEncryptedVaultJson,
	type ZoteroCredential,
} from "./credential-vault";

export const ACCOUNTS_COMPANION_FILENAME = "accounts-vault.enc";
export const ZOTERO_V1_ACCOUNT_ID = "zotero:v1:default";

export interface StoredAccountSecret {
	readonly apiKey?: string;
	readonly accessToken?: string;
	readonly refreshToken?: string;
	readonly expiresAt?: string;
	readonly tokenType?: string;
	readonly scope?: string;
	readonly email?: string;
	readonly extra?: Readonly<Record<string, string>>;
}

export interface StoredAccountRecord {
	readonly accountId: string;
	readonly provider: string;
	readonly label: string;
	readonly method: PluginAuthMethod;
	readonly issuer?: string;
	readonly subject?: string;
	readonly tenant?: string;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly isDefault?: boolean;
	readonly metadata?: Readonly<Record<string, string>>;
	readonly secret: StoredAccountSecret;
}

interface AccountsCompanionDoc {
	readonly v: 1;
	readonly revision: number;
	readonly accounts: readonly StoredAccountRecord[];
}

export interface SaveAccountInput {
	readonly accountId?: string;
	readonly provider: string;
	readonly label: string;
	readonly method: PluginAuthMethod;
	readonly issuer?: string;
	readonly subject?: string;
	readonly tenant?: string;
	readonly isDefault?: boolean;
	readonly metadata?: Readonly<Record<string, string>>;
	readonly secret: StoredAccountSecret;
}

export interface ResolvedAccountSecret {
	readonly accountId: string;
	readonly provider: string;
	readonly method: PluginAuthMethod;
	readonly secret: StoredAccountSecret;
	readonly metadata?: Readonly<Record<string, string>>;
	readonly source: "companion" | "zotero_v1";
}

const EMPTY_DOC: AccountsCompanionDoc = { v: 1, revision: 0, accounts: [] };

export function maskSecretHint(secret: StoredAccountSecret): string {
	const raw = (secret.apiKey ?? secret.accessToken ?? secret.email ?? "").trim();
	if (!raw) return "••••";
	if (raw.includes("@") && !secret.apiKey && !secret.accessToken) {
		const [local, domain] = raw.split("@");
		return `${(local ?? "").length > 2 ? `${(local ?? "").slice(0, 2)}•••` : "•••"}@${domain ?? ""}`;
	}
	if (raw.length <= 4) return "••••";
	if (raw.length <= 8) return `••••${raw.slice(-2)}`;
	return `${raw.slice(0, 2)}••••${raw.slice(-4)}`;
}

export function toAccountSummaryDto(record: StoredAccountRecord, consumerCount?: number): AccountSummaryDto {
	return {
		accountId: record.accountId,
		provider: record.provider,
		label: record.label,
		maskedHint: maskSecretHint(record.secret),
		method: record.method,
		...(record.issuer ? { issuer: record.issuer } : {}),
		...(record.subject ? { subject: record.subject } : {}),
		...(record.tenant ? { tenant: record.tenant } : {}),
		createdAt: record.createdAt,
		updatedAt: record.updatedAt,
		...(record.isDefault ? { isDefault: true } : {}),
		...(consumerCount !== undefined ? { consumerCount } : {}),
	};
}

function adaptZoteroV1Record(zotero: ZoteroCredential): StoredAccountRecord | null {
	const apiKey = zotero.apiKey?.trim() || zotero.localApiKey?.trim();
	if (!apiKey) return null;
	const metadata: Record<string, string> = {};
	if (zotero.libraryId) metadata.libraryId = zotero.libraryId;
	if (zotero.libraryType) metadata.libraryType = zotero.libraryType;
	return {
		accountId: ZOTERO_V1_ACCOUNT_ID,
		provider: "zotero",
		label: zotero.libraryId
			? `Zotero (${zotero.libraryType ?? "user"}:${zotero.libraryId})`
			: "Zotero Default",
		method: "api_key",
		issuer: "https://api.zotero.org",
		...(zotero.libraryId ? { subject: zotero.libraryId } : {}),
		createdAt: new Date(0).toISOString(),
		updatedAt: new Date(0).toISOString(),
		isDefault: true,
		metadata,
		secret: { apiKey, ...(Object.keys(metadata).length > 0 ? { extra: metadata } : {}) },
	};
}

function isCompanionDoc(raw: unknown): raw is AccountsCompanionDoc {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const doc = raw as Partial<AccountsCompanionDoc>;
	return doc.v === 1 && typeof doc.revision === "number" && Array.isArray(doc.accounts);
}

/**
 * Encrypted multi-account companion store sitting beside strict v1 `HostCredentialVault`.
 * Never mutates the v1 schema and adapts existing `zotero()` records by stable reference ID.
 */
export class AccountStore {
	readonly companionFile: string;

	constructor(
		private readonly vault: HostCredentialVault,
		companionFilename = ACCOUNTS_COMPANION_FILENAME,
	) {
		this.companionFile = vault.companionPath(companionFilename);
	}

	isProtectorAvailable(): boolean {
		return resolveUsableProtector(this.vault.getProtector()) !== undefined;
	}

	private async readDoc(): Promise<AccountsCompanionDoc> {
		const protector = resolveUsableProtector(this.vault.getProtector());
		if (!protector || !existsSync(this.companionFile)) return EMPTY_DOC;
		const parsed: unknown = JSON.parse(protector.decryptString(await readFile(this.companionFile)));
		if (!isCompanionDoc(parsed)) throw new Error("Accounts companion vault is malformed");
		return parsed;
	}

	private async writeDoc(doc: AccountsCompanionDoc): Promise<void> {
		const protector = resolveUsableProtector(this.vault.getProtector());
		if (!protector) throw new Error("No usable system keychain; account credentials cannot be saved");
		await writeEncryptedVaultJson(this.companionFile, protector, doc);
	}

	async getRevision(): Promise<number> {
		return (await this.readDoc()).revision;
	}

	private async readAllRecords(): Promise<readonly StoredAccountRecord[]> {
		const doc = await this.readDoc();
		const zotero = await this.vault.zotero();
		const adapted = zotero ? adaptZoteroV1Record(zotero) : null;
		return !adapted || doc.accounts.some((a) => a.accountId === ZOTERO_V1_ACCOUNT_ID)
			? doc.accounts
			: [adapted, ...doc.accounts];
	}

	async listAccounts(
		provider?: string,
		consumerCounts?: ReadonlyMap<string, number>,
	): Promise<{ readonly revision: number; readonly accounts: readonly AccountSummaryDto[] }> {
		const doc = await this.readDoc();
		const all = await this.readAllRecords();
		const filtered = provider ? all.filter((a) => a.provider === provider) : all;
		return {
			revision: doc.revision,
			accounts: filtered.map((record) => toAccountSummaryDto(record, consumerCounts?.get(record.accountId))),
		};
	}

	async getAccountSummary(accountId: string, consumerCount?: number): Promise<AccountSummaryDto | null> {
		const found = (await this.readAllRecords()).find((a) => a.accountId === accountId);
		return found ? toAccountSummaryDto(found, consumerCount) : null;
	}

	/** Internal host-only lookup returning decrypted secret material. Never return to UI/RPC. */
	/** Synchronously resolve a stored account secret (used by synchronous transport/bash hooks). */
	resolveSecretSync(accountId: string): ResolvedAccountSecret | null {
		if (!existsSync(this.companionFile)) return null;
		const protector = resolveUsableProtector(this.vault.getProtector());
		if (!protector) return null;
		try {
			const raw = readFileSync(this.companionFile);
			const parsed: unknown = JSON.parse(protector.decryptString(raw));
			if (!isCompanionDoc(parsed)) return null;
			const found = parsed.accounts.find((a) => a.accountId === accountId);
			if (!found) return null;
			return {
				accountId: found.accountId,
				provider: found.provider,
				method: found.method,
				secret: found.secret,
				...(found.metadata ? { metadata: found.metadata } : {}),
				source: "companion",
			};
		} catch {
			return null;
		}
	}

	async resolveSecret(accountId: string): Promise<ResolvedAccountSecret | null> {
		if (accountId === ZOTERO_V1_ACCOUNT_ID) {
			const zotero = await this.vault.zotero();
			const adapted = zotero ? adaptZoteroV1Record(zotero) : null;
			return adapted
				? {
						accountId: adapted.accountId,
						provider: adapted.provider,
						method: adapted.method,
						secret: adapted.secret,
						metadata: adapted.metadata,
						source: "zotero_v1",
					}
				: null;
		}
		const found = (await this.readDoc()).accounts.find((a) => a.accountId === accountId);
		if (!found) return null;
		return {
			accountId: found.accountId,
			provider: found.provider,
			method: found.method,
			secret: found.secret,
			...(found.metadata ? { metadata: found.metadata } : {}),
			source: "companion",
		};
	}

	async saveAccount(
		input: SaveAccountInput,
	): Promise<{ readonly revision: number; readonly account: AccountSummaryDto }> {
		return withVaultPathLock(this.companionFile, async () => {
			if (!this.isProtectorAvailable()) {
				throw new Error("No usable system keychain; account credentials cannot be saved");
			}
			const doc = await this.readDoc();
			const now = new Date().toISOString();
			const accountId = input.accountId?.trim() || `acct_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
			if (accountId === ZOTERO_V1_ACCOUNT_ID) {
				throw new Error("Cannot overwrite v1 Zotero adapter slot directly");
			}
			const existing = doc.accounts.find((a) => a.accountId === accountId);
			const nextRecord: StoredAccountRecord = {
				accountId,
				provider: input.provider,
				label: input.label.trim() || input.provider,
				method: input.method,
				...(input.issuer ? { issuer: input.issuer } : {}),
				...(input.subject ? { subject: input.subject } : {}),
				...(input.tenant ? { tenant: input.tenant } : {}),
				createdAt: existing?.createdAt ?? now,
				updatedAt: now,
				...(input.isDefault ? { isDefault: true } : {}),
				...(input.metadata ? { metadata: input.metadata } : {}),
				secret: input.secret,
			};
			const others = doc.accounts
				.filter((a) => a.accountId !== accountId)
				.map((a) =>
					input.isDefault && a.provider === input.provider && a.isDefault ? { ...a, isDefault: false } : a,
				);
			const nextDoc: AccountsCompanionDoc = {
				v: 1,
				revision: doc.revision + 1,
				accounts: [...others, nextRecord],
			};
			await this.writeDoc(nextDoc);
			return { revision: nextDoc.revision, account: toAccountSummaryDto(nextRecord) };
		});
	}

	async updateOAuthTokens(
		accountId: string,
		tokens: Pick<StoredAccountSecret, "accessToken" | "refreshToken" | "expiresAt" | "tokenType" | "scope">,
	): Promise<AccountSummaryDto> {
		return withVaultPathLock(this.companionFile, async () => {
			const doc = await this.readDoc();
			const existing = doc.accounts.find((a) => a.accountId === accountId);
			if (!existing) throw new Error(`Account not found: ${accountId}`);
			const updated: StoredAccountRecord = {
				...existing,
				updatedAt: new Date().toISOString(),
				secret: { ...existing.secret, ...tokens },
			};
			await this.writeDoc({
				v: 1,
				revision: doc.revision + 1,
				accounts: doc.accounts.map((a) => (a.accountId === accountId ? updated : a)),
			});
			return toAccountSummaryDto(updated);
		});
	}

	async deleteAccount(accountId: string): Promise<{ readonly removed: boolean; readonly revision: number }> {
		if (accountId === ZOTERO_V1_ACCOUNT_ID) {
			const zotero = await this.vault.zotero();
			if (!zotero) return { removed: false, revision: await this.getRevision() };
			await this.vault.saveZotero(null);
			return { removed: true, revision: await this.getRevision() };
		}
		return withVaultPathLock(this.companionFile, async () => {
			const doc = await this.readDoc();
			if (!doc.accounts.some((a) => a.accountId === accountId))
				return { removed: false, revision: doc.revision };
			const nextDoc: AccountsCompanionDoc = {
				v: 1,
				revision: doc.revision + 1,
				accounts: doc.accounts.filter((a) => a.accountId !== accountId),
			};
			await this.writeDoc(nextDoc);
			return { removed: true, revision: nextDoc.revision };
		});
	}
}
