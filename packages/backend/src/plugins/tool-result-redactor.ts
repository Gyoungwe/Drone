import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, sep } from "node:path";
import { atomicWriteFileSync } from "../atomic-write";
import { isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import type { SecretRedactor } from "./stream-redactor";

const MAX_REDACT_DEPTH = 12;
const MAX_FULL_OUTPUT_BYTES = 16 * 1024 * 1024;

interface RedactValueResult {
	readonly value: unknown;
	readonly changed: boolean;
}

function redactArray(
	items: readonly unknown[],
	redactor: SecretRedactor,
	depth: number,
	seen: WeakSet<object>,
): RedactValueResult {
	let changed = false;
	const next = items.map((item) => {
		const res = redactValueDeep(item, redactor, depth + 1, seen);
		if (res.changed) changed = true;
		return res.value;
	});
	return changed ? { value: next, changed: true } : { value: items, changed: false };
}

function redactPlainObject(
	obj: Record<string, unknown>,
	redactor: SecretRedactor,
	depth: number,
	seen: WeakSet<object>,
): RedactValueResult {
	let changed = false;
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (isPrototypeKey(k)) continue;
		const res = redactValueDeep(v, redactor, depth + 1, seen);
		if (res.changed) changed = true;
		out[k] = res.value;
	}
	return changed ? { value: out, changed: true } : { value: obj, changed: false };
}

/**
 * Recursively redacts all registered secrets inside arbitrary JSON-like values
 * (`tool_result.content` and `tool_result.details`) with cycle & depth guards.
 */
export function redactValueDeep(
	value: unknown,
	redactor: SecretRedactor,
	depth = 0,
	seen: WeakSet<object> = new WeakSet(),
): RedactValueResult {
	if (depth > MAX_REDACT_DEPTH) return { value, changed: false };
	if (typeof value === "string") {
		const scrubbed = redactor.redactString(value);
		return scrubbed === value ? { value, changed: false } : { value: scrubbed, changed: true };
	}
	if (value === null || typeof value !== "object") return { value, changed: false };
	if (seen.has(value)) return { value, changed: false };
	seen.add(value);
	if (Array.isArray(value)) return redactArray(value, redactor, depth, seen);
	if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { value, changed: false };
	return redactPlainObject(value as Record<string, unknown>, redactor, depth, seen);
}

/**
 * If bash truncated output was spilled to a temp file (`details.fullOutputPath`),
 * verify it is a regular non-symlink file strictly inside `os.tmpdir()` and
 * atomically overwrite it with redacted contents.
 */
export function redactTruncatedOutputFile(
	filePath: unknown,
	redactor: SecretRedactor,
	allowedTmpRoot?: string,
): boolean {
	if (typeof filePath !== "string" || !filePath.trim()) return false;
	let tmpRoot: string;
	try {
		tmpRoot = realpathSync(allowedTmpRoot ? resolve(allowedTmpRoot) : tmpdir());
	} catch {
		return false;
	}
	const st = lstatSync(filePath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_FULL_OUTPUT_BYTES) {
		return false;
	}
	let realTarget: string;
	try {
		realTarget = realpathSync(filePath);
	} catch {
		return false;
	}
	const prefix = tmpRoot.endsWith(sep) ? tmpRoot : `${tmpRoot}${sep}`;
	if (!realTarget.startsWith(prefix)) return false;
	try {
		const raw = readFileSync(realTarget, "utf8");
		const scrubbed = redactor.redactString(raw);
		if (scrubbed === raw) return false;
		atomicWriteFileSync(realTarget, scrubbed, { mode: 0o600 });
		return true;
	} catch {
		return false;
	}
}

export interface RedactableToolResultEvent {
	readonly content?: unknown;
	readonly details?: unknown;
}

/**
 * Full-path `tool_result` redactor covering `content`, `details`, and any
 * truncated bash spill file referenced by `details.fullOutputPath`.
 */
export function redactToolResultEvent(
	event: RedactableToolResultEvent,
	redactor: SecretRedactor,
): { readonly content?: unknown; readonly details?: unknown } | undefined {
	if (event.details && typeof event.details === "object" && !Array.isArray(event.details)) {
		const rawDetails = event.details as Record<string, unknown>;
		if (typeof rawDetails.fullOutputPath === "string") {
			redactTruncatedOutputFile(rawDetails.fullOutputPath, redactor);
		}
	}
	const contentRes =
		event.content !== undefined
			? redactValueDeep(event.content, redactor)
			: { value: undefined, changed: false };
	const detailsRes =
		event.details !== undefined
			? redactValueDeep(event.details, redactor)
			: { value: undefined, changed: false };
	if (!contentRes.changed && !detailsRes.changed) return undefined;
	return {
		...(contentRes.changed ? { content: contentRes.value } : {}),
		...(detailsRes.changed ? { details: detailsRes.value } : {}),
	};
}
