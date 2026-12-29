export interface McpTransportRedactor {
	redactString(text: string): string;
}

const NON_NEGATIVE_INT_RE = /^(?:0|[1-9]\d*)$/u;

export function redactDeepValue(
	redactor: McpTransportRedactor,
	value: unknown,
	seen = new WeakMap<object, unknown>(),
): unknown {
	if (typeof value === "string") return redactor.redactString(value);
	if (value === null || typeof value !== "object") return value;
	if (seen.has(value)) return seen.get(value);
	if (value instanceof Error) return redactTransportError(redactor, value, seen);
	if (Array.isArray(value)) {
		const mapped = value.map((item) => redactDeepValue(redactor, item, seen));
		const res = mapped.some((v, i) => v !== value[i]) ? mapped : value;
		seen.set(value, res);
		return res;
	}
	const out: Record<string, unknown> = {};
	let changed = false;
	seen.set(value, out);
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		const next = redactDeepValue(redactor, v, seen);
		if (next !== v) changed = true;
		out[k] = next;
	}
	if (!changed) seen.set(value, value);
	return changed ? out : value;
}

export function redactTransportError(
	redactor: McpTransportRedactor,
	err: unknown,
	seen = new WeakMap<object, unknown>(),
): unknown {
	if (!(err instanceof Error)) return redactDeepValue(redactor, err, seen);
	if (seen.has(err)) return seen.get(err);
	const msg = redactor.redactString(err.message);
	const cause = (err as { cause?: unknown }).cause;
	const opts = cause !== undefined ? { cause: redactTransportError(redactor, cause, seen) } : undefined;
	const cloned =
		err instanceof AggregateError
			? new AggregateError(
					err.errors.map((e) => redactTransportError(redactor, e, seen)),
					msg,
					opts,
				)
			: new Error(msg, opts);
	cloned.name = err.name;
	if (err.stack) cloned.stack = redactor.redactString(err.stack);
	seen.set(err, cloned);
	for (const [k, v] of Object.entries(err))
		(cloned as unknown as Record<string, unknown>)[k] = redactDeepValue(redactor, v, seen);
	return cloned;
}
function idKey(id: unknown): { key: string; raw: string | number } | undefined {
	if (typeof id === "number" && Number.isFinite(id)) return { key: `n:${id}`, raw: id };
	if (typeof id !== "string") return undefined;
	const n = NON_NEGATIVE_INT_RE.test(id) ? Number(id) : Number.NaN;
	return Number.isSafeInteger(n) ? { key: `n:${n}`, raw: id } : { key: `s:${id}`, raw: id };
}
const toRecs = (m: unknown) =>
	(Array.isArray(m) ? m : [m]).filter(
		(i): i is Record<string, unknown> => Boolean(i) && typeof i === "object" && !Array.isArray(i),
	);
const cancelKey = (r: Record<string, unknown>) =>
	r.method === "notifications/cancelled" &&
	r.params &&
	typeof r.params === "object" &&
	!Array.isArray(r.params)
		? idKey((r.params as Record<string, unknown>).requestId)?.key
		: undefined;

export function extractOutgoingKeys(message: unknown) {
	const reqEntries: Array<{ key: string; raw: string | number }> = [];
	const cancelKeys: string[] = [];
	for (const rec of toRecs(message)) {
		const ck = cancelKey(rec);
		if (ck) cancelKeys.push(ck);
		else if (typeof rec.method === "string") {
			const req = idKey(rec.id);
			if (req) reqEntries.push(req);
		}
	}
	return { reqEntries, cancelKeys };
}

export function extractIncomingSettledKeys(message: unknown): string[] {
	const out: string[] = [];
	for (const rec of toRecs(message)) {
		const k = cancelKey(rec) ?? (typeof rec.method !== "string" ? idKey(rec.id)?.key : undefined);
		if (k) out.push(k);
	}
	return out;
}
