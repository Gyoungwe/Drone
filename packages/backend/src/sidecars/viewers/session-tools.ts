import { resolve } from "node:path";
import type { TSchema } from "typebox";
import { Check } from "typebox/value";
import { isPrototypeKey } from "../../nsh-host/handlers/settings-guards";
import type { ToolDefinition } from "../../session-engine/sdk";
import type { SidecarSupervisor } from "../supervisor";
import {
	CITATIONS_LOAD_AUDIT_SCHEMA,
	DATASET_OPEN_RUN_SCHEMA,
	DATASET_SET_VIEW_SCHEMA,
	DATASET_UPDATE_RUN_SCHEMA,
	EMPTY_VIEWER_PARAMS_SCHEMA,
} from "./viewer-schemas";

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
				...(opened.url ? { url: opened.url } : {}),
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
		description:
			"Load a citation audit report (disk paths extractionPath/verificationPath/factCheckPath/manuscriptPath or inline) into Citations Viewer (citations_viewer_mcp / scientific-literature_citations_viewer_mcp load_audit).",
		namespace: { name: "domain.literature-web" },
		pluginKey: "builtin:literature",
		viewId: "citations",
		action: "load_audit",
		parameters: CITATIONS_LOAD_AUDIT_SCHEMA,
	},
	{
		name: "citations_get_state",
		label: "Citations · get state",
		description:
			"Read the current Citations Viewer state (citations_viewer_mcp / scientific-literature_citations_viewer_mcp get_state).",
		namespace: { name: "domain.literature-web" },
		pluginKey: "builtin:literature",
		viewId: "citations",
		action: "get_state",
		parameters: EMPTY_VIEWER_PARAMS_SCHEMA,
	},
	{
		name: "dataset_open_run",
		label: "Dataset · open run",
		description:
			"Open a curated dataset run (disk paths dataFile/dataFiles/inputsFile/schemaFile or inline) in Curated Dataset Viewer (dataset_viewer / scientific-literature_dataset_viewer open_run).",
		namespace: { name: "domain.data-compute" },
		pluginKey: "builtin:compute",
		viewId: "dataset",
		action: "open_run",
		parameters: DATASET_OPEN_RUN_SCHEMA,
	},
	{
		name: "dataset_get_progress",
		label: "Dataset · get progress",
		description:
			"Read live curation progress counters and revision of the active dataset run (dataset_viewer get_progress).",
		namespace: { name: "domain.data-compute" },
		pluginKey: "builtin:compute",
		viewId: "dataset",
		action: "get_progress",
		parameters: EMPTY_VIEWER_PARAMS_SCHEMA,
	},
	{
		name: "dataset_get_state",
		label: "Dataset · get state",
		description: "Read the current filtered dataset table and metadata (dataset_viewer get_state).",
		namespace: { name: "domain.data-compute" },
		pluginKey: "builtin:compute",
		viewId: "dataset",
		action: "get_state",
		parameters: EMPTY_VIEWER_PARAMS_SCHEMA,
	},
	{
		name: "dataset_update_run",
		label: "Dataset · update run",
		description:
			"Update dataset curation status, disk files, reload flag, or rows with optional expectedRevision (dataset_viewer update_run).",
		namespace: { name: "domain.data-compute" },
		pluginKey: "builtin:compute",
		viewId: "dataset",
		action: "update_run",
		parameters: DATASET_UPDATE_RUN_SCHEMA,
	},
	{
		name: "dataset_clear_run",
		label: "Dataset · clear run",
		description: "Clear the active dataset curation run (dataset_viewer clear_run).",
		namespace: { name: "domain.data-compute" },
		pluginKey: "builtin:compute",
		viewId: "dataset",
		action: "clear_run",
		parameters: EMPTY_VIEWER_PARAMS_SCHEMA,
	},
	{
		name: "dataset_set_view",
		label: "Dataset · set view",
		description:
			"Update search, sorting, columnFilters, hiddenColumns, columnOrder, or pageSize in Curated Dataset Viewer (dataset_viewer set_view).",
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
