import type { CitationsAuditPayload, CitationsViewerEngine } from "./citations";
import {
	type CuratedDatasetViewerEngine,
	DatasetRevisionConflictError,
	type OpenDatasetRunInput,
	type UpdateDatasetRunInput,
} from "./dataset";

export const CITATIONS_MCP_SERVER_ID = "citations_viewer_mcp" as const;
export const DATASET_MCP_SERVER_ID = "dataset_viewer" as const;

export interface ViewerMcpToolSpec {
	readonly server: "citations_viewer" | "curated_dataset_viewer";
	readonly agServer?: typeof CITATIONS_MCP_SERVER_ID | typeof DATASET_MCP_SERVER_ID;
	readonly name: string;
	readonly aliases?: readonly string[];
	readonly description: string;
	readonly inputSchema?: Readonly<Record<string, unknown>>;
}

export interface ViewerMcpToolResult {
	readonly ok: boolean;
	readonly isError?: boolean;
	readonly errorCode?: string;
	readonly error?: string;
	readonly structuredContent?: unknown;
	readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
}

const CITATIONS_ALIAS_MAP: Readonly<Record<string, "load_audit" | "get_state">> = {
	load_audit: "load_audit",
	citations_load_audit: "load_audit",
	get_state: "get_state",
	citations_get_state: "get_state",
};

const DATASET_ALIAS_MAP: Readonly<
	Record<string, "open_run" | "update_run" | "set_view" | "get_progress" | "get_state" | "clear_run">
> = {
	open_run: "open_run",
	dataset_open_run: "open_run",
	update_run: "update_run",
	dataset_update_run: "update_run",
	set_view: "set_view",
	dataset_set_view: "set_view",
	get_progress: "get_progress",
	dataset_get_progress: "get_progress",
	get_state: "get_state",
	dataset_get_state: "get_state",
	clear_run: "clear_run",
	dataset_clear_run: "clear_run",
};

export function normalizeCitationsToolName(rawName: string): "load_audit" | "get_state" | null {
	return Object.hasOwn(CITATIONS_ALIAS_MAP, rawName) ? (CITATIONS_ALIAS_MAP[rawName] ?? null) : null;
}

export function normalizeDatasetToolName(
	rawName: string,
): "open_run" | "update_run" | "set_view" | "get_progress" | "get_state" | "clear_run" | null {
	return Object.hasOwn(DATASET_ALIAS_MAP, rawName) ? (DATASET_ALIAS_MAP[rawName] ?? null) : null;
}

export const CITATIONS_VIEWER_MCP_TOOLS: readonly ViewerMcpToolSpec[] = [
	{
		server: "citations_viewer",
		agServer: CITATIONS_MCP_SERVER_ID,
		name: "load_audit",
		aliases: ["citations_load_audit"],
		description:
			"Load a citation audit report into the Citations Viewer (supports Antigravity disk paths and legacy inline payloads).",
		inputSchema: {
			type: "object",
			properties: {
				extractionPath: { type: "string" },
				verificationPath: { type: "string" },
				factCheckPath: { type: "string" },
				manuscriptPath: { type: "string" },
				referencesPaths: { type: "object", additionalProperties: { type: "string" } },
				tab: { type: "string", enum: ["BIBLIOGRAPHY", "CLAIMS"] },
				title: { type: "string" },
				claims: { type: "array" },
				references: { type: "array" },
				pages: { type: "array" },
			},
		},
	},
	{
		server: "citations_viewer",
		agServer: CITATIONS_MCP_SERVER_ID,
		name: "get_state",
		aliases: ["citations_get_state"],
		description: "Read the current Citations Viewer state including activeTab, paths, and reviewed marks.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
];

export const DATASET_VIEWER_MCP_TOOLS: readonly ViewerMcpToolSpec[] = [
	{
		server: "curated_dataset_viewer",
		agServer: DATASET_MCP_SERVER_ID,
		name: "open_run",
		aliases: ["dataset_open_run"],
		description:
			"Open or replace a curated dataset run (supports Antigravity disk paths and legacy inline rows).",
		inputSchema: {
			type: "object",
			properties: {
				dataFile: { type: "string" },
				dataFiles: { type: "array", items: { type: "string" } },
				inputsFile: { type: "string" },
				schemaFile: { type: "string" },
				status: { type: "string", enum: ["idle", "running", "ready", "error", "completed", "failed"] },
				message: { type: "string" },
				runId: { type: "string" },
				title: { type: "string" },
				columns: { type: "array" },
				rows: { type: "array" },
			},
		},
	},
	{
		server: "curated_dataset_viewer",
		agServer: DATASET_MCP_SERVER_ID,
		name: "get_progress",
		aliases: ["dataset_get_progress"],
		description:
			"Read live 4-stage pipeline summary and legacy progress counters for the active curation run.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
	{
		server: "curated_dataset_viewer",
		agServer: DATASET_MCP_SERVER_ID,
		name: "get_state",
		aliases: ["dataset_get_state"],
		description: "Read the current filtered dataset table, run metadata, and view state.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
	{
		server: "curated_dataset_viewer",
		agServer: DATASET_MCP_SERVER_ID,
		name: "update_run",
		aliases: ["dataset_update_run"],
		description: "Patch run status, file paths, reload flag, or inline rows (expectedRevision optional).",
		inputSchema: {
			type: "object",
			properties: {
				expectedRevision: { type: "integer" },
				dataFile: { type: ["string", "null"] },
				dataFiles: { type: ["array", "null"], items: { type: "string" } },
				inputsFile: { type: ["string", "null"] },
				schemaFile: { type: ["string", "null"] },
				status: { type: "string", enum: ["idle", "running", "ready", "error", "completed", "failed"] },
				message: { type: ["string", "null"] },
				reload: { type: "boolean" },
				upsertRows: { type: "array" },
				removeRowIds: { type: "array", items: { type: "string" } },
			},
		},
	},
	{
		server: "curated_dataset_viewer",
		agServer: DATASET_MCP_SERVER_ID,
		name: "clear_run",
		aliases: ["dataset_clear_run"],
		description: "Clear the active dataset curation run.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
	{
		server: "curated_dataset_viewer",
		agServer: DATASET_MCP_SERVER_ID,
		name: "set_view",
		aliases: ["dataset_set_view"],
		description: "Update search, sorting, columnFilters, hiddenColumns, columnOrder, or pageSize.",
		inputSchema: {
			type: "object",
			properties: {
				search: { type: "string" },
				sorting: { type: "array" },
				columnFilters: { type: "array" },
				hiddenColumns: { type: "array", items: { type: "string" } },
				columnOrder: { type: "array", items: { type: "string" } },
				pageSize: { enum: [50, 100, 250, "all"] },
				sortBy: { type: "string" },
				sortDir: { type: "string", enum: ["asc", "desc"] },
				visibleColumns: { type: "array", items: { type: "string" } },
				filters: { type: "object" },
			},
		},
	},
];

function okResult(data: unknown): ViewerMcpToolResult {
	return { ok: true, structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] };
}

function errResult(errorCode: string, message: string, extra?: Record<string, unknown>): ViewerMcpToolResult {
	const body = { errorCode, error: message, ...extra };
	return {
		ok: false,
		isError: true,
		errorCode,
		error: message,
		structuredContent: body,
		content: [{ type: "text", text: JSON.stringify(body) }],
	};
}

export function dispatchCitationsMcpTool(
	engine: CitationsViewerEngine,
	toolName: string,
	args: Readonly<Record<string, unknown>> = {},
	callerScope?: { readonly projectCwd?: string; readonly sessionId?: string },
): ViewerMcpToolResult {
	const canonical = normalizeCitationsToolName(toolName);
	if (!canonical) return errResult("UNKNOWN_TOOL", `Unsupported citations_viewer tool: ${toolName}`);
	try {
		if (canonical === "load_audit")
			return okResult(engine.loadAudit(args as CitationsAuditPayload, callerScope));
		return okResult(engine.getState(callerScope));
	} catch (err) {
		return errResult("TOOL_ERROR", err instanceof Error ? err.message : String(err));
	}
}

export function dispatchDatasetMcpTool(
	engine: CuratedDatasetViewerEngine,
	toolName: string,
	args: Readonly<Record<string, unknown>> = {},
	callerScope?: { readonly projectCwd?: string; readonly sessionId?: string },
): ViewerMcpToolResult {
	const canonical = normalizeDatasetToolName(toolName);
	if (!canonical) return errResult("UNKNOWN_TOOL", `Unsupported curated_dataset_viewer tool: ${toolName}`);
	try {
		if (canonical === "open_run") return okResult(engine.openRun(args as OpenDatasetRunInput, callerScope));
		if (canonical === "get_progress") return okResult(engine.getProgress(callerScope));
		if (canonical === "get_state") return okResult(engine.getState(callerScope));
		if (canonical === "clear_run") return okResult(engine.clearRun(callerScope));
		if (canonical === "set_view") return okResult(engine.setView(args, callerScope));
		if (args.status === null) return errResult("INVALID_ARGS", "update_run status cannot be null");
		const hasRev = args.expectedRevision !== undefined || args.revision !== undefined;
		if (hasRev) {
			const rawRev = args.expectedRevision !== undefined ? args.expectedRevision : args.revision;
			if (typeof rawRev !== "number" || !Number.isInteger(rawRev)) {
				return errResult("INVALID_ARGS", "update_run expectedRevision or revision must be an integer");
			}
			return okResult(
				engine.updateRun({ ...(args as UpdateDatasetRunInput), expectedRevision: rawRev }, callerScope),
			);
		}
		return okResult(engine.updateRun(args as UpdateDatasetRunInput, callerScope));
	} catch (err) {
		if (err instanceof DatasetRevisionConflictError) {
			return errResult(err.code, err.message, {
				currentRevision: err.currentRevision,
				expectedRevision: err.expectedRevision,
			});
		}
		return errResult("TOOL_ERROR", err instanceof Error ? err.message : String(err));
	}
}
