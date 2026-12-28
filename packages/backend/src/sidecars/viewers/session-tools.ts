import { resolve } from "node:path";
import { Type } from "typebox";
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

const EMPTY_PARAMS = Type.Object({});
const CITATION_CLAIM_SCHEMA = Type.Object({
	id: Type.Optional(Type.String({ description: "Stable claim ID (e.g. claim-1)" })),
	claimText: Type.String({ description: "Manuscript claim statement being audited" }),
	verdict: Type.Union([
		Type.Literal("supported"),
		Type.Literal("partial"),
		Type.Literal("contradicted"),
		Type.Literal("unverified"),
	]),
	citationKey: Type.Optional(Type.String({ description: "Reference key or DOI identifier" })),
	sourceTitle: Type.Optional(Type.String()),
	locator: Type.Optional(Type.String({ description: "Section, figure, or page locator (e.g. p.14)" })),
	page: Type.Optional(Type.Integer({ minimum: 1 })),
	evidenceQuote: Type.Optional(Type.String({ description: "Direct supporting or contradicting quote" })),
	notes: Type.Optional(Type.String()),
});
const CITATION_REF_SCHEMA = Type.Object({
	key: Type.Optional(Type.String()),
	title: Type.String(),
	authors: Type.Optional(Type.String()),
	year: Type.Optional(Type.String()),
	doi: Type.Optional(Type.String()),
	status: Type.Optional(
		Type.Union([
			Type.Literal("verified"),
			Type.Literal("mismatch"),
			Type.Literal("missing"),
			Type.Literal("unverified"),
		]),
	),
	discrepancies: Type.Optional(Type.Array(Type.String())),
});
const CITATIONS_LOAD_AUDIT_SCHEMA = Type.Object({
	title: Type.Optional(Type.String({ description: "Audit report title" })),
	manuscriptName: Type.Optional(Type.String()),
	artifactId: Type.Optional(Type.String()),
	claims: Type.Array(CITATION_CLAIM_SCHEMA, { description: "Audited claims with verdicts and locators" }),
	references: Type.Optional(Type.Array(CITATION_REF_SCHEMA)),
});
const DATASET_CELL_VALUE = Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()]);
const DATASET_ROW_SCHEMA = Type.Object({
	id: Type.Optional(Type.String()),
	values: Type.Record(Type.String(), DATASET_CELL_VALUE, { description: "Column-to-value map" }),
	evidenceQuote: Type.Optional(Type.String()),
	sourceLink: Type.Optional(Type.String()),
	locator: Type.Optional(Type.String()),
	flags: Type.Optional(Type.Array(Type.String())),
});
const DATASET_STATUS_SCHEMA = Type.Union([
	Type.Literal("idle"),
	Type.Literal("running"),
	Type.Literal("completed"),
	Type.Literal("failed"),
]);
const DATASET_OPEN_RUN_SCHEMA = Type.Object({
	runId: Type.Optional(Type.String()),
	title: Type.Optional(Type.String()),
	columns: Type.Optional(Type.Array(Type.String())),
	rows: Type.Optional(Type.Array(DATASET_ROW_SCHEMA)),
	total: Type.Optional(Type.Integer({ minimum: 0 })),
	completed: Type.Optional(Type.Integer({ minimum: 0 })),
	status: Type.Optional(DATASET_STATUS_SCHEMA),
	message: Type.Optional(Type.String()),
});
const DATASET_UPDATE_RUN_SCHEMA = Type.Object({
	expectedRevision: Type.Integer({
		minimum: 0,
		description: "Current dataset revision for optimistic concurrency",
	}),
	status: Type.Optional(DATASET_STATUS_SCHEMA),
	completed: Type.Optional(Type.Integer({ minimum: 0 })),
	total: Type.Optional(Type.Integer({ minimum: 0 })),
	message: Type.Optional(Type.String()),
	upsertRows: Type.Optional(Type.Array(DATASET_ROW_SCHEMA)),
	removeRowIds: Type.Optional(Type.Array(Type.String())),
});
const DATASET_SET_VIEW_SCHEMA = Type.Object({
	search: Type.Optional(Type.String()),
	sortBy: Type.Optional(Type.String()),
	sortDir: Type.Optional(Type.Union([Type.Literal("asc"), Type.Literal("desc")])),
	visibleColumns: Type.Optional(Type.Array(Type.String())),
	filters: Type.Optional(Type.Record(Type.String(), Type.String())),
});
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
		readonly pluginKey: "builtin:literature" | "builtin:compute";
		readonly viewId: "citations" | "dataset";
		readonly action: string;
		readonly parameters: unknown;
	},
): ToolDefinition {
	return {
		name: spec.name,
		label: spec.label,
		description: spec.description,
		exposure: "deferred",
		parameters: spec.parameters,
		execute: async (_id, raw, _signal, _update, ctx) => {
			const boundCwd = opts.cwd || ctx.cwd;
			const boundSessionId = opts.getSessionId();
			const opened = await opts.supervisor.open({
				pluginKey: spec.pluginKey,
				viewId: spec.viewId,
				cwd: boundCwd,
				...(boundSessionId ? { sessionId: boundSessionId } : {}),
			});
			const payload = stripScopeOverrides(raw);
			const expectedRevision =
				typeof payload.expectedRevision === "number"
					? payload.expectedRevision
					: typeof payload.revision === "number"
						? payload.revision
						: undefined;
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
		pluginKey: "builtin:literature",
		viewId: "citations",
		action: "load_audit",
		parameters: CITATIONS_LOAD_AUDIT_SCHEMA,
	},
	{
		name: "citations_get_state",
		label: "Citations · get state",
		description: "Read the current Citations Viewer state for this session.",
		pluginKey: "builtin:literature",
		viewId: "citations",
		action: "get_state",
		parameters: EMPTY_PARAMS,
	},
	{
		name: "dataset_open_run",
		label: "Dataset · open run",
		description: "Open a new curated dataset run in the Curated Dataset Viewer sidecar.",
		pluginKey: "builtin:compute",
		viewId: "dataset",
		action: "open_run",
		parameters: DATASET_OPEN_RUN_SCHEMA,
	},
	{
		name: "dataset_get_progress",
		label: "Dataset · get progress",
		description: "Read curation progress counters and revision of the active dataset run.",
		pluginKey: "builtin:compute",
		viewId: "dataset",
		action: "get_progress",
		parameters: EMPTY_PARAMS,
	},
	{
		name: "dataset_get_state",
		label: "Dataset · get state",
		description: "Read the current filtered dataset table and metadata.",
		pluginKey: "builtin:compute",
		viewId: "dataset",
		action: "get_state",
		parameters: EMPTY_PARAMS,
	},
	{
		name: "dataset_update_run",
		label: "Dataset · update run",
		description: "Update dataset curation rows or progress with optimistic expectedRevision check.",
		pluginKey: "builtin:compute",
		viewId: "dataset",
		action: "update_run",
		parameters: DATASET_UPDATE_RUN_SCHEMA,
	},
	{
		name: "dataset_clear_run",
		label: "Dataset · clear run",
		description: "Clear the active dataset curation run.",
		pluginKey: "builtin:compute",
		viewId: "dataset",
		action: "clear_run",
		parameters: EMPTY_PARAMS,
	},
	{
		name: "dataset_set_view",
		label: "Dataset · set view",
		description: "Update search, sort, or column filters in the Curated Dataset Viewer.",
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
