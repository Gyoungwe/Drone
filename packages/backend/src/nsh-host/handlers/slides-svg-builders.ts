import type {
	SlideBbox,
	SlideInsertKind,
	SlideNativePayloadKind,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { NshHostError } from "../types";
import { buildNativeFallbackSvg } from "./slides-svg-fallback";
import { assertSafeValue, escapeXmlAttr, escapeXmlText, FORBIDDEN_CHART_TYPES } from "./slides-svg-xml";

export { buildNativeFallbackSvg };

export const SEMANTIC_TABLE_SCHEMA = "ppt-master.semantic-table.v2";

export const ALLOWED_TABLE_TOP_LEVEL_KEYS = new Set([
	"schema",
	"name",
	"x",
	"y",
	"width",
	"height",
	"strict_grid",
	"header_rows",
	"column_widths",
	"row_heights",
	"style",
	"defaults",
	"cell_styles",
	"columns",
	"rows",
]);

export const ALLOWED_CHART_TYPES = new Set([
	"area",
	"bar",
	"box_whisker",
	"bubble",
	"column",
	"combo",
	"doughnut",
	"funnel",
	"histogram",
	"line",
	"of_pie",
	"pareto",
	"pie",
	"radar",
	"scatter",
	"stock",
	"sunburst",
	"treemap",
	"waterfall",
]);

export const ALLOWED_CHART_GROUPINGS = new Set([
	"clustered",
	"stacked",
	"percent_stacked",
	"percentStacked",
	"standard",
]);

function fail(code: string, msg: string): never {
	throw new NshHostError(code, msg);
}

function requireFiniteNum(raw: unknown, label: string): number {
	if (typeof raw !== "number" || !Number.isFinite(raw)) {
		fail("INVALID_ARGS", `${label} must be a finite number`);
	}
	return raw;
}

function assertValidBbox(bbox: SlideBbox): SlideBbox {
	return {
		x: requireFiniteNum(bbox.x, "bbox.x"),
		y: requireFiniteNum(bbox.y, "bbox.y"),
		w: requireFiniteNum(bbox.w, "bbox.w"),
		h: requireFiniteNum(bbox.h, "bbox.h"),
	};
}

function validateChartPayload(payload: Readonly<Record<string, unknown>>): void {
	const chartType = typeof payload.type === "string" ? payload.type.trim().toLowerCase() : "";
	if (!chartType) fail("INVALID_ARGS", "Chart nativeJson requires a non-empty 'type'");
	if (FORBIDDEN_CHART_TYPES.has(chartType) || !ALLOWED_CHART_TYPES.has(chartType)) {
		fail("UNSUPPORTED_CHART_TYPE", `Chart type '${chartType}' is not supported in native PowerPoint export`);
	}
	if (payload.grouping !== undefined) {
		const grouping = typeof payload.grouping === "string" ? payload.grouping.trim() : "";
		if (!grouping || !ALLOWED_CHART_GROUPINGS.has(grouping)) {
			fail("INVALID_ARGS", `Chart grouping '${String(payload.grouping)}' is not supported`);
		}
		if ((chartType === "bar" || chartType === "column") && grouping === "standard") {
			fail("INVALID_ARGS", `Chart type '${chartType}' does not support grouping 'standard'`);
		}
		if ((chartType === "area" || chartType === "line") && grouping === "clustered") {
			fail("INVALID_ARGS", `Chart type '${chartType}' does not support grouping 'clustered'`);
		}
	}
}

function validateTablePayload(payload: Readonly<Record<string, unknown>>): void {
	if (payload.schema !== undefined && payload.schema !== SEMANTIC_TABLE_SCHEMA) {
		fail("INVALID_ARGS", `Table nativeJson schema must be '${SEMANTIC_TABLE_SCHEMA}'`);
	}
	const unknown = Object.keys(payload)
		.filter((key) => !ALLOWED_TABLE_TOP_LEVEL_KEYS.has(key))
		.sort();
	if (unknown.length > 0) {
		fail("INVALID_ARGS", `Table nativeJson contains unsupported field(s): ${unknown.join(", ")}`);
	}
	if (payload.header_rows !== undefined) {
		const hr = payload.header_rows;
		if (typeof hr !== "number" || !Number.isInteger(hr) || hr < 0) {
			fail("INVALID_ARGS", "Table nativeJson 'header_rows' must be a non-negative integer");
		}
	}
	if (payload.columns !== undefined && !Array.isArray(payload.columns)) {
		fail("INVALID_ARGS", "Table nativeJson 'columns' must be an array");
	}
	if (payload.rows !== undefined) {
		if (!Array.isArray(payload.rows) || payload.rows.some((r) => !Array.isArray(r))) {
			fail("INVALID_ARGS", "Table nativeJson 'rows' must be an array of row arrays");
		}
	}
	const hasCols = Array.isArray(payload.columns) && payload.columns.length > 0;
	const hasRows = Array.isArray(payload.rows) && payload.rows.length > 0;
	if (!hasCols && !hasRows) {
		fail("INVALID_ARGS", "Table nativeJson requires non-empty 'columns' or 'rows'");
	}
}

export function assertSafeNativePayload(
	kind: SlideNativePayloadKind,
	payload: Readonly<Record<string, unknown>>,
): void {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		fail("INVALID_ARGS", `Native ${kind} payload must be a JSON object`);
	}
	const serialized = JSON.stringify(payload);
	if (serialized.includes("]]>")) {
		fail("UNSAFE_SVG", "Native JSON payload must not contain CDATA terminator ']]>'");
	}
	if (kind === "chart") {
		validateChartPayload(payload);
	} else if (kind === "table") {
		validateTablePayload(payload);
	} else if (kind === "formula") {
		const latex = typeof payload.latex === "string" ? payload.latex.trim() : "";
		if (!latex) fail("INVALID_ARGS", "Formula nativeJson requires non-empty 'latex'");
	}
}

export function buildNativeGroupSvg(
	id: string,
	kind: SlideNativePayloadKind,
	bbox: SlideBbox,
	nativeJson: Readonly<Record<string, unknown>>,
): string {
	const safeBbox = assertValidBbox(bbox);
	assertSafeNativePayload(kind, nativeJson);
	const merged: Record<string, unknown> = {
		x: safeBbox.x,
		y: safeBbox.y,
		width: safeBbox.w,
		height: safeBbox.h,
		...nativeJson,
	};
	if (kind === "table") {
		merged.schema = merged.schema ?? SEMANTIC_TABLE_SCHEMA;
	}
	if (kind === "formula") {
		merged.display = merged.display ?? "block";
		merged.font_size = merged.font_size !== undefined ? requireFiniteNum(merged.font_size, "font_size") : 36;
		merged.color = merged.color ?? "#173B57";
		merged.align = merged.align ?? "center";
	}
	const boundsAttr = `${safeBbox.x} ${safeBbox.y} ${safeBbox.w} ${safeBbox.h}`;
	const fallback = buildNativeFallbackSvg(kind, safeBbox, merged);
	const authorityAttr = kind === "table" || kind === "chart" ? ' data-pptx-native-authority="json"' : "";
	return `<g id="${escapeXmlAttr(id)}" data-pptx-replace-with="${kind}"${authorityAttr} data-pptx-x="${safeBbox.x}" data-pptx-y="${safeBbox.y}" data-pptx-width="${safeBbox.w}" data-pptx-height="${safeBbox.h}" data-pptx-bounds="${boundsAttr}"><metadata type="application/json"><![CDATA[${JSON.stringify(merged)}]]></metadata>${fallback}</g>`;
}

export function buildInsertedElementSvg(
	id: string,
	kind: SlideInsertKind,
	bbox: SlideBbox,
	props: Readonly<Record<string, unknown>> = {},
	nativeJson?: Readonly<Record<string, unknown>>,
): string {
	const safeBbox = assertValidBbox(bbox);
	if (kind === "table" || kind === "chart" || kind === "formula") {
		return buildNativeGroupSvg(id, kind, safeBbox, nativeJson ?? {});
	}
	const fill = typeof props.fill === "string" ? props.fill : kind === "text" ? "#1E293B" : "#E2E8F0";
	const stroke = typeof props.stroke === "string" ? props.stroke : "#334155";
	assertSafeValue(fill, "fill");
	assertSafeValue(stroke, "stroke");
	if (kind === "text") {
		const text = typeof props.text === "string" ? props.text : "New Text";
		const fontSize = props.fontSize !== undefined ? requireFiniteNum(props.fontSize, "fontSize") : 24;
		return `<text id="${escapeXmlAttr(id)}" x="${safeBbox.x}" y="${safeBbox.y + fontSize}" font-size="${fontSize}" fill="${escapeXmlAttr(fill)}">${escapeXmlText(text)}</text>`;
	}
	if (kind === "shape") {
		const rx = props.rx !== undefined ? ` rx="${requireFiniteNum(props.rx, "rx")}"` : "";
		return `<rect id="${escapeXmlAttr(id)}" x="${safeBbox.x}" y="${safeBbox.y}" width="${safeBbox.w}" height="${safeBbox.h}" fill="${escapeXmlAttr(fill)}" stroke="${escapeXmlAttr(stroke)}" stroke-width="1"${rx}/>`;
	}
	if (kind === "image") {
		const href = typeof props.href === "string" ? props.href.trim() : "";
		if (!href) fail("INVALID_ARGS", "Image insert requires props.href");
		assertSafeValue(href, "href");
		return `<image id="${escapeXmlAttr(id)}" x="${safeBbox.x}" y="${safeBbox.y}" width="${safeBbox.w}" height="${safeBbox.h}" href="${escapeXmlAttr(href)}"/>`;
	}
	const sw = props.strokeWidth !== undefined ? requireFiniteNum(props.strokeWidth, "strokeWidth") : 2;
	return `<line id="${escapeXmlAttr(id)}" x1="${safeBbox.x}" y1="${safeBbox.y}" x2="${safeBbox.x + safeBbox.w}" y2="${safeBbox.y + safeBbox.h}" stroke="${escapeXmlAttr(stroke)}" stroke-width="${sw}"/>`;
}
