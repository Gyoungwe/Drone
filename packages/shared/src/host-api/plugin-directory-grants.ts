import { Type } from "typebox";
import { type ClientOf, defineDomain } from "./define";

/** The directory categories a managed plugin may declare; a `-write` kind also covers its read kind. */
export type PluginDirectoryGrantKind =
	| "state"
	| "state-write"
	| "files"
	| "files-write"
	| "binary-state"
	| "binary-state-write";

/** One remembered directory grant as the settings page shows it. Paths are realpaths; no secrets. */
export interface PluginDirectoryGrant {
	pluginId: string;
	kind: PluginDirectoryGrantKind;
	paths: string[];
	grantedAt: string;
}

const Id = Type.String({ minLength: 1, maxLength: 256 });
const Kind = Type.Union([
	Type.Literal("state"),
	Type.Literal("state-write"),
	Type.Literal("files"),
	Type.Literal("files-write"),
	Type.Literal("binary-state"),
	Type.Literal("binary-state-write"),
]);
const Grant = Type.Object(
	{ pluginId: Id, kind: Kind, paths: Type.Array(Type.String()), grantedAt: Type.String() },
	{ additionalProperties: false },
);

/** Settings page access to the directories the host remembers for managed plugins. */
export const PluginDirectoryGrantsContract = defineDomain("pluginDirectoryGrants", {
	methods: {
		listPluginDirectoryGrants: {
			args: Type.Tuple([]),
			result: Type.Array(Type.Unsafe<PluginDirectoryGrant>(Grant)),
		},
		revokePluginDirectoryGrant: {
			args: Type.Tuple([Type.Object({ pluginId: Id, kind: Kind }, { additionalProperties: false })]),
			result: Type.Void(),
		},
	},
});

export type PluginDirectoryGrantsApi = ClientOf<typeof PluginDirectoryGrantsContract>;
