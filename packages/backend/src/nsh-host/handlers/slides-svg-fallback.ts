import type { SlideBbox, SlideNativePayloadKind } from "@gyoungwe/drone-contracts/nsh-protocol";
import { escapeXmlAttr, escapeXmlText } from "./slides-svg-xml";

const CHART_PALETTE = ["#2563EB", "#D97706", "#059669", "#DC2626", "#7C3AED", "#0891B2"];

function extractCellText(cell: unknown): string {
	if (cell === null || cell === undefined) return "";
	if (typeof cell === "string" || typeof cell === "number" || typeof cell === "boolean") {
		return String(cell);
	}
	if (typeof cell === "object" && !Array.isArray(cell)) {
		const rec = cell as Record<string, unknown>;
		if (typeof rec.text === "string") return rec.text;
		if (Array.isArray(rec.paragraphs)) {
			return rec.paragraphs
				.map((p) => {
					if (typeof p === "string") return p;
					if (p && typeof p === "object") {
						const pr = p as Record<string, unknown>;
						if (typeof pr.text === "string") return pr.text;
						if (Array.isArray(pr.runs)) {
							return pr.runs
								.map((r) =>
									r && typeof r === "object" ? String((r as Record<string, unknown>).text ?? "") : "",
								)
								.join("");
						}
					}
					return "";
				})
				.filter(Boolean)
				.join(" ");
		}
	}
	return "";
}

function clipLabel(text: string, maxChars: number): string {
	const clean = text.replaceAll(/\s+/gu, " ").trim();
	if (clean.length <= maxChars) return clean;
	return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function buildTableFallbackSvg(bbox: SlideBbox, payload: Readonly<Record<string, unknown>>): string {
	const { x, y, w, h } = bbox;
	const headerRows = typeof payload.header_rows === "number" ? payload.header_rows : 1;
	const rawCols = Array.isArray(payload.columns) ? payload.columns.map(extractCellText) : [];
	const rawRows = Array.isArray(payload.rows)
		? payload.rows.filter(Array.isArray).map((r) => r.map(extractCellText))
		: [];
	const header = rawCols.length > 0 && headerRows !== 0 ? rawCols : null;
	const allBody = rawCols.length > 0 && headerRows === 0 ? [rawCols, ...rawRows] : rawRows;
	const colCount = Math.max(1, header?.length ?? 0, ...allBody.map((r) => r.length));
	const maxVisibleRows = Math.max(1, Math.floor(h / 22));
	const visibleBody = allBody.slice(0, header ? Math.max(0, maxVisibleRows - 1) : maxVisibleRows);
	const totalRows = Math.max(1, (header ? 1 : 0) + visibleBody.length);
	const rowH = Math.max(18, Math.floor(h / totalRows));
	const colW = w / colCount;
	const fontSize = Math.max(10, Math.min(13, Math.round(rowH * 0.42)));
	const maxChars = Math.max(3, Math.floor((colW - 14) / (fontSize * 0.6)));
	const parts = [
		`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#FFFFFF" stroke="#CBD5E1" stroke-width="1"/>`,
	];
	if (header) {
		parts.push(`<rect x="${x}" y="${y}" width="${w}" height="${rowH}" fill="#1E3A5F"/>`);
		header.forEach((col, ci) => {
			const tx = Math.round(x + ci * colW + 8);
			const ty = Math.round(y + rowH * 0.65);
			parts.push(
				`<text x="${tx}" y="${ty}" font-size="${fontSize}" font-weight="bold" fill="#FFFFFF">${escapeXmlText(clipLabel(col, maxChars))}</text>`,
			);
		});
	}
	visibleBody.forEach((row, ri) => {
		const ry = y + ((header ? 1 : 0) + ri) * rowH;
		const fill = ri % 2 === 1 ? "#F8FAFC" : "#FFFFFF";
		parts.push(`<rect x="${x}" y="${ry}" width="${w}" height="${rowH}" fill="${fill}"/>`);
		parts.push(`<line x1="${x}" y1="${ry}" x2="${x + w}" y2="${ry}" stroke="#E2E8F0" stroke-width="1"/>`);
		for (let ci = 0; ci < colCount; ci++) {
			const tx = Math.round(x + ci * colW + 8);
			const ty = Math.round(ry + rowH * 0.65);
			parts.push(
				`<text x="${tx}" y="${ty}" font-size="${fontSize}" fill="#1E293B">${escapeXmlText(clipLabel(row[ci] ?? "", maxChars))}</text>`,
			);
		}
	});
	for (let ci = 1; ci < colCount; ci++) {
		const vx = Math.round(x + ci * colW);
		parts.push(`<line x1="${vx}" y1="${y}" x2="${vx}" y2="${y + h}" stroke="#E2E8F0" stroke-width="1"/>`);
	}
	return parts.join("");
}

interface ParsedChartSeries {
	readonly name: string;
	readonly values: readonly number[];
}

function parseChartData(payload: Readonly<Record<string, unknown>>): {
	readonly categories: readonly string[];
	readonly series: readonly ParsedChartSeries[];
	readonly maxVal: number;
} {
	const rawSeries = Array.isArray(payload.series) ? payload.series : [];
	const series: ParsedChartSeries[] = rawSeries
		.filter((s): s is Record<string, unknown> => Boolean(s) && typeof s === "object")
		.slice(0, 6)
		.map((s, idx) => {
			const vals = Array.isArray(s.values)
				? s.values.map((v) => (typeof v === "number" && Number.isFinite(v) ? v : 0))
				: [];
			const name = typeof s.name === "string" && s.name.trim() ? s.name.trim() : `Series ${idx + 1}`;
			return { name, values: vals };
		});
	const maxLen = Math.max(0, ...series.map((s) => s.values.length));
	const categories = Array.isArray(payload.categories)
		? payload.categories.map(String)
		: Array.from({ length: maxLen }, (_, i) => `Item ${i + 1}`);
	const maxVal = Math.max(1, ...series.flatMap((s) => s.values.map((v) => Math.abs(v))));
	return { categories, series, maxVal };
}

function buildPieChartSvg(
	px: number,
	py: number,
	pw: number,
	ph: number,
	categories: readonly string[],
	values: readonly number[],
	isDoughnut: boolean,
): string[] {
	const parts: string[] = [];
	const r = Math.max(16, Math.min(pw * 0.34, ph * 0.44));
	const cx = Math.round(px + r + 8);
	const cy = Math.round(py + ph / 2);
	const posVals = values.map((v) => Math.max(0, v));
	const total = posVals.reduce((acc, v) => acc + v, 0);
	if (total <= 0) return parts;
	let angle = -Math.PI / 2;
	posVals.forEach((v, i) => {
		if (v <= 0) return;
		const color = CHART_PALETTE[i % CHART_PALETTE.length] ?? "#2563EB";
		const frac = v / total;
		if (frac >= 0.999) {
			parts.push(`<circle cx="${cx}" cy="${cy}" r="${Math.round(r)}" fill="${color}"/>`);
		} else {
			const next = angle + frac * Math.PI * 2;
			const x1 = (cx + r * Math.cos(angle)).toFixed(1);
			const y1 = (cy + r * Math.sin(angle)).toFixed(1);
			const x2 = (cx + r * Math.cos(next)).toFixed(1);
			const y2 = (cy + r * Math.sin(next)).toFixed(1);
			const large = frac > 0.5 ? 1 : 0;
			parts.push(
				`<path d="M${cx},${cy} L${x1},${y1} A${r.toFixed(1)},${r.toFixed(1)} 0 ${large},1 ${x2},${y2} Z" fill="${color}"/>`,
			);
			angle = next;
		}
	});
	if (isDoughnut) {
		parts.push(`<circle cx="${cx}" cy="${cy}" r="${Math.round(r * 0.52)}" fill="#F8FAFC"/>`);
	}
	const lx = Math.round(cx + r + 18);
	categories.slice(0, 6).forEach((cat, i) => {
		const ly = Math.round(py + 16 + i * 20);
		if (ly > py + ph) return;
		const color = CHART_PALETTE[i % CHART_PALETTE.length] ?? "#2563EB";
		parts.push(`<rect x="${lx}" y="${ly - 9}" width="10" height="10" rx="2" fill="${color}"/>`);
		parts.push(
			`<text x="${lx + 15}" y="${ly}" font-size="11" fill="#334155">${escapeXmlText(clipLabel(cat, 14))}</text>`,
		);
	});
	return parts;
}

function buildLineOrAreaSeriesSvg(
	chartType: string,
	px: number,
	py: number,
	pw: number,
	ph: number,
	count: number,
	series: readonly ParsedChartSeries[],
	maxVal: number,
): string[] {
	const parts: string[] = [];
	const step = count > 1 ? pw / (count - 1) : 0;
	series.forEach((s, si) => {
		const color = CHART_PALETTE[si % CHART_PALETTE.length] ?? "#2563EB";
		const pts = Array.from({ length: count }, (_, ci) => {
			const cx = Math.round(count > 1 ? px + ci * step : px + pw / 2);
			const cy = Math.round(py + ph - (Math.max(0, s.values[ci] ?? 0) / maxVal) * (ph - 8));
			return `${cx},${cy}`;
		});
		if (chartType === "area" && pts.length >= 2) {
			parts.push(
				`<polygon points="${px},${py + ph} ${pts.join(" ")} ${px + pw},${py + ph}" fill="${color}" fill-opacity="0.16"/>`,
			);
		}
		parts.push(`<polyline fill="none" stroke="${color}" stroke-width="2" points="${pts.join(" ")}"/>`);
		for (const pt of pts) {
			const [cx, cy] = pt.split(",");
			parts.push(`<circle cx="${cx}" cy="${cy}" r="3.5" fill="${color}"/>`);
		}
	});
	return parts;
}

function buildCartesianChartSvg(
	chartType: string,
	px: number,
	py: number,
	pw: number,
	ph: number,
	categories: readonly string[],
	series: readonly ParsedChartSeries[],
	maxVal: number,
): string[] {
	const parts: string[] = [
		`<line x1="${px}" y1="${py}" x2="${px}" y2="${py + ph}" stroke="#94A3B8" stroke-width="1"/>`,
		`<line x1="${px}" y1="${py + ph}" x2="${px + pw}" y2="${py + ph}" stroke="#94A3B8" stroke-width="1"/>`,
		`<line x1="${px}" y1="${Math.round(py + ph * 0.5)}" x2="${px + pw}" y2="${Math.round(py + ph * 0.5)}" stroke="#E2E8F0" stroke-width="1"/>`,
		`<text x="${px - 6}" y="${py + 10}" text-anchor="end" font-size="10" fill="#64748B">${Math.round(maxVal)}</text>`,
		`<text x="${px - 6}" y="${py + ph}" text-anchor="end" font-size="10" fill="#64748B">0</text>`,
	];
	const count = Math.max(1, categories.length);
	if (chartType === "line" || chartType === "area") {
		parts.push(...buildLineOrAreaSeriesSvg(chartType, px, py, pw, ph, count, series, maxVal));
	} else if (chartType === "bar") {
		const slotH = ph / count;
		const barH = Math.max(4, Math.min(20, (slotH * 0.72) / Math.max(1, series.length)));
		categories.forEach((cat, ci) => {
			const gy = py + ci * slotH + slotH * 0.14;
			series.forEach((s, si) => {
				const bw = Math.max(2, Math.round((Math.max(0, s.values[ci] ?? 0) / maxVal) * (pw - 8)));
				const color = CHART_PALETTE[si % CHART_PALETTE.length] ?? "#2563EB";
				parts.push(
					`<rect x="${px + 1}" y="${Math.round(gy + si * barH)}" width="${bw}" height="${Math.max(3, Math.round(barH - 2))}" fill="${color}"/>`,
				);
			});
			parts.push(
				`<text x="${px - 6}" y="${Math.round(gy + barH)}" text-anchor="end" font-size="10" fill="#475569">${escapeXmlText(clipLabel(cat, 6))}</text>`,
			);
		});
		return parts;
	} else {
		const slotW = pw / count;
		const barW = Math.max(6, Math.min(36, (slotW * 0.72) / Math.max(1, series.length)));
		categories.forEach((_, ci) => {
			const gx = px + ci * slotW + (slotW - barW * Math.max(1, series.length)) / 2;
			series.forEach((s, si) => {
				const bh = Math.max(2, Math.round((Math.max(0, s.values[ci] ?? 0) / maxVal) * (ph - 8)));
				const color = CHART_PALETTE[si % CHART_PALETTE.length] ?? "#2563EB";
				parts.push(
					`<rect x="${Math.round(gx + si * barW)}" y="${py + ph - bh}" width="${Math.max(4, Math.round(barW - 2))}" height="${bh}" fill="${color}"/>`,
				);
			});
		});
	}
	const stepX = pw / count;
	categories.slice(0, 8).forEach((cat, ci) => {
		const lx = Math.round(
			chartType === "line" || chartType === "area"
				? count > 1
					? px + ci * (pw / (count - 1))
					: px + pw / 2
				: px + ci * stepX + stepX / 2,
		);
		parts.push(
			`<text x="${lx}" y="${py + ph + 16}" text-anchor="middle" font-size="10" fill="#475569">${escapeXmlText(clipLabel(cat, 10))}</text>`,
		);
	});
	return parts;
}

function buildChartFallbackSvg(bbox: SlideBbox, payload: Readonly<Record<string, unknown>>): string {
	const { x, y, w, h } = bbox;
	const chartType = typeof payload.type === "string" ? payload.type.trim().toLowerCase() : "column";
	const title = typeof payload.title === "string" && payload.title.trim() ? payload.title.trim() : "Chart";
	const { categories, series, maxVal } = parseChartData(payload);
	const parts = [
		`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#F8FAFC" stroke="#CBD5E1" stroke-width="1"/>`,
		`<text x="${x + 16}" y="${y + 26}" font-size="15" font-weight="bold" fill="#1E293B">${escapeXmlText(clipLabel(title, 42))}</text>`,
	];
	const px = Math.round(x + 44);
	const py = Math.round(y + 46);
	const pw = Math.max(40, Math.round(w - 64));
	const ph = Math.max(40, Math.round(h - 74));
	if (series.length === 0 || categories.length === 0) return parts.join("");
	if (chartType === "pie" || chartType === "doughnut" || chartType === "of_pie") {
		parts.push(
			...buildPieChartSvg(px, py, pw, ph, categories, series[0]?.values ?? [], chartType === "doughnut"),
		);
		return parts.join("");
	}
	series.slice(0, 3).forEach((s, si) => {
		const lx = Math.round(x + w - 16 - (Math.min(series.length, 3) - si) * 76);
		if (lx > x + 140) {
			const color = CHART_PALETTE[si % CHART_PALETTE.length] ?? "#2563EB";
			parts.push(`<rect x="${lx}" y="${y + 16}" width="8" height="8" rx="1" fill="${color}"/>`);
			parts.push(
				`<text x="${lx + 12}" y="${y + 24}" font-size="10" fill="#475569">${escapeXmlText(clipLabel(s.name, 9))}</text>`,
			);
		}
	});
	parts.push(...buildCartesianChartSvg(chartType, px, py, pw, ph, categories, series, maxVal));
	return parts.join("");
}

export function buildNativeFallbackSvg(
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
	if (kind === "table") return buildTableFallbackSvg(bbox, payload);
	return buildChartFallbackSvg(bbox, payload);
}
