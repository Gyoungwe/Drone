const CONTEXT_LINES = 3;
const MAX_MYERS_D = 512;
const MAX_DIFF_LINES = 8000;
const MAX_FALLBACK_LINES = 2000;

interface DiffOp {
	readonly kind: "=" | "-" | "+";
	readonly line: string;
}

function myersMiddle(a: readonly string[], b: readonly string[]): DiffOp[] | null {
	const [n, m] = [a.length, b.length];
	const maxD = Math.min(n + m, MAX_MYERS_D);
	const v = new Int32Array(2 * maxD + 1);
	const trace: Int32Array[] = [];
	for (let d = 0; d <= maxD; d += 1) {
		trace.push(v.slice());
		for (let k = -d; k <= d; k += 2) {
			const idx = k + maxD;
			let x =
				k === -d || (k !== d && (v[idx - 1] ?? 0) < (v[idx + 1] ?? 0))
					? (v[idx + 1] ?? 0)
					: (v[idx - 1] ?? 0) + 1;
			let y = x - k;
			while (x < n && y < m && a[x] === b[y]) {
				x += 1;
				y += 1;
			}
			v[idx] = x;
			if (x >= n && y >= m) return backtrackMyers(a, b, trace, maxD);
		}
	}
	return null;
}

function backtrackMyers(
	a: readonly string[],
	b: readonly string[],
	trace: readonly Int32Array[],
	offset: number,
): DiffOp[] {
	const ops: DiffOp[] = [];
	let [x, y] = [a.length, b.length];
	for (let d = trace.length - 1; d > 0; d -= 1) {
		const prevV = trace[d];
		if (!prevV) break;
		const k = x - y;
		const idx = k + offset;
		const prevK = k === -d || (k !== d && (prevV[idx - 1] ?? 0) < (prevV[idx + 1] ?? 0)) ? k + 1 : k - 1;
		const prevX = prevV[prevK + offset] ?? 0;
		const prevY = prevX - prevK;
		while (x > prevX && y > prevY) {
			ops.push({ kind: "=", line: a[--x] ?? "" });
			y -= 1;
		}
		ops.push(x === prevX ? { kind: "+", line: b[--y] ?? "" } : { kind: "-", line: a[--x] ?? "" });
	}
	while (x > 0 && y > 0) {
		ops.push({ kind: "=", line: a[--x] ?? "" });
		y -= 1;
	}
	return ops.reverse();
}

function fallbackMiddle(a: readonly string[], b: readonly string[]): DiffOp[] {
	const ops: DiffOp[] = [];
	const delLimit = Math.min(a.length, MAX_FALLBACK_LINES);
	const addLimit = Math.min(b.length, MAX_FALLBACK_LINES);
	for (let i = 0; i < delLimit; i += 1) ops.push({ kind: "-", line: a[i] ?? "" });
	if (a.length > delLimit)
		ops.push({ kind: "-", line: `... (${a.length - delLimit} more removed lines truncated)` });
	for (let i = 0; i < addLimit; i += 1) ops.push({ kind: "+", line: b[i] ?? "" });
	if (b.length > addLimit)
		ops.push({ kind: "+", line: `... (${b.length - addLimit} more added lines truncated)` });
	return ops;
}

function formatHunks(ops: readonly DiffOp[]): string[] {
	const out: string[] = [];
	const changed = ops.reduce<number[]>((acc, op, i) => {
		if (op.kind !== "=") acc.push(i);
		return acc;
	}, []);
	for (let g = 0; g < changed.length; ) {
		let end = g;
		while (
			end + 1 < changed.length &&
			(changed[end + 1] ?? 0) - (changed[end] ?? 0) <= CONTEXT_LINES * 2 + 1
		) {
			end += 1;
		}
		const startIdx = Math.max(0, (changed[g] ?? 0) - CONTEXT_LINES);
		const endIdx = Math.min(ops.length - 1, (changed[end] ?? 0) + CONTEXT_LINES);
		let [oldBefore, newBefore, oldCount, newCount] = [0, 0, 0, 0];
		for (let i = 0; i < startIdx; i += 1) {
			if (ops[i]?.kind !== "+") oldBefore += 1;
			if (ops[i]?.kind !== "-") newBefore += 1;
		}
		const lines: string[] = [];
		for (let i = startIdx; i <= endIdx; i += 1) {
			const op = ops[i];
			if (!op) continue;
			if (op.kind !== "+") oldCount += 1;
			if (op.kind !== "-") newCount += 1;
			lines.push(`${op.kind === "=" ? " " : op.kind}${op.line}`);
		}
		const oldStart = oldCount === 0 ? oldBefore : oldBefore + 1;
		const newStart = newCount === 0 ? newBefore : newBefore + 1;
		out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...lines);
		g = end + 1;
	}
	return out;
}

export function buildUnifiedDiff(path: string, before: string, after: string): string {
	if (before === after) return "";
	const a = before.length === 0 ? [] : before.split("\n");
	const b = after.length === 0 ? [] : after.split("\n");
	const minLen = Math.min(a.length, b.length);
	let prefix = 0;
	while (prefix < minLen && a[prefix] === b[prefix]) prefix += 1;
	let suffix = 0;
	while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
	const aMid = a.slice(prefix, a.length - suffix);
	const bMid = b.slice(prefix, b.length - suffix);
	const midOps =
		aMid.length + bMid.length <= MAX_DIFF_LINES
			? (myersMiddle(aMid, bMid) ?? fallbackMiddle(aMid, bMid))
			: fallbackMiddle(aMid, bMid);
	const ops: DiffOp[] = [
		...a.slice(0, prefix).map((line): DiffOp => ({ kind: "=", line })),
		...midOps,
		...a.slice(a.length - suffix).map((line): DiffOp => ({ kind: "=", line })),
	];
	return [`--- a/${path}`, `+++ b/${path}`, ...formatHunks(ops)].join("\n");
}
