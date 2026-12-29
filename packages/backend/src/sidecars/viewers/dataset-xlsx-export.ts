import { crc32, deflateRawSync } from "node:zlib";

const FORMULA_PREFIX_RE = /^[\s\u200B-\u200D\uFEFF]*(?:"[\s\u200B-\u200D\uFEFF]*)*[=+\-@\t\r]/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip illegal XML 1.0 control characters
const INVALID_XML_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/gu;
const LONE_SURROGATE_RE = /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/gu;

export interface BuildSafeXlsxInput {
	readonly columns: readonly string[];
	readonly columnLabels?: Readonly<Record<string, string>>;
	readonly rows: readonly Readonly<Record<string, unknown>>[];
	readonly sheetName?: string;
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

function buildWorksheetXml(input: BuildSafeXlsxInput): string {
	const labels = input.columnLabels;
	const header = input.columns
		.map((c, i) => renderCellXml(i, 1, labels && Object.hasOwn(labels, c) ? labels[c] : c))
		.join("");
	const body = input.rows.map(
		(row, r) =>
			`<row r="${r + 2}">${input.columns.map((c, i) => renderCellXml(i, r + 2, Object.hasOwn(row, c) ? row[c] : undefined)).join("")}</row>`,
	);
	return (
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
		`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">${header}</row>${body.join("")}</sheetData></worksheet>`
	);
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

/** Zero-dependency standards-compliant OOXML `.xlsx` writer with formula-injection neutralization. */
export function buildSafeXlsx(input: BuildSafeXlsxInput): Buffer {
	const rawName =
		stripInvalidXmlChars(input.sheetName ?? "Dataset")
			.replaceAll(/[[\]:*?/\\]/gu, "_")
			.trim()
			.replaceAll(/^'+|'+$/gu, "")
			.slice(0, 31) || "Dataset";
	const sheetName = escapeXml(/^history$/iu.test(rawName) ? "History_" : rawName);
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
		{ name: "xl/worksheets/sheet1.xml", data: Buffer.from(buildWorksheetXml(input), "utf8") },
	]);
}
