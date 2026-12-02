import type {
	PluginRecordAdoptions,
	PluginSessionRecordAdoptionCommitInput,
	PluginSessionRecordAdoptionInspectionInput,
} from "@gyoungwe/plugin-api/runtime";
import { Type } from "typebox";
import type { SessionDirectory } from "../session/registry";
import type { SessionRecordStore } from "../session-engine/session-records";
import type { PluginCapabilityContext, PluginCapabilityHandler } from "./runtime-capabilities";
import { requirePluginSession } from "./session-caller";

const logicalType = Type.String({ minLength: 1, maxLength: 128 });
const hash = Type.String({ pattern: "^[a-f0-9]{64}$" });
const json = Type.Cyclic(
	{
		Json: Type.Union([
			Type.Null(),
			Type.Boolean(),
			Type.Number(),
			Type.String(),
			Type.Array(Type.Ref("Json")),
			Type.Record(Type.String(), Type.Ref("Json")),
		]),
	},
	"Json",
);

/** The host composition root supplies declarations from this activation's verified installed source. */
export function sessionAdoptionCapabilityHandlers(
	registry: SessionDirectory,
	store: SessionRecordStore,
	declarations: PluginRecordAdoptions | undefined,
): Record<"session.records.adoption.inspect" | "session.records.adoption.commit", PluginCapabilityHandler> {
	function declarationFor(type: string) {
		const declaration = declarations?.[type];
		if (!declaration || !Object.hasOwn(declarations, type))
			throw new Error(`Undeclared legacy checkpoint adoption: ${type}`);
		return declaration;
	}
	function entryFor(context: PluginCapabilityContext) {
		const entry = requirePluginSession(registry, context);
		if (entry.readOnly || !entry.session.settingsManager.isProjectTrusted())
			throw new Error("Legacy checkpoint adoption requires a writable trusted session");
		return entry;
	}
	return {
		"session.records.adoption.inspect": {
			effect: "write",
			// T727: importing this plugin's own declared legacy checkpoint is its own bookkeeping, not asked;
			// a writable trusted session and the installed declaration remain required (entryFor/declarationFor).
			approval: "own",
			inputSchema: Type.Object({ type: logicalType }, { additionalProperties: false }),
			resultSchema: Type.Object(
				{
					state: Type.Union(
						["candidate", "absent", "already-adopted", "deferred"].map((state) => Type.Literal(state)),
					),
					legacyType: logicalType,
					supportedFromVersions: Type.Array(Type.String()),
					creator: Type.Literal("unknown"),
					packageVersion: Type.Literal("unknown"),
					candidate: Type.Union([
						Type.Null(),
						Type.Object({ id: Type.String(), hash, data: json }, { additionalProperties: false }),
					]),
				},
				{ additionalProperties: false },
			),
			execute: async (raw, context) => {
				const input = raw as PluginSessionRecordAdoptionInspectionInput;
				return store.inspectAdoption(
					entryFor(context),
					context.pluginId,
					input.type,
					declarationFor(input.type),
					() => {
						entryFor(context);
					},
				);
			},
		},
		"session.records.adoption.commit": {
			effect: "write",
			approval: "own",
			inputSchema: Type.Object(
				{
					type: logicalType,
					legacyId: Type.String({ minLength: 1, maxLength: 128 }),
					legacyHash: hash,
					data: json,
				},
				{ additionalProperties: false },
			),
			resultSchema: Type.Object(
				{
					state: Type.Literal("adopted"),
					id: Type.String(),
					durability: Type.Literal("durable"),
					legacyId: Type.String(),
					legacyHash: hash,
				},
				{ additionalProperties: false },
			),
			execute: async (raw, context) => {
				const input = raw as PluginSessionRecordAdoptionCommitInput;
				return store.commitAdoption(
					entryFor(context),
					context.pluginId,
					input,
					declarationFor(input.type),
					() => {
						entryFor(context);
					},
				);
			},
		},
	};
}
