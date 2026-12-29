import { resolve } from "node:path";
import { type TSchema, Type } from "typebox";
import { Check } from "typebox/value";
import { isPrototypeKey } from "../../nsh-host/handlers/settings-guards";
import type { ToolDefinition } from "../../session-engine/sdk";
import type { SidecarSupervisor } from "../supervisor";

const hostSupervisors = new Map<string, SidecarSupervisor>();

export function registerHostSidecarSupervisor(agentDir: string, supervisor: SidecarSupervisor): () => void {
	const key = resolve(agentDir);
	hostSupervisors.set(key, supervisor);
	return () => {
		if (hostSupervisors.get(key) === supervisor) hostSupervisors.delete(key);
	};
}

export function getHostSidecarSupervisor(agentDir: string): SidecarSupervisor | undefined {
	return hostSupervisors.get(resolve(agentDir));
}

export interface ScienceViewerToolsOptions {
	readonly supervisor: SidecarSupervisor;
	readonly cwd: string;
	readonly getSessionId: () => string | undefined;
}

const EMPTY_PARAMS = Type.Object({}, { additionalProperties: false });
const CITATION_CLAIM_SCHEMA = Type.Object(
	{
		id: Type.Optional(Type.String({ maxLength: 128, description: "Stable claim ID (e.g. claim-1)" })),
		claimText: Type.String({ maxLength: 4_000, description: "Manuscript claim statement being audited" }),
		verdict: Type.Union([
			Type.Literal("supported"),
			Type.Literal("partial"),
			Type.Literal("contradicted"),
			Type.Literal("unverified"),
		]),
		citationKey: Type.Optional(
			Type.String({ maxLength: 256, description: "Reference key or DOI identifier" }),
		),
		sourceTitle: Type.Optional(Type.String({ maxLength: 512 })),
		locator: Type.Optional(
			Type.String({ maxLength: 256, description: "Section, figure, or page locator (e.g. p.14)" }),
		),
		page: Type.Optional(Type.Integer({ minimum: 1, maximum: 100_000 })),
		evidenceQuote: Type.Optional(
			Type.String({ maxLength: 4_000, description: "Direct supporting or contradicting quote" }),
		),
		notes: Type.Optional(Type.String({ maxLength: 2_000 })),
	},
	{ additionalProperties: false },
);
const CITATION_REF_SCHEMA = Type.Object(
	{
		key: Type.Optional(Type.String({ maxLength: 256 })),
		title: Type.String({ maxLength: 512 }),
		authors: Type.Optional(Type.String({ maxLength: 1_000 })),
		year: Type.Optional(Type.String({ maxLength: 32 })),
		doi: Type.Optional(Type.String({ maxLength: 256 })),
		status: Type.Optional(
			Type.Union([
				Type.Literal("verified"),
				Type.Literal("mismatch"),
				Type.Literal("missing"),
				Type.Literal("unverified"),
			]),
		),
		discrepancies: Type.Optional(Type.Array(Type.String({ maxLength: 512 }), { maxItems: 64 })),
	},
	{ additionalProperties: false },
);
const CITATION_PAGE_SCHEMA = Type.Object(
	{
		page: Type.Integer({ minimum: 1, maximum: 100_000, description: "1-based manuscript page number" }),
		text: Type.String({ maxLength: 65_536, description: "Extracted plain text of the page" }),
	},
	{ additionalProperties: false },
);
const CITATIONS_LOAD_AUDIT_SCHEMA = Type.Object(
	{
		title: Type.Optional(Type.String({ maxLength: 256, description: "Audit report title" })),
		manuscriptName: Type.Optional(Type.String({ maxLength: 256 })),
		manuscriptTitle: Type.Optional(
			Type.String({ maxLength: 256, description: "Display title of the audited manuscript" }),
		),
		artifactId: Type.Optional(Type.String({ maxLength: 256 })),
		claims: Type.Optional(
			Type.Array(CITATION_CLAIM_SCHEMA, {
				maxItems: 500,
				description: "Audited claims with verdicts and locators",
			}),
		),
		references: Type.Optional(Type.Array(CITATION_REF_SCHEMA, { maxItems: 500 })),
		pages: Type.Optional(
			Type.Array(CITATION_PAGE_SCHEMA, {
				maxItems: 200,
				description: "Optional manuscript page text for right-pane page locator & <mark> highlight",
			}),
		),
	},
	{ additionalProperties: false },
);
const DATASET_CELL_VALUE = Type.Union([
	Type.String({ maxLength: 2_000 }),
	Type.Number(),
	Type.Boolean(),
	Type.Null(),
]);
const DATASET_ROW_SCHEMA = Type.Object(
	{
		id: Type.Optional(Type.String({ maxLength: 128 })),
		values: Type.Record(Type.String({ maxLength: 128 }), DATASET_CELL_VALUE, {
			description: "Column-to-value map",
		}),
		evidenceQuote: Type.Optional(Type.String({ maxLength: 2_000 })),
		sourceLink: Type.Optional(Type.String({ maxLength: 512 })),
		locator: Type.Optional(Type.String({ maxLength: 256 })),
		flags: Type.Optional(Type.Array(Type.String({ maxLength: 64 }), { maxItems: 16 })),
	},
	{ additionalProperties: false },
);
const DATASET_STATUS_SCHEMA = Type.Union([
	Type.Literal("idle"),
	Type.Literal("running"),
	Type.Literal("completed"),
	Type.Literal("failed"),
]);
const DATASET_COLUMN_SCHEMA = Type.Union([
	Type.String({ maxLength: 128 }),
	Type.Object(
		{
			key: Type.String({ maxLength: 128 }),
			label: Type.Optional(Type.String({ maxLength: 128 })),
		},
		{ additionalProperties: false },
	),
]);
const DATASET_OPEN_RUN_SCHEMA = Type.Object(
	{
		runId: Type.Optional(Type.String({ maxLength: 128 })),
		title: Type.Optional(Type.String({ maxLength: 256 })),
		columns: Type.Optional(Type.Array(DATASET_COLUMN_SCHEMA, { maxItems: 128 })),
		columnLabels: Type.Optional(
			Type.Record(Type.String({ maxLength: 128 }), Type.String({ maxLength: 128 }), {
				maxProperties: 128,
				description: "Optional human-readable display labels for column keys",
			}),
		),
		rows: Type.Optional(Type.Array(DATASET_ROW_SCHEMA, { maxItems: 2_000 })),
		total: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
		completed: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
		status: Type.Optional(DATASET_STATUS_SCHEMA),
		message: Type.Optional(Type.String({ maxLength: 512 })),
	},
	{ additionalProperties: false },
);
const DATASET_UPDATE_RUN_SCHEMA = Type.Object(
	{
		expectedRevision: Type.Integer({
			minimum: 0,
			description: "Current dataset revision for optimistic concurrency",
		}),
		status: Type.Optional(DATASET_STATUS_SCHEMA),
		completed: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
		total: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
		message: Type.Optional(Type.String({ maxLength: 512 })),
		upsertRows: Type.Optional(Type.Array(DATASET_ROW_SCHEMA, { maxItems: 2_000 })),
		removeRowIds: Type.Optional(Type.Array(Type.String({ maxLength: 128 }), { maxItems: 2_000 })),
	},
	{ additionalProperties: false },
);
const DATASET_SET_VIEW_SCHEMA = Type.Object(
	{
		search: Type.Optional(Type.String({ maxLength: 256 })),
		sortBy: Type.Optional(Type.String({ maxLength: 128 })),
		sortDir: Type.Optional(Type.Union([Type.Literal("asc"), Type.Literal("desc")])),
		visibleColumns: Type.Optional(Type.Array(Type.String({ maxLength: 128 }), { maxItems: 128 })),
		filters: Type.Optional(Type.Record(Type.String({ maxLength: 128 }), Type.String({ maxLength: 256 }))),
	},
	{ additionalProperties: false },
);
const MAX_TOOL_PAYLOAD_BYTES = 512 * 1024;
const MAX_SANITIZE_DEPTH = 10;
const BLOCKED_SCOPE_KEYS = new Set([
	"projectCwd",
	"projectRoot",
	"cwd",
	"sessionId",
	"callerScope",
	"scope",
	"instanceId",
	"pluginKey",
	"viewId",
]);

function sanitizeNestedValue(value: unknown, depth: number): unknown {
	if (depth > MAX_SANITIZE_DEPTH) return undefined;
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) {
		return value.map((item) => sanitizeNestedValue(item, depth + 1));
	}
	const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		if (isPrototypeKey(k)) continue;
		out[k] = sanitizeNestedValue(v, depth + 1);
	}
	return { ...out };
}

function stripScopeOverrides(raw: unknown): Record<string, unknown> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	let serializedLen = 0;
	try {
		serializedLen = Buffer.byteLength(JSON.stringify(raw), "utf8");
	} catch {
		throw new Error("Viewer tool payload must be JSON-serializable");
	}
	if (serializedLen > MAX_TOOL_PAYLOAD_BYTES) {
		throw new Error(`Viewer tool payload exceeds max size (${MAX_TOOL_PAYLOAD_BYTES} bytes)`);
	}
	const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		if (BLOCKED_SCOPE_KEYS.has(k) || isPrototypeKey(k)) continue;
		out[k] = sanitizeNestedValue(v, 1);
	}
	return { ...out };
}

function makeViewerTool(
	opts: ScienceViewerToolsOptions,
	spec: {
		readonly name: string;
		readonly label: string;
		readonly description: string;
		readonly namespace: { readonly name: "domain.literature-web" | "domain.data-compute" };
		readonly pluginKey: "builtin:literature" | "builtin:compute";
		readonly viewId: "citations" | "dataset";
		readonly action: string;
		readonly parameters: TSchema;
	},
): ToolDefinition {
	return {
		name: spec.name,
		label: spec.label,
		description: spec.description,
		exposure: "deferred",
		namespace: spec.namespace,
		parameters: spec.parameters,
		execute: async (_id, raw, _signal, _update, ctx) => {
			const payload = stripScopeOverrides(raw);
			if (!Check(spec.parameters, payload)) {
				throw new Error(`Invalid arguments for ${spec.name}`);
			}
			const boundCwd = opts.cwd || ctx.cwd;
			const boundSessionId = opts.getSessionId();
			const opened = await opts.supervisor.open({
				pluginKey: spec.pluginKey,
				viewId: spec.viewId,
				cwd: boundCwd,
				...(boundSessionId ? { sessionId: boundSessionId } : {}),
			});
			const expectedRevision =
				typeof payload.expectedRevision === "number" ? payload.expectedRevision : undefined;
			const res = await opts.supervisor.action({
				instanceId: opened.instanceId,
				action: spec.action,
				payload,
				...(expectedRevision !== undefined ? { expectedRevision } : {}),
			});
			const details = {
				ok: res.ok,
				instanceId: opened.instanceId,
				panelKey: opened.panelKey,
				...(res.revision !== undefined ? { revision: res.revision } : {}),
				...(res.data !== undefined ? { data: res.data } : {}),
				...(res.error ? { error: res.error } : {}),
			};
			if (!res.ok) {
				throw new Error(res.error ?? `${spec.name} failed`);
			}
			return {
				content: [{ type: "text", text: JSON.stringify(details) }],
				details,
			};
		},
	} as ToolDefinition;
}

const VIEWER_TOOL_SPECS = [
	{
		name: "citations_load_audit",
		label: "Citations · load audit",
		description: "Load a citation audit report into the current session's Citations Viewer sidecar.",
		namespace: { name: "domain.literature-web" },
		pluginKey: "builtin:literature",
		viewId: "citations",
		action: "load_audit",
		parameters: CITATIONS_LOAD_AUDIT_SCHEMA,
	},
	{
		name: "citations_get_state",
		label: "Citations · get state",
		description: "Read the current Citations Viewer state for this session.",
		namespace: { name: "domain.literature-web" },
		pluginKey: "builtin:literature",
		viewId: "citations",
		action: "get_state",
		parameters: EMPTY_PARAMS,
	},
	{
		name: "dataset_open_run",
		label: "Dataset · open run",
		description: "Open a new curated dataset run in the Curated Dataset Viewer sidecar.",
		namespace: { name: "domain.data-compute" },
		pluginKey: "builtin:compute",
		viewId: "dataset",
		action: "open_run",
		parameters: DATASET_OPEN_RUN_SCHEMA,
	},
	{
		name: "dataset_get_progress",
		label: "Dataset · get progress",
		description: "Read curation progress counters and revision of the active dataset run.",
		namespace: { name: "domain.data-compute" },
		pluginKey: "builtin:compute",
		viewId: "dataset",
		action: "get_progress",
		parameters: EMPTY_PARAMS,
	},
	{
		name: "dataset_get_state",
		label: "Dataset · get state",
		description: "Read the current filtered dataset table and metadata.",
		namespace: { name: "domain.data-compute" },
		pluginKey: "builtin:compute",
		viewId: "dataset",
		action: "get_state",
		parameters: EMPTY_PARAMS,
	},
	{
		name: "dataset_update_run",
		label: "Dataset · update run",
		description: "Update dataset curation rows or progress with optimistic expectedRevision check.",
		namespace: { name: "domain.data-compute" },
		pluginKey: "builtin:compute",
		viewId: "dataset",
		action: "update_run",
		parameters: DATASET_UPDATE_RUN_SCHEMA,
	},
	{
		name: "dataset_clear_run",
		label: "Dataset · clear run",
		description: "Clear the active dataset curation run.",
		namespace: { name: "domain.data-compute" },
		pluginKey: "builtin:compute",
		viewId: "dataset",
		action: "clear_run",
		parameters: EMPTY_PARAMS,
	},
	{
		name: "dataset_set_view",
		label: "Dataset · set view",
		description: "Update search, sort, or column filters in the Curated Dataset Viewer.",
		namespace: { name: "domain.data-compute" },
		pluginKey: "builtin:compute",
		viewId: "dataset",
		action: "set_view",
		parameters: DATASET_SET_VIEW_SCHEMA,
	},
] as const;

/**
 * Registers the 8 built-in `citations_viewer` and `curated_dataset_viewer` tools as standard Pi
 * `ToolDefinition[]` bound to the host-level `SidecarSupervisor` and unforgeable session scope.
 */
export function createScienceViewerTools(opts: ScienceViewerToolsOptions): ToolDefinition[] {
	return VIEWER_TOOL_SPECS.map((spec) => makeViewerTool(opts, spec));
}
