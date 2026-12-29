import { statSync } from "node:fs";
import { join } from "node:path";
import { isPrototypeKey } from "../../nsh-host/handlers/settings-guards";
import * as fl from "./citations-file-loader";
import type { DatasetColumnInput, DatasetRowRecord, DatasetViewConfig } from "./dataset";
import { sanitizeText as s } from "./viewer-state";

export type DatasetSortSpec = { readonly id: string; readonly desc: boolean };
export type DatasetColumnFilterValue = string | readonly string[] | readonly [number | null, number | null];
export type DatasetColumnFilter = { readonly id: string; readonly value: DatasetColumnFilterValue };
export type DatasetPageSize = 50 | 100 | 250 | "all";
type Scope = { projectCwd?: string; artifactDir?: string };
type Rec = Record<string, unknown>;
const isObj = (v: unknown): v is Rec => Boolean(v && typeof v === "object" && !Array.isArray(v));

function rootsFor(raw: string, sc: Scope): string[] {
	const [art, cwd] = [sc.artifactDir?.trim(), sc.projectCwd?.trim()];
	const sub = art ? [join(art, "scratch"), join(art, ".user_uploaded"), art] : [];
	const list = !raw.replaceAll("\\", "/").includes("/") ? (sub.length ? sub : [cwd]) : [cwd, ...sub];
	return list.filter((v): v is string => Boolean(v));
}

export function parsePaperIdsText(text: string): string[] {
	const seen = new Set<string>();
	const ids: string[] = [];
	for (const raw of text.split(/\r?\n/u)) {
		const line = raw.trim();
		const key = line.toLowerCase().replaceAll(/[/.]/gu, "_");
		if (!line || line.startsWith("#") || seen.has(key)) continue;
		seen.add(key);
		ids.push(s(line, 256));
	}
	return ids;
}

function convertDiskRecord(raw: unknown, idx: number) {
	const rec = isObj(raw) ? raw : {};
	const values: Record<string, string | number | boolean | null> = {};
	let visible = 0;
	for (const [k, v] of Object.entries(rec)) {
		if (k === "provenance" || isPrototypeKey(k)) continue;
		const ck = s(k, 128);
		if (!ck) continue;
		const cell =
			v == null
				? null
				: typeof v === "number" || typeof v === "boolean"
					? v
					: s(typeof v === "string" ? v : JSON.stringify(v), 1_000);
		values[ck] = cell;
		if (cell !== null && cell !== "") visible += 1;
	}
	const provRaw = Array.isArray(rec.provenance) ? rec.provenance[0] : rec.provenance;
	const prov = isObj(provRaw) ? provRaw : null;
	const quote = s(prov ? prov.target_text : rec.verbatim_source_text, 1_500) || undefined;
	const tbl = prov && isObj(prov.table_locator) ? prov.table_locator : null;
	const fields = prov && isObj(prov.fields) ? prov.fields : null;
	const ver = fields
		? Object.values(fields).filter((v) => isObj(v) && Object.keys(v).length > 0).length
		: prov?.box || prov?.rects || tbl?.cell_coordinates || quote
			? 1
			: 0;
	const locator =
		prov && typeof prov.page_number === "number"
			? `p.${prov.page_number}`
			: tbl?.sheet_name
				? `${String(tbl.sheet_name)}:${String(tbl.row_index ?? "")}`
				: undefined;
	const sourceLink = s(prov ? prov.file_path : rec.local_file_path, 512) || undefined;
	return {
		row: { id: `row-${idx + 1}`, values, evidenceQuote: quote, sourceLink, locator } as DatasetRowRecord,
		verified: Math.min(visible, ver),
		visible,
	};
}

function readOpt(p: string | undefined, max: number, sc: Scope, warnings: string[]) {
	if (!p) return null;
	const r = fl.resolveSafeViewerFileSync(rootsFor(p, sc), p, { allowMissing: true });
	if (!r.exists || !r.canonicalPath) {
		warnings.push(`not found yet: ${r.normalizedPath}`);
		return null;
	}
	return {
		mtime: statSync(r.canonicalPath).mtimeMs,
		text: fl.readBoundedFileSync(r.canonicalPath, max).toString("utf8"),
	};
}

export function loadDatasetFilesFromDisk(
	input: {
		dataFile?: string;
		dataFiles?: readonly string[];
		inputsFile?: string;
		schemaFile?: string;
		activeDataFile?: string;
	},
	sc: Scope,
) {
	const warnings: string[] = [];
	const availableDataFiles: string[] = [];
	for (const p of [input.dataFile, ...(input.dataFiles ?? [])]) {
		const n = p?.trim()
			? fl.resolveSafeViewerFileSync(rootsFor(p, sc), p, { allowMissing: true }).normalizedPath
			: "";
		if (n && !availableDataFiles.includes(n)) availableDataFiles.push(n);
	}
	const activeDataFile =
		input.activeDataFile && availableDataFiles.includes(input.activeDataFile)
			? input.activeDataFile
			: availableDataFiles[0];
	let rows: DatasetRowRecord[] = [];
	let droppedRowCount = 0;
	let resultStatus: string | undefined;
	let dataMtime: number | null = null;
	let [verifiedCellCount, totalVisibleCellCount] = [0, 0];
	const loaded = readOpt(activeDataFile, fl.MAX_CITATION_JSON_BYTES, sc, warnings);
	if (loaded && activeDataFile) {
		dataMtime = loaded.mtime;
		const parsed = fl.parseSafeJson(loaded.text, activeDataFile);
		const obj = isObj(parsed) ? parsed : null;
		if (typeof obj?.status === "string") resultStatus = s(obj.status, 128);
		const rawArr = Array.isArray(parsed) ? parsed : Array.isArray(obj?.answer) ? obj.answer : [];
		droppedRowCount = Math.max(0, rawArr.length - 10_000);
		const conv = rawArr.slice(0, 10_000).map(convertDiskRecord);
		rows = conv.map((c) => c.row);
		for (const c of conv) {
			verifiedCellCount += c.verified;
			totalVisibleCellCount += c.visible;
		}
	}
	const inp = readOpt(input.inputsFile, fl.MAX_CITATION_TEXT_BYTES, sc, warnings);
	const paperIds = inp ? parsePaperIdsText(inp.text) : [];
	const schemaColumns: DatasetColumnInput[] = [];
	const sch = readOpt(input.schemaFile, fl.MAX_CITATION_JSON_BYTES, sc, warnings);
	if (sch) {
		const parsed = fl.parseSafeJson(sch.text, input.schemaFile ?? "schemaFile");
		const props = isObj(parsed) && isObj(parsed.properties) ? parsed.properties : null;
		const keys = props ? Object.keys(props).filter((k) => k !== "provenance" && !isPrototypeKey(k)) : [];
		if (props && (!rows.length || rows.some((r) => keys.some((k) => Object.hasOwn(r.values, k))))) {
			for (const k of keys)
				schemaColumns.push(
					isObj(props[k]) && typeof props[k].title === "string" ? { key: k, label: props[k].title } : k,
				);
		}
	}
	return {
		rows,
		droppedRowCount,
		schemaColumns,
		paperIds,
		warnings,
		resultStatus,
		availableDataFiles,
		activeDataFile,
		dataMtime,
		verifiedCellCount,
		totalVisibleCellCount,
	};
}

function matchesFilter(
	val: string | number | boolean | null | undefined,
	fv: DatasetColumnFilterValue,
): boolean {
	if (typeof fv === "string")
		return String(val ?? "")
			.toLowerCase()
			.includes(fv.toLowerCase());
	if (!Array.isArray(fv)) return true;
	if (fv.length === 2 && fv.every((x) => x === null || typeof x === "number")) {
		const n =
			typeof val === "number" ? val : typeof val === "string" && val.trim() ? Number(val) : Number.NaN;
		return (
			Number.isFinite(n) &&
			(fv[0] === null || n >= (fv[0] as number)) &&
			(fv[1] === null || n <= (fv[1] as number))
		);
	}
	return new Set(fv.map((x) => String(x).toLowerCase())).has(String(val ?? "").toLowerCase());
}

export function applyDatasetView(
	rows: readonly DatasetRowRecord[],
	view: DatasetViewConfig,
): DatasetRowRecord[] {
	const q = view.search.toLowerCase();
	const leg = Object.entries(view.filters);
	const cfs = view.columnFilters ?? [];
	const out = rows.filter((r) => {
		if (
			leg.some(
				([c, e]) =>
					!String(r.values[c] ?? "")
						.toLowerCase()
						.includes(e.toLowerCase()),
			)
		)
			return false;
		if (cfs.some((cf) => !matchesFilter(r.values[cf.id], cf.value))) return false;
		if (!q) return true;
		return (
			Object.values(r.values).some((v) =>
				String(v ?? "")
					.toLowerCase()
					.includes(q),
			) || Boolean(r.evidenceQuote?.toLowerCase().includes(q))
		);
	});
	const sorting = view.sorting?.length
		? view.sorting
		: view.sortBy
			? [{ id: view.sortBy, desc: view.sortDir === "desc" }]
			: [];
	if (sorting.length) {
		out.sort((a, b) => {
			for (const spec of sorting) {
				const [av, bv] = [a.values[spec.id], b.values[spec.id]];
				const cmp =
					typeof av === "number" && typeof bv === "number"
						? av - bv
						: String(av ?? "").localeCompare(String(bv ?? ""));
				if (cmp !== 0) return spec.desc ? -cmp : cmp;
			}
			return 0;
		});
	}
	return out;
}

export function resolveVisibleColumns(cols: readonly string[], view: DatasetViewConfig): readonly string[] {
	const ord = view.columnOrder?.length
		? [
				...view.columnOrder.filter((c) => cols.includes(c)),
				...cols.filter((c) => !view.columnOrder?.includes(c)),
			]
		: cols;
	const base = view.visibleColumns?.length ? ord.filter((c) => view.visibleColumns?.includes(c)) : ord;
	return base.filter((c) => !(view.hiddenColumns ?? []).includes(c));
}
