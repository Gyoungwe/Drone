import type {
	SlideBbox,
	SlideInsertKind,
	SlideNativePayloadKind,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { NshHostError } from "../types";
import { assertSafeValue, escapeXmlAttr, escapeXmlText, FORBIDDEN_CHART_TYPES } from "./slides-svg-xml";

function fail(code: string, msg: string): never {
	throw new NshHostError(code, msg);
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
		const chartType = typeof payload.type === "string" ? payload.type.trim().toLowerCase() : "";
		if (!chartType) fail("INVALID_ARGS", "Chart nativeJson requires a non-empty 'type'");
		if (FORBIDDEN_CHART_TYPES.has(chartType)) {
			fail(
				"UNSUPPORTED_CHART_TYPE",
				`Chart type '${chartType}' is not supported in native PowerPoint export`,
			);
		}
	} else if (kind === "table") {
		const hasCols = Array.isArray(payload.columns) && payload.columns.length > 0;
		const hasRows = Array.isArray(payload.rows) && payload.rows.length > 0;
		if (!hasCols && !hasRows) {
			fail("INVALID_ARGS", "Table nativeJson requires non-empty 'columns' or 'rows'");
		}
	} else if (kind === "formula") {
		const latex = typeof payload.latex === "string" ? payload.latex.trim() : "";
		if (!latex) fail("INVALID_ARGS", "Formula nativeJson requires non-empty 'latex'");
	}
}

function buildNativeFallbackSvg(
	kind: SlideNativePayloadKind,
	bbox: SlideBbox,
	payload: Readonly<Record<string, unknown>>,
): string {
	const { x, y, w, h } = bbox;
	if (kind === "formula") {
		const latex = String(payload.latex ?? "");
		const fontSize = typeof payload.font_size === "number" ? payload.font_size : 36;
		const color = typeof payload.color === "string" ? payload.color : "#173B57";
		const cx = Math.round(x + w / 2);
		const cy = Math.round(y + h / 2 + fontSize * 0.35);
		const preview =
			typeof payload.preview === "string" && payload.preview.trim()
				? payload.preview.trim()
				: latex.replaceAll("\\", "");
		return `<text x="${cx}" y="${cy}" text-anchor="middle" font-size="${fontSize}" fill="${escapeXmlAttr(color)}">${escapeXmlText(preview || "formula")}</text>`;
	}
	if (kind === "table") {
		const cols = Array.isArray(payload.columns) ? payload.columns.map(String) : ["Col 1", "Col 2"];
		const rows = Array.isArray(payload.rows) ? payload.rows : [];
		const colW = Math.max(20, Math.round(w / Math.max(1, cols.length)));
		const rowCount = Math.max(1, rows.length + 1);
		const rowH = Math.max(20, Math.round(h / rowCount));
		const parts = [
			`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="1"/>`,
			`<rect x="${x}" y="${y}" width="${w}" height="${rowH}" fill="#1E3A5F"/>`,
		];
		cols.forEach((col, ci) => {
			parts.push(
				`<text x="${x + ci * colW + 10}" y="${y + Math.round(rowH * 0.65)}" font-size="14" font-weight="bold" fill="#FFFFFF">${escapeXmlText(col)}</text>`,
			);
		});
		return parts.join("");
	}
	const title = typeof payload.title === "string" ? payload.title : "Chart";
	return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#F8FAFC" stroke="#CBD5E1" stroke-width="1"/><text x="${x + 16}" y="${y + 28}" font-size="16" font-weight="bold" fill="#1E293B">${escapeXmlText(title)}</text>`;
}

export function buildNativeGroupSvg(
	id: string,
	kind: SlideNativePayloadKind,
	bbox: SlideBbox,
	nativeJson: Readonly<Record<string, unknown>>,
): string {
	assertSafeNativePayload(kind, nativeJson);
	const merged: Record<string, unknown> = {
		x: bbox.x,
		y: bbox.y,
		width: bbox.w,
		height: bbox.h,
		...nativeJson,
	};
	if (kind === "table") {
		merged.schema = merged.schema ?? "ppt-master.semantic-table.v2";
	}
	if (kind === "formula") {
		merged.display = merged.display ?? "block";
		merged.font_size = merged.font_size ?? 36;
		merged.color = merged.color ?? "#173B57";
		merged.align = merged.align ?? "center";
	}
	const boundsAttr = `${bbox.x} ${bbox.y} ${bbox.w} ${bbox.h}`;
	const fallback = buildNativeFallbackSvg(kind, bbox, merged);
	const authorityAttr = kind === "table" || kind === "chart" ? ' data-pptx-native-authority="json"' : "";
	return `<g id="${escapeXmlAttr(id)}" data-pptx-replace-with="${kind}"${authorityAttr} data-pptx-x="${bbox.x}" data-pptx-y="${bbox.y}" data-pptx-width="${bbox.w}" data-pptx-height="${bbox.h}" data-pptx-bounds="${boundsAttr}"><metadata type="application/json"><![CDATA[${JSON.stringify(merged)}]]></metadata>${fallback}</g>`;
}

export function buildInsertedElementSvg(
	id: string,
	kind: SlideInsertKind,
	bbox: SlideBbox,
	props: Readonly<Record<string, unknown>> = {},
	nativeJson?: Readonly<Record<string, unknown>>,
): string {
	if (kind === "table" || kind === "chart" || kind === "formula") {
		return buildNativeGroupSvg(id, kind, bbox, nativeJson ?? {});
	}
	const fill = typeof props.fill === "string" ? props.fill : kind === "text" ? "#1E293B" : "#E2E8F0";
	const stroke = typeof props.stroke === "string" ? props.stroke : "#334155";
	assertSafeValue(fill, "fill");
	assertSafeValue(stroke, "stroke");
	if (kind === "text") {
		const text = typeof props.text === "string" ? props.text : "New Text";
		const fontSize = typeof props.fontSize === "number" ? props.fontSize : 24;
		return `<text id="${escapeXmlAttr(id)}" x="${bbox.x}" y="${bbox.y + fontSize}" font-size="${fontSize}" fill="${escapeXmlAttr(fill)}">${escapeXmlText(text)}</text>`;
	}
	if (kind === "shape") {
		const rx = typeof props.rx === "number" ? ` rx="${props.rx}"` : "";
		return `<rect id="${escapeXmlAttr(id)}" x="${bbox.x}" y="${bbox.y}" width="${bbox.w}" height="${bbox.h}" fill="${escapeXmlAttr(fill)}" stroke="${escapeXmlAttr(stroke)}" stroke-width="1"${rx}/>`;
	}
	if (kind === "image") {
		const href = typeof props.href === "string" ? props.href.trim() : "";
		if (!href) fail("INVALID_ARGS", "Image insert requires props.href");
		assertSafeValue(href, "href");
		return `<image id="${escapeXmlAttr(id)}" x="${bbox.x}" y="${bbox.y}" width="${bbox.w}" height="${bbox.h}" href="${escapeXmlAttr(href)}"/>`;
	}
	const sw = typeof props.strokeWidth === "number" ? props.strokeWidth : 2;
	return `<line id="${escapeXmlAttr(id)}" x1="${bbox.x}" y1="${bbox.y}" x2="${bbox.x + bbox.w}" y2="${bbox.y + bbox.h}" stroke="${escapeXmlAttr(stroke)}" stroke-width="${sw}"/>`;
}
