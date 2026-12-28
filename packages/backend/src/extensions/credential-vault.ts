import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { atomicWriteFile } from "../atomic-write";
import { isLoopbackOrPrivateLanHost } from "../nsh-host/handlers/settings-guards";
import type { KeyProtector } from "../storage/host-signing-key";

const VAULT_PATH_LOCKS = new Map<string, Promise<unknown>>();

/** Serialize all read-modify-write cycles targeting the same vault or companion file path. */
export async function withVaultPathLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
	const prev = VAULT_PATH_LOCKS.get(filePath) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((res) => {
		release = res;
	});
	const nextChain = prev.then(() => gate);
	VAULT_PATH_LOCKS.set(filePath, nextChain);
	await prev;
	try {
		return await fn();
	} finally {
		release();
		if (VAULT_PATH_LOCKS.get(filePath) === nextChain) {
			VAULT_PATH_LOCKS.delete(filePath);
		}
	}
}

/** Return the protector only when encryption is genuinely available (never basic_text/unknown). */
export function resolveUsableProtector(
	getProtector: () => KeyProtector | undefined,
): KeyProtector | undefined {
	const protector = getProtector();
	if (!protector?.isEncryptionAvailable()) return undefined;
	const backend = protector.getSelectedStorageBackend?.();
	return backend === "basic_text" || backend === "unknown" ? undefined : protector;
}

/** Atomically write encrypted JSON (`0700` dir / `0600` file) with mandatory read-back verification. */
export async function writeEncryptedVaultJson(
	filePath: string,
	protector: KeyProtector,
	data: unknown,
): Promise<void> {
	const serialized = JSON.stringify(data);
	await atomicWriteFile(filePath, protector.encryptString(serialized), { mode: 0o600, dirMode: 0o700 });
	const decrypted = protector.decryptString(await readFile(filePath));
	if (decrypted !== serialized) throw new Error("Credential vault read-back mismatch");
}

/** WebDAV secrets match only the normalized origin they were saved for. */
const webdavSchema = Type.Object(
	{ origin: Type.String({ minLength: 1 }), username: Type.String(), password: Type.String({ minLength: 1 }) },
	{ additionalProperties: false },
);
const zoteroSchema = Type.Object(
	{
		apiKey: Type.Optional(Type.String()),
		libraryType: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("group")])),
		libraryId: Type.Optional(Type.String()),
		localApiKey: Type.Optional(Type.String()),
		localServerId: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);
const sshCredentialSchema = Type.Object(
	{
		hostId: Type.String({ minLength: 1, maxLength: 128 }),
		password: Type.Optional(Type.String({ minLength: 1 })),
		passphrase: Type.Optional(Type.String({ minLength: 1 })),
	},
	{ additionalProperties: false },
);
const vaultSchema = Type.Object(
	{
		v: Type.Literal(1),
		webdav: Type.Array(webdavSchema),
		zotero: Type.Optional(zoteroSchema),
		ssh: Type.Optional(Type.Array(sshCredentialSchema)),
		migratedLegacy: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

export type WebdavCredential = Static<typeof webdavSchema>;
export type ZoteroCredential = Static<typeof zoteroSchema>;
export type SshCredential = Static<typeof sshCredentialSchema>;
type VaultData = Static<typeof vaultSchema>;

const EMPTY: VaultData = { v: 1, webdav: [] };

/** `https://host:port` only; anything with credentials, a path, query or fragment is rejected. */
export function normalizeWebdavOrigin(value: string): string {
	const url = new URL(value.trim());
	if (url.username || url.password) throw new Error("WebDAV endpoint must not contain credentials");
	if ((url.pathname && url.pathname !== "/") || url.search || url.hash)
		throw new Error("WebDAV endpoint must be an origin without path, query or fragment");
	if (url.protocol !== "https:" && url.protocol !== "http:")
		throw new Error("WebDAV endpoint must be http(s)");
	if (url.protocol === "http:" && !isLoopbackOrPrivateLanHost(url.hostname))
		throw new Error("Plain HTTP is allowed only for localhost, loopback or private LAN IPv4 addresses");
	return url.origin;
}

/**
 * WebDAV / Zotero secrets kept by the host and persisted with `0600` permissions via the injected
 * `KeyProtector` (local `0600` file protector on desktop). Secrets never enter settings, `process.env`,
 * logs or tool details. Without a usable protector nothing is stored and every lookup answers `null`.
 */
export class HostCredentialVault {
	constructor(
		private readonly file: string,
		private readonly protector: () => KeyProtector | undefined,
	) {}

	/** Path of the primary v1 vault file (strict schema, never altered). */
	filePath(): string {
		return this.file;
	}

	/** Path of a sibling encrypted companion file in the same vault directory. */
	companionPath(filename: string): string {
		return join(dirname(this.file), filename);
	}

	/** Protector resolver shared with sibling companion stores (e.g. multi-account vault). */
	getProtector(): () => KeyProtector | undefined {
		return this.protector;
	}

	private usable(): KeyProtector | undefined {
		return resolveUsableProtector(this.protector);
	}

	async read(): Promise<VaultData> {
		const protector = this.usable();
		if (!protector || !existsSync(this.file)) return EMPTY;
		const parsed: unknown = JSON.parse(protector.decryptString(await readFile(this.file)));
		if (!Check(vaultSchema, parsed)) throw new Error("Host credential vault is malformed");
		return parsed;
	}

	private async write(data: VaultData): Promise<void> {
		const protector = this.usable();
		if (!protector) throw new Error("No usable system keychain; credentials cannot be saved");
		await writeEncryptedVaultJson(this.file, protector, data);
	}

	async webdav(endpoint: string): Promise<WebdavCredential | null> {
		const origin = normalizeWebdavOrigin(endpoint);
		return (await this.read()).webdav.find((entry) => entry.origin === origin) ?? null;
	}

	async zotero(): Promise<ZoteroCredential | null> {
		return (await this.read()).zotero ?? null;
	}

	async saveWebdav(endpoint: string, username: string, password: string): Promise<void> {
		const origin = normalizeWebdavOrigin(endpoint);
		await withVaultPathLock(this.file, async () => {
			const data = await this.read();
			await this.write({
				...data,
				webdav: [...data.webdav.filter((entry) => entry.origin !== origin), { origin, username, password }],
			});
		});
	}

	async clearWebdav(endpoint: string): Promise<void> {
		const origin = normalizeWebdavOrigin(endpoint);
		await withVaultPathLock(this.file, async () => {
			const data = await this.read();
			await this.write({ ...data, webdav: data.webdav.filter((entry) => entry.origin !== origin) });
		});
	}

	async saveZotero(value: ZoteroCredential | null): Promise<void> {
		await withVaultPathLock(this.file, async () => {
			const { zotero: _old, ...rest } = await this.read();
			await this.write(value ? { ...rest, zotero: value } : rest);
		});
	}

	async ssh(hostId: string): Promise<SshCredential | null> {
		const id = hostId.trim();
		if (!id) return null;
		return (await this.read()).ssh?.find((entry) => entry.hostId === id) ?? null;
	}

	async saveSsh(
		hostId: string,
		patch: {
			readonly password?: string;
			readonly clearPassword?: boolean;
			readonly passphrase?: string;
			readonly clearPassphrase?: boolean;
		},
	): Promise<void> {
		const id = hostId.trim();
		if (!id) throw new Error("SSH credential hostId is required");
		const settingSecret = Boolean(patch.password || patch.passphrase);
		if (!settingSecret && (!this.usable() || !existsSync(this.file))) return;
		const data = await this.read();
		const existing = data.ssh?.find((entry) => entry.hostId === id);
		const nextPassword = patch.clearPassword
			? undefined
			: patch.password !== undefined && patch.password.length > 0
				? patch.password
				: existing?.password;
		const nextPassphrase = patch.clearPassphrase
			? undefined
			: patch.passphrase !== undefined && patch.passphrase.length > 0
				? patch.passphrase
				: existing?.passphrase;
		const others = (data.ssh ?? []).filter((entry) => entry.hostId !== id);
		const nextSsh =
			nextPassword || nextPassphrase
				? [
						...others,
						{
							hostId: id,
							...(nextPassword ? { password: nextPassword } : {}),
							...(nextPassphrase ? { passphrase: nextPassphrase } : {}),
						},
					]
				: others;
		const { ssh: _old, ...rest } = data;
		await this.write(nextSsh.length > 0 ? { ...rest, ssh: nextSsh } : rest);
	}

	async clearSsh(hostId: string): Promise<void> {
		const id = hostId.trim();
		if (!id || !this.usable() || !existsSync(this.file)) return;
		const data = await this.read();
		const current = data.ssh ?? [];
		if (!current.some((entry) => entry.hostId === id)) return;
		const nextSsh = current.filter((entry) => entry.hostId !== id);
		const { ssh: _old, ...rest } = data;
		await this.write(nextSsh.length > 0 ? { ...rest, ssh: nextSsh } : rest);
	}

	async renameSsh(oldHostId: string, newHostId: string): Promise<void> {
		const fromId = oldHostId.trim();
		const toId = newHostId.trim();
		if (!fromId || !toId || fromId === toId || !this.usable() || !existsSync(this.file)) return;
		const data = await this.read();
		const current = data.ssh ?? [];
		const existing = current.find((entry) => entry.hostId === fromId);
		const hadStaleTarget = current.some((entry) => entry.hostId === toId);
		if (!existing && !hadStaleTarget) return;
		const others = current.filter((entry) => entry.hostId !== fromId && entry.hostId !== toId);
		const nextSsh = existing ? [...others, { ...existing, hostId: toId }] : others;
		const { ssh: _old, ...rest } = data;
		await this.write(nextSsh.length > 0 ? { ...rest, ssh: nextSsh } : rest);
	}

	/** Safe boolean flags per hostId; never exposes password or passphrase values. */
	async sshFlags(): Promise<Map<string, { readonly passwordSet: boolean; readonly passphraseSet: boolean }>> {
		const out = new Map<string, { readonly passwordSet: boolean; readonly passphraseSet: boolean }>();
		if (!this.usable() || !existsSync(this.file)) return out;
		const data = await this.read();
		for (const entry of data.ssh ?? []) {
			out.set(entry.hostId, {
				passwordSet: Boolean(entry.password),
				passphraseSet: Boolean(entry.passphrase),
			});
		}
		return out;
	}

	/** Status for settings pages: which slots are saved, never the secret. */
	async status(): Promise<{ keychain: boolean; webdavOrigins: string[]; zotero: boolean }> {
		const keychain = this.usable() !== undefined;
		const data = keychain ? await this.read() : EMPTY;
		return { keychain, webdavOrigins: data.webdav.map((entry) => entry.origin), zotero: !!data.zotero };
	}

	/**
	 * One-time copy of the WebDAV / Zotero slots out of the retired managed-plugin store
	 * (`plugin-credentials.json`). The old file stays untouched as the rollback copy.
	 */
	async migrateLegacy(legacyFile: string): Promise<void> {
		if (!this.usable() || !existsSync(legacyFile)) return;
		const data = await this.read();
		if (data.migratedLegacy) return;
		const next: VaultData = { ...data, migratedLegacy: true };
		for (const [key, value] of Object.entries(readLegacy(legacyFile))) {
			const plugin = key.split("\t")[0] ?? "";
			const fields = value.fields ?? {};
			if (plugin.includes("pi-research") && !next.zotero && fields.libraryId)
				next.zotero = { apiKey: value.secret, libraryId: fields.libraryId, ...libraryType(fields) };
			const endpoint = fields.endpoint ?? fields.origin ?? fields.url;
			if (plugin.includes("pi-knowledge") && endpoint && fields.username !== undefined) {
				const origin = normalizeWebdavOrigin(endpoint);
				if (!next.webdav.some((entry) => entry.origin === origin))
					next.webdav = [...next.webdav, { origin, username: fields.username, password: value.secret }];
			}
		}
		await this.write(next);
	}
}

function libraryType(fields: Record<string, string>): Pick<ZoteroCredential, "libraryType"> {
	return fields.libraryType === "group" || fields.libraryType === "user"
		? { libraryType: fields.libraryType }
		: {};
}

function readLegacy(file: string): Record<string, { secret: string; fields?: Record<string, string> }> {
	const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
	const out: Record<string, { secret: string; fields?: Record<string, string> }> = {};
	for (const [key, value] of Object.entries(parsed)) {
		if (!value || typeof value !== "object") continue;
		const { secret, fields } = value as { secret?: unknown; fields?: unknown };
		if (typeof secret !== "string" || !secret) continue;
		out[key] = {
			secret,
			...(fields && typeof fields === "object" ? { fields: fields as Record<string, string> } : {}),
		};
	}
	return out;
}
