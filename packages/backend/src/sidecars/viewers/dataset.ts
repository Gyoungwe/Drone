import { isPrototypeKey } from "../../nsh-host/handlers/settings-guards";
import type { StructuredReviewPayload } from "../preload-bridge";
import { resolveSafeArtifactDirSync } from "./citations-file-loader";
import * as dl from "./dataset-file-loader";
import { buildDatasetLivePipeline, type DatasetLiveSummary } from "./dataset-live-pipeline";
import {
	type BuildSafeCsvResult,
	type BuildSafeXlsxResult,
	buildSafeCsvWithMeta,
	buildSafeXlsx,
	buildSafeXlsxWithMeta,
	type DatasetExportLimits,
	MAX_DATASET_EXPORT_COLUMNS,
} from "./dataset-xlsx-export";
import * as vs from "./viewer-state";

type OptStr<K extends string> = Readonly<Partial<Record<K, string>>>;
type ReqStr<K extends string> = Readonly<Record<K, string>>;
type Caller = { readonly projectCwd?: string; readonly sessionId?: string };

export type DatasetAgStatus = "idle" | "running" | "ready" | "error";
export type DatasetRunStatus = DatasetAgStatus | "completed" | "failed";
export type DatasetColumnInput = string | { readonly key: string; readonly label?: string };
export type DatasetDiskPaths = OptStr<"dataFile" | "inputsFile" | "schemaFile"> & {
	readonly dataFiles?: readonly string[];
};
export type DatasetRowRecord = OptStr<"evidenceQuote" | "sourceLink" | "locator"> & {
	readonly id: string;
	readonly values: Readonly<Record<string, string | number | boolean | null>>;
	readonly flags?: readonly string[];
};
export type DatasetProgressDto = Readonly<Record<"completed" | "total" | "revision", number>> & {
	readonly runId: string | null;
	readonly status: DatasetRunStatus;
	readonly message?: string;
	readonly live: DatasetLiveSummary | null;
};
export type DatasetViewConfig = {
	readonly search: string;
	readonly sortBy?: string;
	readonly sortDir: "asc" | "desc";
	readonly visibleColumns?: readonly string[];
	readonly filters: Readonly<Record<string, string>>;
	readonly sorting?: readonly dl.DatasetSortSpec[];
	readonly columnFilters?: readonly dl.DatasetColumnFilter[];
	readonly hiddenColumns?: readonly string[];
	readonly columnOrder?: readonly string[];
	readonly pageSize?: dl.DatasetPageSize;
};
export type OpenDatasetRunInput = DatasetDiskPaths &
	OptStr<"runId" | "title" | "message" | "artifactDir"> &
	Readonly<Partial<Record<"total" | "completed", number>>> & {
		readonly columns?: readonly DatasetColumnInput[];
		readonly columnLabels?: Readonly<Record<string, string>>;
		readonly rows?: readonly Partial<DatasetRowRecord>[];
		readonly status?: DatasetRunStatus;
	};
type UpdNums = "expectedRevision" | "completed" | "total";
type UpdNullStrs = "message" | "dataFile" | "inputsFile" | "schemaFile";
export type UpdateDatasetRunInput = Readonly<Partial<Record<UpdNums, number>>> &
	Readonly<Partial<Record<UpdNullStrs, string | null>>> & {
		readonly status?: DatasetRunStatus;
		readonly upsertRows?: readonly Partial<DatasetRowRecord>[];
		readonly removeRowIds?: readonly string[];
		readonly dataFiles?: readonly string[] | null;
		readonly activeDataFile?: string;
		readonly reload?: boolean;
	};
export type DatasetRunSnapshot = DatasetDiskPaths &
	OptStr<"activeDataFile" | "message" | "resultStatus"> & {
		readonly status: DatasetAgStatus;
		readonly revision: number;
		readonly warnings?: readonly string[];
	};
export type DatasetViewerState = ReqStr<"emptyPrompt" | "emptyPromptEn" | "title"> &
	Readonly<Record<"revision" | "totalRowCount", number>> &
	OptStr<"projectCwd" | "sessionId"> & {
		readonly viewId: "dataset";
		readonly empty: boolean;
		readonly runId: string | null;
		readonly updatedAt: string | null;
		readonly run: DatasetRunSnapshot | null;
		readonly progress: DatasetProgressDto;
		readonly columns: readonly string[];
		readonly columnLabels?: Readonly<Record<string, string>>;
		readonly view: DatasetViewConfig;
		readonly rows: readonly DatasetRowRecord[];
	};

const s = vs.sanitizeText;
export class DatasetRevisionConflictError extends Error {
	readonly code = "REVISION_CONFLICT";
	readonly currentRevision: number;
	readonly expectedRevision: number;
	constructor(expectedRevision: number, currentRevision: number) {
		super(`Dataset revision conflict: expected ${expectedRevision}, current ${currentRevision}`);
		this.name = "DatasetRevisionConflictError";
		this.expectedRevision = expectedRevision;
		this.currentRevision = currentRevision;
	}
}
const toAg = (st: DatasetRunStatus): DatasetAgStatus =>
	st === "completed" ? "ready" : st === "failed" ? "error" : st;
const emptyRun = (artifactDir?: string) => {
	const [opt, nStr, nNum] = [undefined as string | undefined, null as string | null, null as number | null];
	const a = { runId: nStr, title: "Curated Dataset", startedAt: nStr, lastAgentUpdateAt: nStr };
	const b = { status: "idle" as DatasetRunStatus, completed: 0, total: 0, message: opt, dataFile: opt };
	const c = { dataFiles: [] as string[], inputsFile: opt, schemaFile: opt, activeDataFile: opt, artifactDir };
	const d = { paperIds: [] as string[], warnings: [] as string[], resultStatus: opt, dataMtime: nNum };
	const e = {
		verifiedCells: 0,
		totalCells: 0,
		columns: [] as string[],
		columnLabels: {} as Record<string, string>,
	};
	const view: DatasetViewConfig = { search: "", sortDir: "asc", filters: {} };
	return { ...a, ...b, ...c, ...d, ...e, rows: [] as DatasetRowRecord[], view };
};
function normRows(raw: readonly Partial<DatasetRowRecord>[] | undefined): DatasetRowRecord[] {
	return (Array.isArray(raw) ? raw : []).slice(0, 2_000).map((it, i) => {
		const values: Record<string, string | number | boolean | null> = {};
		for (const [k, v] of Object.entries(it.values ?? {})) {
			const ck = s(k, 128);
			if (ck && !isPrototypeKey(ck))
				values[ck] =
					v == null ? null : typeof v === "number" || typeof v === "boolean" ? v : s(String(v), 1_000);
		}
		const rawFlags = Array.isArray(it.flags) ? it.flags.slice(0, 16) : undefined;
		const flags = rawFlags?.map((f: unknown) => s(f, 64)).filter(Boolean);
		const [id, evidenceQuote] = [s(it.id, 64) || `row-${i + 1}`, s(it.evidenceQuote, 1_500) || undefined];
		const [sourceLink, locator] = [s(it.sourceLink, 512) || undefined, s(it.locator, 256) || undefined];
		return Object.assign({ id, values, evidenceQuote, sourceLink, locator }, flags?.length ? { flags } : {});
	});
}
function normCols(
	explicit: readonly DatasetColumnInput[] | undefined,
	labels: Readonly<Record<string, string>> | undefined,
	rows: readonly DatasetRowRecord[],
) {
	const columns: string[] = [];
	const columnLabels: Record<string, string> = {};
	for (const item of explicit ?? []) {
		const clean = s(typeof item === "string" ? item : item?.key, 128);
		if (!clean || isPrototypeKey(clean)) continue;
		if (!columns.includes(clean)) columns.push(clean);
		const lbl = typeof item === "object" && item && typeof item.label === "string" ? s(item.label, 128) : "";
		if (lbl) columnLabels[clean] = lbl;
	}
	for (const [k, v] of Object.entries(labels ?? {})) {
		const [ck, cv] = [s(k, 128), s(v, 128)];
		if (ck && cv && !isPrototypeKey(ck)) columnLabels[ck] = cv;
	}
	for (const r of rows) {
		for (const k of Object.keys(r.values)) {
			if (columns.length >= MAX_DATASET_EXPORT_COLUMNS) break;
			if (!isPrototypeKey(k) && !columns.includes(k)) columns.push(k);
		}
		if (columns.length >= MAX_DATASET_EXPORT_COLUMNS) break;
	}
	return { columns: columns.slice(0, MAX_DATASET_EXPORT_COLUMNS), columnLabels };
}
function mergeView(
	cur: DatasetViewConfig,
	p: Partial<DatasetViewConfig>,
	cols: readonly string[],
): DatasetViewConfig {
	const filters: Record<string, string> = {};
	for (const [k, v] of Object.entries(p.filters ?? {})) {
		const [ck, cv] = [s(k, 128), s(v, 200)];
		if (ck && cv && !isPrototypeKey(ck)) filters[ck] = cv;
	}
	const okId = (x: { id?: unknown } | null | undefined) =>
		Boolean(x && typeof x.id === "string" && !isPrototypeKey(x.id));
	const sorting = Array.isArray(p.sorting)
		? p.sorting.filter(okId).map((x) => ({ id: s(x.id, 128), desc: Boolean(x.desc) }))
		: cur.sorting;
	let sortBy = p.sortBy !== undefined ? s(p.sortBy, 128) || undefined : cur.sortBy;
	let sortDir: "asc" | "desc" = p.sortDir === "desc" || p.sortDir === "asc" ? p.sortDir : cur.sortDir;
	if (p.sorting) [sortBy, sortDir] = [sorting?.[0]?.id, sorting?.[0]?.desc ? "desc" : "asc"];
	const ps = p.pageSize;
	const pageSize = ps === 50 || ps === 100 || ps === 250 || ps === "all" ? ps : cur.pageSize;
	const columnFilters = Array.isArray(p.columnFilters) ? p.columnFilters.filter(okId) : cur.columnFilters;
	const visibleColumns = p.visibleColumns
		? p.visibleColumns.filter((c) => cols.includes(c))
		: cur.visibleColumns;
	const hiddenColumns = p.hiddenColumns
		? p.hiddenColumns.filter((c) => !isPrototypeKey(c))
		: cur.hiddenColumns;
	const columnOrder = p.columnOrder ? p.columnOrder.filter((c) => !isPrototypeKey(c)) : cur.columnOrder;
	const search = p.search !== undefined ? s(p.search, 200) : cur.search;
	const v1 = { search, sortBy, sortDir, pageSize, sorting, columnFilters };
	const v2 = { visibleColumns, filters: p.filters ? filters : cur.filters, hiddenColumns, columnOrder };
	return Object.assign(v1, v2);
}

export class CuratedDatasetViewerEngine {
	private readonly scope: vs.ViewerScope;
	private readonly events = new vs.ViewerEventHub();
	private revision = 0;
	private updatedAt: string | null = null;
	private st = emptyRun();
	constructor(scope: vs.ViewerScope) {
		this.scope = scope;
	}
	subscribe(listener: vs.ViewerStateListener): () => void {
		return this.events.subscribe(listener);
	}
	private check(c: Caller | undefined, op: string): void {
		if (!vs.isSameViewerScope(this.scope, c)) throw new Error(`Cross-project dataset ${op} is forbidden`);
	}
	private bump(type: "state_updated" | "cleared"): void {
		this.revision += 1;
		this.updatedAt = new Date().toISOString();
		this.events.emit({ type, viewId: "dataset", revision: this.revision, updatedAt: this.updatedAt });
	}
	private reloadDisk(): void {
		const { st } = this;
		if (!st.dataFile && !st.dataFiles.length && !st.inputsFile && !st.schemaFile) return;
		const sc = { projectCwd: this.scope.projectCwd, artifactDir: st.artifactDir };
		const d = dl.loadDatasetFilesFromDisk(st, sc);
		st.rows = [...d.rows];
		const cols = normCols(d.schemaColumns.length ? d.schemaColumns : undefined, undefined, st.rows);
		const m1 = { paperIds: [...d.paperIds], warnings: [...d.warnings], resultStatus: d.resultStatus };
		const m2 = {
			activeDataFile: d.activeDataFile,
			dataMtime: d.dataMtime,
			verifiedCells: d.verifiedCellCount,
		};
		const [totalCells, total, completed] = [
			d.totalVisibleCellCount,
			d.paperIds.length || st.rows.length,
			st.rows.length,
		];
		Object.assign(st, cols, m1, m2);
		Object.assign(st, { totalCells, total, completed });
	}
	openRun(input: OpenDatasetRunInput, caller?: Caller): DatasetViewerState {
		this.check(caller, "open_run");
		const hasDisk = Boolean(input.dataFile?.trim() || input.dataFiles?.length || input.inputsFile?.trim());
		if (!hasDisk && !input.rows && !input.columns && !input.runId && !input.title)
			throw new Error("open_run requires dataFile, dataFiles, or inputsFile");
		const now = new Date().toISOString();
		const safeArtDir =
			input.artifactDir !== undefined
				? resolveSafeArtifactDirSync(this.scope.projectCwd, input.artifactDir)
				: this.st.artifactDir;
		const next = emptyRun(safeArtDir);
		const dataFile = input.dataFile?.trim() || undefined;
		const dataFiles = (input.dataFiles ?? []).map((x) => x.trim()).filter(Boolean);
		const runId = s(input.runId, 64) || `run-${Date.now()}`;
		const title = s(input.title, 200) || (dataFile ? `Curated Dataset · ${dataFile}` : "Curated Dataset");
		const inputsFile = input.inputsFile?.trim() || undefined;
		const schemaFile = input.schemaFile?.trim() || undefined;
		const [activeDataFile, message] = [dataFile ?? dataFiles[0], s(input.message, 500) || undefined];
		const m1 = { startedAt: now, lastAgentUpdateAt: now, runId, title, dataFile, dataFiles };
		Object.assign(next, m1, { inputsFile, schemaFile, activeDataFile, message });
		this.st = next;
		if (hasDisk) {
			this.reloadDisk();
			next.status = input.status ?? "ready";
		} else {
			next.rows = normRows(input.rows);
			Object.assign(next, normCols(input.columns, input.columnLabels, next.rows));
			next.total = typeof input.total === "number" && input.total >= 0 ? input.total : next.rows.length;
			next.completed =
				typeof input.completed === "number" && input.completed >= 0 ? input.completed : next.rows.length;
			next.status = input.status ?? (next.completed >= next.total ? "completed" : "running");
		}
		this.bump("state_updated");
		return this.getState();
	}
	updateRun(input: UpdateDatasetRunInput, caller?: Caller): DatasetViewerState {
		this.check(caller, "update_run");
		const { st } = this;
		if (!st.runId) throw new Error("No active dataset run to update");
		if (input.expectedRevision !== undefined && input.expectedRevision !== this.revision)
			throw new DatasetRevisionConflictError(input.expectedRevision, this.revision);
		let dirty = false;
		for (const k of ["dataFile", "inputsFile", "schemaFile"] as const) {
			if (input[k] === undefined) continue;
			st[k] = input[k] === null ? undefined : input[k].trim() || undefined;
			dirty = true;
		}
		if (input.dataFiles !== undefined) {
			st.dataFiles = input.dataFiles === null ? [] : input.dataFiles.map((x) => x.trim()).filter(Boolean);
			dirty = true;
		}
		if (input.activeDataFile !== undefined) {
			st.activeDataFile = input.activeDataFile.trim() || undefined;
			dirty = true;
		}
		if (dirty || input.reload) this.reloadDisk();
		if (input.upsertRows?.length) {
			const byId = new Map(st.rows.map((r) => [r.id, r]));
			for (const row of normRows(input.upsertRows)) byId.set(row.id, row);
			if (byId.size > 2_000) throw new Error("Dataset row count exceeds limit (2000)");
			st.rows = [...byId.values()];
			st.columns = normCols(st.columns, st.columnLabels, st.rows).columns;
		}
		if (input.removeRowIds?.length) st.rows = st.rows.filter((r) => !input.removeRowIds?.includes(r.id));
		if (input.status) {
			st.status = input.status;
			if (input.message === undefined) st.message = undefined;
		}
		if (typeof input.completed === "number" && input.completed >= 0) st.completed = input.completed;
		if (typeof input.total === "number" && input.total >= 0) st.total = input.total;
		if (input.message !== undefined)
			st.message = input.message === null ? undefined : s(input.message, 500) || undefined;
		st.lastAgentUpdateAt = new Date().toISOString();
		this.bump("state_updated");
		return this.getState();
	}
	setView(p: Partial<DatasetViewConfig>, caller?: Caller): DatasetViewerState {
		this.check(caller, "set_view");
		this.st.view = mergeView(this.st.view, p, this.st.columns);
		return this.getState();
	}
	getProgress(caller?: Caller): DatasetProgressDto {
		this.check(caller, "progress read");
		const { st } = this;
		const now = this.updatedAt ?? new Date().toISOString();
		const sc = { projectCwd: this.scope.projectCwd, artifactDir: st.artifactDir };
		const p1 = { scope: sc, revision: this.revision, agStatus: toAg(st.status) };
		const p2 = { startedAt: st.startedAt ?? now, lastAgentUpdateAt: st.lastAgentUpdateAt ?? now };
		const p3 = { inputsFile: st.inputsFile, paperIds: st.paperIds, rowCount: st.rows.length };
		const p4 = { cells: [st.verifiedCells, st.totalCells] as const, dataMtime: st.dataMtime };
		const live = st.runId ? buildDatasetLivePipeline(Object.assign(p1, p2, p3, p4)) : null;
		const base = { runId: st.runId, status: st.status, completed: st.completed, total: st.total };
		return { ...base, message: st.message, revision: this.revision, live };
	}
	exportCsvWithMeta(limits?: DatasetExportLimits): BuildSafeCsvResult {
		const columns = dl.resolveVisibleColumns(this.st.columns, this.st.view);
		const rows = dl.applyDatasetView(this.st.rows, this.st.view).map((r) => r.values);
		return buildSafeCsvWithMeta({ columns, rows, ...limits });
	}
	exportCsv(): string {
		return this.exportCsvWithMeta().csv;
	}
	exportXlsxWithMeta(limits?: DatasetExportLimits): BuildSafeXlsxResult {
		const columns = dl.resolveVisibleColumns(this.st.columns, this.st.view);
		const rows = dl.applyDatasetView(this.st.rows, this.st.view).map((r) => r.values);
		return buildSafeXlsxWithMeta({
			columns,
			columnLabels: this.st.columnLabels,
			rows,
			sheetName: this.st.title,
			...limits,
		});
	}
	exportXlsx(): Buffer {
		const columns = dl.resolveVisibleColumns(this.st.columns, this.st.view);
		const rows = dl.applyDatasetView(this.st.rows, this.st.view).map((r) => r.values);
		return buildSafeXlsx({ columns, columnLabels: this.st.columnLabels, rows, sheetName: this.st.title });
	}
	buildReviewPayload(rowId: string): StructuredReviewPayload | null {
		const r = this.st.rows.find((x) => x.id === rowId);
		if (!r) return null;
		const pairs = Object.entries(r.values).slice(0, 6);
		const pv = pairs.map(([k, v]) => `${k}=${String(v ?? "")}`).join(", ");
		const reviewSnippet = `${pv}${r.evidenceQuote ? ` | "${r.evidenceQuote}"` : ""}`.slice(0, 4_000);
		const src = r.sourceLink ? { sourceId: r.sourceLink } : {};
		const base = { reviewSnippet, locator: r.locator ?? `row:${r.id}`, viewId: "dataset" as const };
		return { ...base, recordId: r.id, ...src, requiresUserReview: true };
	}
	getState(caller?: Caller): DatasetViewerState {
		this.check(caller, "read");
		const { st } = this;
		const r1 = {
			status: toAg(st.status),
			revision: this.revision,
			dataFile: st.dataFile,
			inputsFile: st.inputsFile,
		};
		const r2 = {
			schemaFile: st.schemaFile,
			activeDataFile: st.activeDataFile,
			message: st.message,
			resultStatus: st.resultStatus,
		};
		const optFiles = st.dataFiles.length ? { dataFiles: [...st.dataFiles] } : {};
		const optWarn = st.warnings.length ? { warnings: [...st.warnings] } : {};
		const run: DatasetRunSnapshot | null = st.runId ? Object.assign(r1, r2, optFiles, optWarn) : null;
		const [projectCwd, sessionId] = [this.scope.projectCwd, this.scope.sessionId];
		const optLbl = Object.keys(st.columnLabels).length ? { columnLabels: st.columnLabels } : {};
		const s1 = { viewId: "dataset" as const, empty: st.runId === null, runId: st.runId, title: st.title };
		const s2 = { emptyPrompt: vs.EMPTY_DATASET_PROMPT_ZH, emptyPromptEn: vs.EMPTY_DATASET_PROMPT_EN };
		const s3 = { revision: this.revision, updatedAt: this.updatedAt, projectCwd, sessionId };
		const s4 = { run, progress: this.getProgress(), columns: st.columns, ...optLbl };
		const s5 = { view: st.view, rows: dl.applyDatasetView(st.rows, st.view), totalRowCount: st.rows.length };
		return { ...s1, ...s2, ...s3, ...s4, ...s5 };
	}
	clearRun(caller?: Caller): DatasetViewerState {
		this.check(caller, "clear_run");
		this.st = emptyRun(this.st.artifactDir);
		this.bump("cleared");
		return this.getState();
	}
}
