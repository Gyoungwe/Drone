import { isPrototypeKey } from "../../nsh-host/handlers/settings-guards";
import type { StructuredReviewPayload } from "../preload-bridge";
import {
	buildSafeCsv,
	EMPTY_DATASET_PROMPT_EN,
	EMPTY_DATASET_PROMPT_ZH,
	isSameViewerScope,
	sanitizeText,
	ViewerEventHub,
	type ViewerScope,
	type ViewerStateListener,
} from "./viewer-state";

export type DatasetRunStatus = "idle" | "running" | "completed" | "failed";

export interface DatasetRowRecord {
	readonly id: string;
	readonly values: Readonly<Record<string, string | number | boolean | null>>;
	readonly evidenceQuote?: string;
	readonly sourceLink?: string;
	readonly locator?: string;
	readonly flags?: readonly string[];
}

export interface DatasetProgressDto {
	readonly runId: string | null;
	readonly status: DatasetRunStatus;
	readonly completed: number;
	readonly total: number;
	readonly message?: string;
	readonly revision: number;
}

export interface DatasetViewConfig {
	readonly search: string;
	readonly sortBy?: string;
	readonly sortDir: "asc" | "desc";
	readonly visibleColumns?: readonly string[];
	readonly filters: Readonly<Record<string, string>>;
}

export type DatasetColumnInput = string | { readonly key: string; readonly label?: string };

export interface OpenDatasetRunInput {
	readonly runId?: string;
	readonly title?: string;
	readonly columns?: readonly DatasetColumnInput[];
	readonly columnLabels?: Readonly<Record<string, string>>;
	readonly rows?: readonly Partial<DatasetRowRecord>[];
	readonly total?: number;
	readonly completed?: number;
	readonly status?: DatasetRunStatus;
	readonly message?: string;
}

export interface UpdateDatasetRunInput {
	readonly expectedRevision: number;
	readonly status?: DatasetRunStatus;
	readonly completed?: number;
	readonly total?: number;
	readonly message?: string;
	readonly upsertRows?: readonly Partial<DatasetRowRecord>[];
	readonly removeRowIds?: readonly string[];
}

export interface DatasetViewerState {
	readonly viewId: "dataset";
	readonly empty: boolean;
	readonly emptyPrompt: string;
	readonly emptyPromptEn: string;
	readonly runId: string | null;
	readonly title: string;
	readonly revision: number;
	readonly updatedAt: string | null;
	readonly projectCwd?: string;
	readonly sessionId?: string;
	readonly progress: DatasetProgressDto;
	readonly columns: readonly string[];
	readonly columnLabels?: Readonly<Record<string, string>>;
	readonly view: DatasetViewConfig;
	readonly rows: readonly DatasetRowRecord[];
	readonly totalRowCount: number;
}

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

function normalizeRows(raw: readonly Partial<DatasetRowRecord>[] | undefined): DatasetRowRecord[] {
	if (!Array.isArray(raw)) return [];
	return raw.slice(0, 2_000).map((item, idx) => {
		const values: Record<string, string | number | boolean | null> = {};
		if (item.values && typeof item.values === "object") {
			for (const [k, v] of Object.entries(item.values)) {
				const ck = sanitizeText(k, 128);
				if (!ck || isPrototypeKey(ck)) continue;
				values[ck] =
					v == null
						? null
						: typeof v === "number" || typeof v === "boolean"
							? v
							: sanitizeText(String(v), 1_000);
			}
		}
		const flags = Array.isArray(item.flags)
			? item.flags
					.slice(0, 16)
					.map((f: unknown) => sanitizeText(f, 64))
					.filter(Boolean)
			: undefined;
		return {
			id: sanitizeText(item.id, 64) || `row-${idx + 1}`,
			values,
			...(item.evidenceQuote ? { evidenceQuote: sanitizeText(item.evidenceQuote, 1_500) } : {}),
			...(item.sourceLink ? { sourceLink: sanitizeText(item.sourceLink, 512) } : {}),
			...(item.locator ? { locator: sanitizeText(item.locator, 256) } : {}),
			...(flags?.length ? { flags } : {}),
		};
	});
}

function normalizeColumnsAndLabels(
	explicit: readonly DatasetColumnInput[] | undefined,
	explicitLabels: Readonly<Record<string, string>> | undefined,
	rows: readonly DatasetRowRecord[],
): { readonly columns: string[]; readonly columnLabels: Record<string, string> } {
	const columns: string[] = [];
	const columnLabels: Record<string, string> = {};
	for (const item of explicit ?? []) {
		const rawKey = typeof item === "string" ? item : item?.key;
		const clean = sanitizeText(rawKey, 128);
		if (!clean || isPrototypeKey(clean)) continue;
		if (!columns.includes(clean)) columns.push(clean);
		if (typeof item === "object" && item && typeof item.label === "string") {
			const lbl = sanitizeText(item.label, 128);
			if (lbl) columnLabels[clean] = lbl;
		}
	}
	if (explicitLabels && typeof explicitLabels === "object") {
		for (const [k, v] of Object.entries(explicitLabels)) {
			const ck = sanitizeText(k, 128);
			const cv = sanitizeText(v, 128);
			if (ck && cv && !isPrototypeKey(ck)) columnLabels[ck] = cv;
		}
	}
	for (const row of rows) {
		for (const key of Object.keys(row.values)) {
			if (!isPrototypeKey(key) && !columns.includes(key)) columns.push(key);
		}
	}
	return { columns, columnLabels };
}

export class CuratedDatasetViewerEngine {
	private readonly scope: ViewerScope;
	private readonly events = new ViewerEventHub();
	private runId: string | null = null;
	private title = "Curated Dataset";
	private revision = 0;
	private updatedAt: string | null = null;
	private status: DatasetRunStatus = "idle";
	private completed = 0;
	private total = 0;
	private message: string | undefined;
	private columns: string[] = [];
	private columnLabels: Record<string, string> = {};
	private rows: DatasetRowRecord[] = [];
	private view: DatasetViewConfig = { search: "", sortDir: "asc", filters: {} };

	constructor(scope: ViewerScope) {
		this.scope = scope;
	}

	subscribe(listener: ViewerStateListener): () => void {
		return this.events.subscribe(listener);
	}

	private bumpRevision(type: "state_updated" | "cleared"): void {
		this.revision += 1;
		this.updatedAt = new Date().toISOString();
		this.events.emit({ type, viewId: "dataset", revision: this.revision, updatedAt: this.updatedAt });
	}

	openRun(
		input: OpenDatasetRunInput,
		caller?: { projectCwd?: string; sessionId?: string },
	): DatasetViewerState {
		if (!isSameViewerScope(this.scope, caller))
			throw new Error("Cross-project dataset open_run is forbidden");
		this.runId = sanitizeText(input.runId, 64) || `run-${Date.now()}`;
		this.title = sanitizeText(input.title, 200) || "Curated Dataset";
		this.rows = normalizeRows(input.rows);
		const normalized = normalizeColumnsAndLabels(input.columns, input.columnLabels, this.rows);
		this.columns = normalized.columns;
		this.columnLabels = normalized.columnLabels;
		this.total = typeof input.total === "number" && input.total >= 0 ? input.total : this.rows.length;
		this.completed =
			typeof input.completed === "number" && input.completed >= 0 ? input.completed : this.rows.length;
		this.status = input.status ?? (this.completed >= this.total ? "completed" : "running");
		this.message = sanitizeText(input.message, 300) || undefined;
		this.view = { search: "", sortDir: "asc", filters: {} };
		this.bumpRevision("state_updated");
		return this.getState();
	}

	updateRun(
		input: UpdateDatasetRunInput,
		caller?: { projectCwd?: string; sessionId?: string },
	): DatasetViewerState {
		if (!isSameViewerScope(this.scope, caller))
			throw new Error("Cross-project dataset update_run is forbidden");
		if (!this.runId) throw new Error("No active dataset run to update");
		if (input.expectedRevision !== this.revision) {
			throw new DatasetRevisionConflictError(input.expectedRevision, this.revision);
		}
		if (input.upsertRows?.length) {
			const byId = new Map(this.rows.map((r) => [r.id, r]));
			for (const row of normalizeRows(input.upsertRows)) byId.set(row.id, row);
			if (byId.size > 2_000) {
				throw new Error("Dataset row count exceeds limit (2000)");
			}
			this.rows = [...byId.values()];
			this.columns = normalizeColumnsAndLabels(this.columns, this.columnLabels, this.rows).columns;
		}
		if (input.removeRowIds?.length) {
			const removeSet = new Set(input.removeRowIds);
			this.rows = this.rows.filter((r) => !removeSet.has(r.id));
		}
		if (input.status) this.status = input.status;
		if (typeof input.completed === "number" && input.completed >= 0) this.completed = input.completed;
		if (typeof input.total === "number" && input.total >= 0) this.total = input.total;
		if (input.message !== undefined) this.message = sanitizeText(input.message, 300) || undefined;
		this.bumpRevision("state_updated");
		return this.getState();
	}

	setView(
		patch: Partial<DatasetViewConfig>,
		caller?: { projectCwd?: string; sessionId?: string },
	): DatasetViewerState {
		if (!isSameViewerScope(this.scope, caller))
			throw new Error("Cross-project dataset set_view is forbidden");
		const filters: Record<string, string> = {};
		for (const [k, v] of Object.entries(patch.filters ?? {})) {
			const ck = sanitizeText(k, 128);
			const cv = sanitizeText(v, 200);
			if (ck && cv && !isPrototypeKey(ck)) filters[ck] = cv;
		}
		const sortBy =
			patch.sortBy !== undefined ? sanitizeText(patch.sortBy, 128) || undefined : this.view.sortBy;
		const visible = patch.visibleColumns
			? patch.visibleColumns.filter((c) => this.columns.includes(c))
			: this.view.visibleColumns;
		this.view = {
			search: patch.search !== undefined ? sanitizeText(patch.search, 200) : this.view.search,
			...(sortBy ? { sortBy } : {}),
			sortDir: patch.sortDir === "desc" ? "desc" : patch.sortDir === "asc" ? "asc" : this.view.sortDir,
			...(visible ? { visibleColumns: visible } : {}),
			filters: patch.filters ? filters : this.view.filters,
		};
		return this.getState();
	}

	getProgress(caller?: { projectCwd?: string; sessionId?: string }): DatasetProgressDto {
		if (!isSameViewerScope(this.scope, caller)) {
			throw new Error("Cross-project dataset progress read is forbidden");
		}
		return {
			runId: this.runId,
			status: this.status,
			completed: this.completed,
			total: this.total,
			...(this.message ? { message: this.message } : {}),
			revision: this.revision,
		};
	}

	private filteredRows(): DatasetRowRecord[] {
		const q = this.view.search.toLowerCase();
		const entries = Object.entries(this.view.filters);
		const filtered = this.rows.filter((row) => {
			if (
				entries.some(
					([col, exp]) =>
						!String(row.values[col] ?? "")
							.toLowerCase()
							.includes(exp.toLowerCase()),
				)
			) {
				return false;
			}
			return (
				!q ||
				Object.values(row.values).some((v) =>
					String(v ?? "")
						.toLowerCase()
						.includes(q),
				) ||
				Boolean(row.evidenceQuote?.toLowerCase().includes(q))
			);
		});
		if (this.view.sortBy) {
			const col = this.view.sortBy;
			const dir = this.view.sortDir === "desc" ? -1 : 1;
			filtered.sort((a, b) => String(a.values[col] ?? "").localeCompare(String(b.values[col] ?? "")) * dir);
		}
		return filtered;
	}

	exportCsv(): string {
		const cols = this.view.visibleColumns?.length ? this.view.visibleColumns : this.columns;
		return buildSafeCsv(
			cols,
			this.filteredRows().map((r) => r.values),
		);
	}

	buildReviewPayload(rowId: string): StructuredReviewPayload | null {
		const row = this.rows.find((r) => r.id === rowId);
		if (!row) return null;
		const preview = Object.entries(row.values)
			.slice(0, 6)
			.map(([k, v]) => `${k}=${String(v ?? "")}`)
			.join(", ");
		return {
			reviewSnippet: `${preview}${row.evidenceQuote ? ` | "${row.evidenceQuote}"` : ""}`.slice(0, 4_000),
			locator: row.locator ?? `row:${row.id}`,
			viewId: "dataset",
			recordId: row.id,
			...(row.sourceLink ? { sourceId: row.sourceLink } : {}),
			requiresUserReview: true,
		};
	}

	getState(caller?: { projectCwd?: string; sessionId?: string }): DatasetViewerState {
		if (!isSameViewerScope(this.scope, caller)) throw new Error("Cross-project dataset read is forbidden");
		return {
			viewId: "dataset",
			empty: this.runId === null,
			emptyPrompt: EMPTY_DATASET_PROMPT_ZH,
			emptyPromptEn: EMPTY_DATASET_PROMPT_EN,
			runId: this.runId,
			title: this.title,
			revision: this.revision,
			updatedAt: this.updatedAt,
			...(this.scope.projectCwd ? { projectCwd: this.scope.projectCwd } : {}),
			...(this.scope.sessionId ? { sessionId: this.scope.sessionId } : {}),
			progress: this.getProgress(),
			columns: this.columns,
			...(Object.keys(this.columnLabels).length > 0 ? { columnLabels: this.columnLabels } : {}),
			view: this.view,
			rows: this.filteredRows(),
			totalRowCount: this.rows.length,
		};
	}

	clearRun(caller?: { projectCwd?: string; sessionId?: string }): DatasetViewerState {
		if (!isSameViewerScope(this.scope, caller)) {
			throw new Error("Cross-project dataset clear_run is forbidden");
		}
		this.runId = null;
		this.rows = [];
		this.columns = [];
		this.columnLabels = {};
		this.completed = 0;
		this.total = 0;
		this.status = "idle";
		this.message = undefined;
		this.view = { search: "", sortDir: "asc", filters: {} };
		this.bumpRevision("cleared");
		return this.getState();
	}
}
