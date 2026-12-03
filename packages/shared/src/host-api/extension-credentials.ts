import { type Static, Type } from "typebox";
import type { ZoteroStatus } from "../zotero";
import { defineDomain } from "./define";

const Text = Type.String({ maxLength: 512 });

export const ExtensionCredentialStatusSchema = Type.Object(
	{
		/** A usable system keychain; without one nothing can be saved. */
		keychain: Type.Boolean(),
		/** Normalized WebDAV origins with a saved login (never the secret). */
		webdavOrigins: Type.Array(Type.String()),
		zotero: Type.Boolean(),
	},
	{ additionalProperties: false },
);
export type ExtensionCredentialStatus = Static<typeof ExtensionCredentialStatusSchema>;

export const ZoteroCredentialInputSchema = Type.Object(
	{
		apiKey: Type.Optional(Text),
		libraryType: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("group")])),
		libraryId: Type.Optional(Text),
		localApiKey: Type.Optional(Text),
		localServerId: Type.Optional(Text),
	},
	{ additionalProperties: false },
);
export type ZoteroCredentialInput = Static<typeof ZoteroCredentialInputSchema>;

export const WebdavCredentialInputSchema = Type.Object(
	{ endpoint: Type.String({ minLength: 1, maxLength: 512 }), username: Text, password: Text },
	{ additionalProperties: false },
);
export type WebdavCredentialInput = Static<typeof WebdavCredentialInputSchema>;

/**
 * Secrets the harness answers to `pi-research:credential` (Zotero) and `pi-knowledge:credential`
 * (WebDAV), kept in the system keychain. Write methods are desktop-only; nothing returns a secret.
 */
export const ExtensionCredentialsContract = defineDomain("extensionCredentials", {
	methods: {
		status: { args: Type.Tuple([]), result: ExtensionCredentialStatusSchema },
		/** Zotero desktop / local API reachability for the connector page. */
		zoteroStatus: { args: Type.Tuple([]), result: Type.Unsafe<ZoteroStatus>({ type: "object" }) },
		saveZotero: {
			args: Type.Tuple([Type.Union([ZoteroCredentialInputSchema, Type.Null()])]),
			result: ExtensionCredentialStatusSchema,
			access: "desktop",
		},
		saveWebdav: {
			args: Type.Tuple([WebdavCredentialInputSchema]),
			result: ExtensionCredentialStatusSchema,
			access: "desktop",
		},
		clearWebdav: {
			args: Type.Tuple([Type.String({ minLength: 1, maxLength: 512 })]),
			result: ExtensionCredentialStatusSchema,
			access: "desktop",
		},
	},
});

export interface ExtensionCredentialsApi {
	getExtensionCredentialStatus(): Promise<ExtensionCredentialStatus>;
	getZoteroStatus(): Promise<ZoteroStatus>;
	/** `null` forgets the saved Zotero login. */
	saveZoteroCredential(input: ZoteroCredentialInput | null): Promise<ExtensionCredentialStatus>;
	saveWebdavCredential(input: WebdavCredentialInput): Promise<ExtensionCredentialStatus>;
	clearWebdavCredential(endpoint: string): Promise<ExtensionCredentialStatus>;
}
