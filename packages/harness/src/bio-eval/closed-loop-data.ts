export interface DeRow {
	readonly gene: string;
	readonly ctrlMean: number;
	readonly treatMean: number;
	readonly log2Fc: number;
	readonly pValue: number;
	readonly padj: number;
	readonly significant: boolean;
}

function mean(values: readonly number[]): number {
	return values.reduce((acc, v) => acc + v, 0) / values.length;
}

function variance(values: readonly number[], avg: number): number {
	return values.reduce((acc, v) => acc + (v - avg) ** 2, 0) / Math.max(1, values.length - 1);
}

/** Approximate two-sided normal tail p-value via Abramowitz & Stegun erfc approximation. */
function twoSidedNormalP(zAbs: number): number {
	const x = zAbs / Math.SQRT2;
	const t = 1 / (1 + 0.3275911 * x);
	const poly =
		t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
	const erfc = poly * Math.exp(-x * x);
	return Math.min(1, Math.max(1e-12, erfc));
}

export function buildSmallRnaSeqCounts(): {
	header: string[];
	rows: Array<{ gene: string; counts: number[] }>;
} {
	const header = ["gene", "CTRL_1", "CTRL_2", "CTRL_3", "TREAT_1", "TREAT_2", "TREAT_3"];
	const rows: Array<{ gene: string; counts: number[] }> = [];
	for (let i = 1; i <= 50; i += 1) {
		const id = String(i).padStart(2, "0");
		if (i <= 8) {
			const base = 90 + i * 5;
			rows.push({
				gene: `GENE_UP_${id}`,
				counts: [base, base + 4, base - 3, base * 4, base * 4 + 8, base * 4 - 6],
			});
		} else if (i <= 14) {
			const base = 360 + i * 10;
			const low = Math.round(base / 4);
			rows.push({
				gene: `GENE_DN_${id}`,
				counts: [base, base + 6, base - 5, low, low + 3, low - 2],
			});
		} else {
			const base = 200 + (i % 7) * 25;
			rows.push({
				gene: `GENE_HK_${id}`,
				counts: [base, base + 5, base - 4, base + 2, base - 3, base + 4],
			});
		}
	}
	return { header, rows };
}

export function computeDifferentialExpression(rows: readonly { gene: string; counts: number[] }[]): DeRow[] {
	const raw = rows.map((row) => {
		const ctrl = row.counts.slice(0, 3);
		const treat = row.counts.slice(3, 6);
		const cMean = mean(ctrl);
		const tMean = mean(treat);
		const log2Fc = Math.log2((tMean + 1) / (cMean + 1));
		const se = Math.sqrt(variance(ctrl, cMean) / 3 + variance(treat, tMean) / 3 + 1e-6);
		const pValue = twoSidedNormalP(Math.abs(tMean - cMean) / se);
		return { gene: row.gene, ctrlMean: cMean, treatMean: tMean, log2Fc, pValue };
	});

	const indexed = raw.map((item, idx) => ({ item, idx })).sort((a, b) => a.item.pValue - b.item.pValue);
	const m = indexed.length;
	const padjByIndex = new Array<number>(m);
	let runningMin = 1;
	for (let rank = m; rank >= 1; rank -= 1) {
		const entry = indexed[rank - 1];
		if (!entry) continue;
		const adjusted = Math.min(runningMin, (entry.item.pValue * m) / rank);
		runningMin = adjusted;
		padjByIndex[entry.idx] = Math.min(1, adjusted);
	}

	return raw.map((item, idx) => {
		const padj = padjByIndex[idx] ?? 1;
		return { ...item, padj, significant: padj < 0.05 && Math.abs(item.log2Fc) >= 1 };
	});
}

export function renderVolcanoSvg(rows: readonly DeRow[]): string {
	const points = rows
		.map((r) => {
			const x = (240 + Math.max(-3, Math.min(3, r.log2Fc)) * 60).toFixed(1);
			const negLogP = Math.min(12, -Math.log10(Math.max(1e-12, r.padj)));
			const y = (260 - negLogP * 18).toFixed(1);
			const fill = r.significant ? (r.log2Fc > 0 ? "#c0392b" : "#2980b9") : "#7f8c8d";
			return `<circle cx="${x}" cy="${y}" r="3.5" fill="${fill}" data-gene="${r.gene}"/>`;
		})
		.join("\n  ");
	return [
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 300" role="img" aria-label="Volcano plot">`,
		`  <rect width="480" height="300" fill="#ffffff"/>`,
		`  <line x1="60" y1="260" x2="420" y2="260" stroke="#222" stroke-width="1"/>`,
		`  <line x1="240" y1="30" x2="240" y2="260" stroke="#999" stroke-dasharray="4 3"/>`,
		`  <text x="240" y="290" text-anchor="middle" font-size="11">log2FoldChange (Treat / Ctrl)</text>`,
		`  ${points}`,
		`</svg>`,
	].join("\n");
}
