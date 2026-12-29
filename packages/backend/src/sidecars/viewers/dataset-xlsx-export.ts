import { crc32, deflateRawSync } from "node:zlib";
import { sanitizeCsvCell } from "./viewer-state";

const FORMULA_PREFIX_RE = /^[\s\u200B-\u200D\uFEFF]*(?:"[\s\u200B-\u200D\uFEFF]*)*[=+\-@\t\r]/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip illegal XML 1.0 control characters
const INVALID_XML_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/gu;
const LONE_SURROGATE_RE = /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uD800-\uDFFF])/gu;

export const MAX_DATASET_EXPORT_COLUMNS = 128;
export const MAX_DATASET_EXPORT_CELLS = 100_000;
export const MAX_DATASET_EXPORT_BYTES = 10 * 1024 * 1024;

export interface DatasetExportLimits {
	readonly maxColumns?: number;
	readonly maxCells?: number;
	readonly maxBytes?: number;
}

export interface BuildSafeXlsxInput extends DatasetExportLimits {
	readonly columns: readonly string[];
	readonly columnLabels?: Readonly<Record<string, string>>;
	readonly rows: readonly Readonly<Record<string, unknown>>[];
	readonly sheetName?: string;
	readonly droppedColumns?: number;
	readonly droppedRows?: number;
}

export interface BuildSafeXlsxResult {
	readonly buffer: Buffer;
	readonly bytes: number;
	readonly truncated: boolean;
	readonly truncationNote?: string;
	readonly exportedRows: number;
	readonly exportedColumns: number;
	readonly totalRows: number;
	readonly totalColumns: number;
}

const stripInvalidXmlChars = (text: string): string =>
	text.replaceAll(INVALID_XML_CTRL_RE, "").replaceAll(LONE_SURROGATE_RE, "");

export function sanitizeExcelString(value: string): string {
	const cleaned = stripInvalidXmlChars(value.replaceAll("\r\n", "\n"));
	return FORMULA_PREFIX_RE.test(value) || FORMULA_PREFIX_RE.test(cleaned) ? `'${cleaned}` : cleaned;
}

const escapeXml = (text: string): string =>
	text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");

function columnLetters(zeroBasedIndex: number): string {
	let n = zeroBasedIndex + 1;
	let out = "";
	while (n > 0) {
		out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
		n = Math.floor((n - 1) / 26);
	}
	return out;
}

function renderCellXml(colIdx: number, rowNum: number, raw: unknown): string {
	if (raw === null || raw === undefined) return "";
	const ref = `${columnLetters(colIdx)}${rowNum}`;
	if (typeof raw === "number" && Number.isFinite(raw)) return `<c r="${ref}" t="n"><v>${raw}</v></c>`;
	if (typeof raw === "boolean") return `<c r="${ref}" t="b"><v>${raw ? 1 : 0}</v></c>`;
	return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(sanitizeExcelString(String(raw)))}</t></is></c>`;
}

function buildWorksheetXmlBounded(
	columns: readonly string[],
	columnLabels: Readonly<Record<string, string>> | undefined,
	rows: readonly Readonly<Record<string, unknown>>[],
	maxXmlBytes: number,
): { readonly xml: string; readonly exportedRows: number; readonly byteTruncated: boolean } {
	const prefix =
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
		'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>';
	const suffix = "</sheetData></worksheet>";
	const header = `<row r="1">${columns
		.map((c, i) => renderCellXml(i, 1, columnLabels && Object.hasOwn(columnLabels, c) ? columnLabels[c] : c))
		.join("")}</row>`;
	const parts: string[] = [prefix, header];
	let usedBytes =
		Buffer.byteLength(prefix, "utf8") + Buffer.byteLength(header, "utf8") + Buffer.byteLength(suffix, "utf8");
	let exportedRows = 0;
	let byteTruncated = false;
	for (let r = 0; r < rows.length; r++) {
		const row = rows[r] ?? {};
		const rowXml = `<row r="${r + 2}">${columns
			.map((c, i) => renderCellXml(i, r + 2, Object.hasOwn(row, c) ? row[c] : undefined))
			.join("")}</row>`;
		const rowBytes = Buffer.byteLength(rowXml, "utf8");
		if (usedBytes + rowBytes > maxXmlBytes) {
			byteTruncated = true;
			break;
		}
		parts.push(rowXml);
		usedBytes += rowBytes;
		exportedRows += 1;
	}
	parts.push(suffix);
	return { xml: parts.join(""), exportedRows, byteTruncated };
}

function buildZipArchive(entries: ReadonlyArray<{ readonly name: string; readonly data: Buffer }>): Buffer {
	const localParts: Buffer[] = [];
	const centralParts: Buffer[] = [];
	let offset = 0;
	for (const entry of entries) {
		const nameBuf = Buffer.from(entry.name, "utf8");
		const comp = deflateRawSync(entry.data);
		const crc = crc32(entry.data) >>> 0;
		const local = Buffer.alloc(30 + nameBuf.length);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt16LE(8, 8);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(comp.length, 18);
		local.writeUInt32LE(entry.data.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		nameBuf.copy(local, 30);
		localParts.push(local, comp);

		const central = Buffer.alloc(46 + nameBuf.length);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt16LE(8, 10);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(comp.length, 20);
		central.writeUInt32LE(entry.data.length, 24);
		central.writeUInt16LE(nameBuf.length, 28);
		central.writeUInt32LE(offset, 42);
		nameBuf.copy(central, 46);
		centralParts.push(central);
		offset += local.length + comp.length;
	}
	const centralBuf = Buffer.concat(centralParts);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(centralBuf.length, 12);
	eocd.writeUInt32LE(offset, 16);
	return Buffer.concat([...localParts, centralBuf, eocd]);
}

function buildOoxmlPackage(sheetName: string, sheetXml: string): Buffer {
	const contentTypes =
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
		'<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
		'<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
		'<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>';
	const rootRels =
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
		'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>';
	const workbook =
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
		`xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets></workbook>`;
	const workbookRels =
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
		'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>';
	return buildZipArchive([
		{ name: "[Content_Types].xml", data: Buffer.from(contentTypes, "utf8") },
		{ name: "_rels/.rels", data: Buffer.from(rootRels, "utf8") },
		{ name: "xl/workbook.xml", data: Buffer.from(workbook, "utf8") },
		{ name: "xl/_rels/workbook.xml.rels", data: Buffer.from(workbookRels, "utf8") },
		{ name: "xl/worksheets/sheet1.xml", data: Buffer.from(sheetXml, "utf8") },
	]);
}

function sanitizeSheetName(raw: string | undefined): string {
	const cleaned =
		stripInvalidXmlChars(raw ?? "Dataset")
			.replaceAll(/[[\]:*?/\\]/gu, "_")
			.trim()
			.replaceAll(/^'+|'+$/gu, "")
			.slice(0, 31) || "Dataset";
	return escapeXml(/^history$/iu.test(cleaned) ? "History_" : cleaned);
}

/** Zero-dependency OOXML `.xlsx` writer with formula neutralization and explicit column/cell/byte caps. */
export function buildSafeXlsxWithMeta(input: BuildSafeXlsxInput): BuildSafeXlsxResult {
	const maxColumns = Math.max(1, input.maxColumns ?? MAX_DATASET_EXPORT_COLUMNS);
	const maxCells = Math.max(1, input.maxCells ?? MAX_DATASET_EXPORT_CELLS);
	const maxBytes = Math.max(4_096, input.maxBytes ?? MAX_DATASET_EXPORT_BYTES);
	const totalColumns = input.columns.length + Math.max(0, input.droppedColumns ?? 0);
	const totalRows = input.rows.length + Math.max(0, input.droppedRows ?? 0);
	const columns = input.columns.slice(0, maxColumns);
	const reasons: string[] = [];
	if (totalColumns > columns.length) {
		reasons.push(`columns capped at ${columns.length}/${totalColumns}`);
	}
	const maxRowsByCells = columns.length > 0 ? Math.floor(maxCells / columns.length) : input.rows.length;
	const candidateRows = input.rows.slice(0, maxRowsByCells);
	if (totalRows > candidateRows.length) {
		reasons.push(`rows capped at ${candidateRows.length}/${totalRows} (${maxCells} cell budget)`);
	}
	const sheetName = sanitizeSheetName(input.sheetName);
	let xmlBudget = maxBytes * 4;
	let built = buildWorksheetXmlBounded(columns, input.columnLabels, candidateRows, xmlBudget);
	let buffer = buildOoxmlPackage(sheetName, built.xml);
	while (buffer.length > maxBytes && built.exportedRows > 0) {
		const nextCount = Math.floor(built.exportedRows / 2);
		xmlBudget = Math.max(2_048, Math.floor(xmlBudget / 2));
		built = buildWorksheetXmlBounded(
			columns,
			input.columnLabels,
			candidateRows.slice(0, nextCount),
			xmlBudget,
		);
		buffer = buildOoxmlPackage(sheetName, built.xml);
	}
	if (built.byteTruncated || built.exportedRows < candidateRows.length) {
		reasons.push(
			`output size capped at ${maxBytes} bytes (${built.exportedRows}/${totalRows} rows exported)`,
		);
	}
	const truncated = reasons.length > 0;
	return {
		buffer,
		bytes: buffer.length,
		truncated,
		...(truncated ? { truncationNote: `Dataset export truncated: ${reasons.join("; ")}.` } : {}),
		exportedRows: built.exportedRows,
		exportedColumns: columns.length,
		totalRows,
		totalColumns,
	};
}

export interface BuildSafeCsvResult {
	readonly csv: string;
	readonly bytes: number;
	readonly truncated: boolean;
	readonly truncationNote?: string;
	readonly exportedRows: number;
	readonly exportedColumns: number;
	readonly totalRows: number;
	readonly totalColumns: number;
}

/** Standards-compliant formula-neutralized CSV builder with explicit column/cell/byte caps. */
export function buildSafeCsvWithMeta(input: BuildSafeXlsxInput): BuildSafeCsvResult {
	const maxCols = Math.max(1, input.maxColumns ?? MAX_DATASET_EXPORT_COLUMNS);
	const maxCells = Math.max(1, input.maxCells ?? MAX_DATASET_EXPORT_CELLS);
	const maxBytes = Math.max(1_024, input.maxBytes ?? MAX_DATASET_EXPORT_BYTES);
	const totalColumns = input.columns.length + Math.max(0, input.droppedColumns ?? 0);
	const totalRows = input.rows.length + Math.max(0, input.droppedRows ?? 0);
	const cols = input.columns.slice(0, maxCols);
	const reasons: string[] = [];
	if (totalColumns > cols.length) reasons.push(`columns capped at ${cols.length}/${totalColumns}`);
	const maxRows = cols.length > 0 ? Math.floor(maxCells / cols.length) : input.rows.length;
	const cappedRows = input.rows.slice(0, maxRows);
	if (totalRows > cappedRows.length) {
		reasons.push(`rows capped at ${cappedRows.length}/${totalRows} (${maxCells} cell budget)`);
	}
	const headerLine = cols.map((col) => sanitizeCsvCell(col)).join(",");
	const lines = [headerLine];
	let bytes = Buffer.byteLength(headerLine, "utf8");
	let exportedRows = 0;
	for (const row of cappedRows) {
		const line = cols.map((col) => sanitizeCsvCell(row[col])).join(",");
		const nextBytes = bytes + 1 + Buffer.byteLength(line, "utf8");
		if (nextBytes > maxBytes) {
			reasons.push(`output size capped at ${maxBytes} bytes (${exportedRows}/${totalRows} rows exported)`);
			break;
		}
		lines.push(line);
		bytes = nextBytes;
		exportedRows += 1;
	}
	const csv = lines.join("\n");
	const truncated = reasons.length > 0;
	return {
		csv,
		bytes: Buffer.byteLength(csv, "utf8"),
		truncated,
		...(truncated ? { truncationNote: `Dataset export truncated: ${reasons.join("; ")}.` } : {}),
		exportedRows,
		exportedColumns: cols.length,
		totalRows,
		totalColumns,
	};
}

/** Zero-dependency standards-compliant OOXML `.xlsx` writer with formula-injection neutralization. */
export function buildSafeXlsx(input: BuildSafeXlsxInput): Buffer {
	return buildSafeXlsxWithMeta(input).buffer;
}
