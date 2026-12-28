import type { CitationsAuditPayload, CitationsViewerEngine } from "./citations";
import {
	type CuratedDatasetViewerEngine,
	DatasetRevisionConflictError,
	type OpenDatasetRunInput,
	type UpdateDatasetRunInput,
} from "./dataset";

export interface ViewerMcpToolSpec {
	readonly server: "citations_viewer" | "curated_dataset_viewer";
	readonly name: string;
	readonly description: string;
}

export interface ViewerMcpToolResult {
	readonly ok: boolean;
	readonly isError?: boolean;
	readonly errorCode?: string;
	readonly error?: string;
	readonly structuredContent?: unknown;
	readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
}

export const CITATIONS_VIEWER_MCP_TOOLS: readonly ViewerMcpToolSpec[] = [
	{
		server: "citations_viewer",
		name: "load_audit",
		description: "Load a citation audit report into the current project/session Citations Viewer.",
	},
	{
		server: "citations_viewer",
		name: "get_state",
		description: "Read the current Citations Viewer state for this project/session.",
	},
];

export const DATASET_VIEWER_MCP_TOOLS: readonly ViewerMcpToolSpec[] = [
	{
		server: "curated_dataset_viewer",
		name: "open_run",
		description: "Open a new curated dataset run in the Curated Dataset Viewer.",
	},
	{
		server: "curated_dataset_viewer",
		name: "get_progress",
		description: "Read progress counters and revision of the active dataset curation run.",
	},
	{
		server: "curated_dataset_viewer",
		name: "get_state",
		description: "Read the current filtered dataset table and metadata.",
	},
	{
		server: "curated_dataset_viewer",
		name: "update_run",
		description: "Update rows or progress with optimistic expectedRevision concurrency check.",
	},
	{
		server: "curated_dataset_viewer",
		name: "clear_run",
		description: "Clear the active dataset curation run.",
	},
	{
		server: "curated_dataset_viewer",
		name: "set_view",
		description: "Update search, sort, column visibility, or column filters without mutating data.",
	},
];

function okResult(data: unknown): ViewerMcpToolResult {
	return {
		ok: true,
		structuredContent: data,
		content: [{ type: "text", text: JSON.stringify(data) }],
	};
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
	try {
		if (toolName === "load_audit") {
			const state = engine.loadAudit(args as unknown as CitationsAuditPayload, callerScope);
			return okResult(state);
		}
		if (toolName === "get_state") {
			return okResult(engine.getState(callerScope));
		}
		return errResult("UNKNOWN_TOOL", `Unsupported citations_viewer tool: ${toolName}`);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return errResult("TOOL_ERROR", message);
	}
}

export function dispatchDatasetMcpTool(
	engine: CuratedDatasetViewerEngine,
	toolName: string,
	args: Readonly<Record<string, unknown>> = {},
	callerScope?: { readonly projectCwd?: string; readonly sessionId?: string },
): ViewerMcpToolResult {
	try {
		if (toolName === "open_run") {
			return okResult(engine.openRun(args as unknown as OpenDatasetRunInput, callerScope));
		}
		if (toolName === "get_progress") {
			return okResult(engine.getProgress(callerScope));
		}
		if (toolName === "get_state") {
			return okResult(engine.getState(callerScope));
		}
		if (toolName === "update_run") {
			const rawRev =
				typeof args.expectedRevision === "number"
					? args.expectedRevision
					: typeof args.revision === "number"
						? args.revision
						: Number.NaN;
			if (!Number.isInteger(rawRev)) {
				return errResult("INVALID_ARGS", "update_run requires integer expectedRevision or revision");
			}
			const state = engine.updateRun(
				{ ...(args as unknown as Omit<UpdateDatasetRunInput, "expectedRevision">), expectedRevision: rawRev },
				callerScope,
			);
			return okResult(state);
		}
		if (toolName === "clear_run") {
			return okResult(engine.clearRun(callerScope));
		}
		if (toolName === "set_view") {
			return okResult(engine.setView(args, callerScope));
		}
		return errResult("UNKNOWN_TOOL", `Unsupported curated_dataset_viewer tool: ${toolName}`);
	} catch (err) {
		if (err instanceof DatasetRevisionConflictError) {
			return errResult(err.code, err.message, {
				currentRevision: err.currentRevision,
				expectedRevision: err.expectedRevision,
			});
		}
		const message = err instanceof Error ? err.message : String(err);
		return errResult("TOOL_ERROR", message);
	}
}
