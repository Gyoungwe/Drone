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

const ANY_RECORD = Type.Record(Type.String(), Type.Unknown());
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
	},
): ToolDefinition {
	return {
		name: spec.name,
		label: spec.label,
		description: spec.description,
		exposure: "deferred",
		parameters: ANY_RECORD,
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

/**
 * Registers the 8 built-in `citations_viewer` and `curated_dataset_viewer` tools as standard Pi
 * `ToolDefinition[]` bound to the host-level `SidecarSupervisor` and unforgeable session scope.
 */
export function createScienceViewerTools(opts: ScienceViewerToolsOptions): ToolDefinition[] {
	return [
		makeViewerTool(opts, {
			name: "citations_load_audit",
			label: "Citations · load audit",
			description: "Load a citation audit report into the current session's Citations Viewer sidecar.",
			pluginKey: "builtin:literature",
			viewId: "citations",
			action: "load_audit",
		}),
		makeViewerTool(opts, {
			name: "citations_get_state",
			label: "Citations · get state",
			description: "Read the current Citations Viewer state for this session.",
			pluginKey: "builtin:literature",
			viewId: "citations",
			action: "get_state",
		}),
		makeViewerTool(opts, {
			name: "dataset_open_run",
			label: "Dataset · open run",
			description: "Open a new curated dataset run in the Curated Dataset Viewer sidecar.",
			pluginKey: "builtin:compute",
			viewId: "dataset",
			action: "open_run",
		}),
		makeViewerTool(opts, {
			name: "dataset_get_progress",
			label: "Dataset · get progress",
			description: "Read curation progress counters and revision of the active dataset run.",
			pluginKey: "builtin:compute",
			viewId: "dataset",
			action: "get_progress",
		}),
		makeViewerTool(opts, {
			name: "dataset_get_state",
			label: "Dataset · get state",
			description: "Read the current filtered dataset table and metadata.",
			pluginKey: "builtin:compute",
			viewId: "dataset",
			action: "get_state",
		}),
		makeViewerTool(opts, {
			name: "dataset_update_run",
			label: "Dataset · update run",
			description: "Update dataset curation rows or progress with optimistic expectedRevision check.",
			pluginKey: "builtin:compute",
			viewId: "dataset",
			action: "update_run",
		}),
		makeViewerTool(opts, {
			name: "dataset_clear_run",
			label: "Dataset · clear run",
			description: "Clear the active dataset curation run.",
			pluginKey: "builtin:compute",
			viewId: "dataset",
			action: "clear_run",
		}),
		makeViewerTool(opts, {
			name: "dataset_set_view",
			label: "Dataset · set view",
			description: "Update search, sort, or column filters in the Curated Dataset Viewer.",
			pluginKey: "builtin:compute",
			viewId: "dataset",
			action: "set_view",
		}),
	];
}
