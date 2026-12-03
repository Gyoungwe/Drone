import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { KeyProtector } from "../storage/host-signing-key";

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
const vaultSchema = Type.Object(
	{
		v: Type.Literal(1),
		webdav: Type.Array(webdavSchema),
		zotero: Type.Optional(zoteroSchema),
		migratedLegacy: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);

export type WebdavCredential = Static<typeof webdavSchema>;
export type ZoteroCredential = Static<typeof zoteroSchema>;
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
	if (url.protocol === "http:" && !isLocalHost(url.hostname))
		throw new Error("Plain HTTP is allowed only for localhost, loopback or private LAN IPv4 addresses");
	return url.origin;
}

function isLocalHost(hostname: string): boolean {
	if (hostname === "localhost" || hostname === "[::1]") return true;
	const parts = hostname.split(".").map(Number);
	if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
		return false;
	const [a = 0, b = 0] = parts;
	return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/**
 * WebDAV / Zotero secrets kept by the host and encrypted with the system keychain (Electron
 * `safeStorage`, injected). Secrets never enter settings, `process.env`, logs or tool details.
 * Without a usable keychain nothing is stored and every lookup answers `null`.
 */
export class HostCredentialVault {
	constructor(
		private readonly file: string,
		private readonly protector: () => KeyProtector | undefined,
	) {}

	private usable(): KeyProtector | undefined {
		const protector = this.protector();
		if (!protector?.isEncryptionAvailable()) return undefined;
		const backend = protector.getSelectedStorageBackend?.();
		return backend === "basic_text" || backend === "unknown" ? undefined : protector;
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
		await mkdir(dirname(this.file), { recursive: true });
		const temporary = `${this.file}.${process.pid}.tmp`;
		await writeFile(temporary, protector.encryptString(JSON.stringify(data)), { mode: 0o600 });
		await rename(temporary, this.file);
		const back = await this.read();
		if (JSON.stringify(back) !== JSON.stringify(data)) throw new Error("Credential vault read-back mismatch");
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
		const data = await this.read();
		await this.write({
			...data,
			webdav: [...data.webdav.filter((entry) => entry.origin !== origin), { origin, username, password }],
		});
	}

	async clearWebdav(endpoint: string): Promise<void> {
		const origin = normalizeWebdavOrigin(endpoint);
		const data = await this.read();
		await this.write({ ...data, webdav: data.webdav.filter((entry) => entry.origin !== origin) });
	}

	async saveZotero(value: ZoteroCredential | null): Promise<void> {
		const { zotero: _old, ...rest } = await this.read();
		await this.write(value ? { ...rest, zotero: value } : rest);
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
