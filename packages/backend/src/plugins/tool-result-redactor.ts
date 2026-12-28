import { randomBytes } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	lstatSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { atomicWriteFileSync } from "../atomic-write";
import { isPrototypeKey } from "../nsh-host/handlers/settings-guards";
import type { SecretRedactor } from "./stream-redactor";

const MAX_REDACT_DEPTH = 12;
const DEFAULT_STREAM_THRESHOLD_BYTES = 16 * 1024 * 1024;
const DEFAULT_STREAM_CHUNK_BYTES = 1024 * 1024;
const ALLOWED_SPILL_PREFIXES = ["pi-bash-", "pi-powershell-", "pi-output-"] as const;

interface RedactValueResult {
	readonly value: unknown;
	readonly changed: boolean;
}

function redactArray(
	items: readonly unknown[],
	redactor: SecretRedactor,
	depth: number,
	seen: WeakMap<object, unknown>,
): RedactValueResult {
	const next: unknown[] = new Array(items.length);
	seen.set(items, next);
	let changed = false;
	for (let i = 0; i < items.length; i += 1) {
		const res = redactValueDeep(items[i], redactor, depth + 1, seen);
		if (res.changed) changed = true;
		next[i] = res.value;
	}
	return changed ? { value: next, changed: true } : { value: items, changed: false };
}

function redactErrorObject(
	err: Error,
	redactor: SecretRedactor,
	depth: number,
	seen: WeakMap<object, unknown>,
): RedactValueResult {
	const nameRes = redactValueDeep(err.name, redactor, depth + 1, seen);
	const msgRes = redactValueDeep(err.message, redactor, depth + 1, seen);
	const clone = new Error(String(msgRes.value));
	clone.name = String(nameRes.value);
	seen.set(err, clone);
	let changed = nameRes.changed || msgRes.changed;
	if (typeof err.stack === "string") {
		const stackRes = redactValueDeep(err.stack, redactor, depth + 1, seen);
		clone.stack = String(stackRes.value);
		if (stackRes.changed) changed = true;
	}
	const causeVal = (err as Error & { cause?: unknown }).cause;
	if (causeVal !== undefined) {
		const causeRes = redactValueDeep(causeVal, redactor, depth + 1, seen);
		(clone as Error & { cause?: unknown }).cause = causeRes.value;
		if (causeRes.changed) changed = true;
	}
	const extraClone = clone as unknown as Record<string, unknown>;
	for (const [k, v] of Object.entries(err)) {
		if (isPrototypeKey(k)) continue;
		const res = redactValueDeep(v, redactor, depth + 1, seen);
		if (res.changed) changed = true;
		extraClone[k] = res.value;
	}
	return changed ? { value: clone, changed: true } : { value: err, changed: false };
}

function redactPlainObject(
	obj: Record<string, unknown>,
	redactor: SecretRedactor,
	depth: number,
	seen: WeakMap<object, unknown>,
): RedactValueResult {
	const out: Record<string, unknown> = {};
	seen.set(obj, out);
	let changed = false;
	for (const [k, v] of Object.entries(obj)) {
		if (isPrototypeKey(k)) continue;
		const res = redactValueDeep(v, redactor, depth + 1, seen);
		if (res.changed) changed = true;
		out[k] = res.value;
	}
	return changed ? { value: out, changed: true } : { value: obj, changed: false };
}

/**
 * Recursively redacts all registered secrets inside arbitrary values
 * (`content`, `details`, `structuredContent`, `Error`, DAGs & cycles).
 * Pre-registers clone targets in a `WeakMap` before recursion so shared/cyclic
 * references never leak raw unredacted objects.
 */
export function redactValueDeep(
	value: unknown,
	redactor: SecretRedactor,
	depth = 0,
	seen: WeakMap<object, unknown> = new WeakMap(),
): RedactValueResult {
	if (depth > MAX_REDACT_DEPTH) return { value, changed: false };
	if (typeof value === "string") {
		const scrubbed = redactor.redactString(value);
		return scrubbed === value ? { value, changed: false } : { value: scrubbed, changed: true };
	}
	if (value === null || typeof value !== "object") return { value, changed: false };
	if (seen.has(value)) return { value: seen.get(value), changed: true };
	if (Array.isArray(value)) return redactArray(value, redactor, depth, seen);
	if (value instanceof Error) return redactErrorObject(value, redactor, depth, seen);
	if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { value, changed: false };
	return redactPlainObject(value as Record<string, unknown>, redactor, depth, seen);
}

function streamRedactFileAtomic(realTarget: string, redactor: SecretRedactor, chunkBytes: number): boolean {
	const tmpOut = `${realTarget}.redacting.${randomBytes(6).toString("hex")}`;
	let inFd: number | undefined;
	let outFd: number | undefined;
	try {
		inFd = openSync(realTarget, "r");
		outFd = openSync(tmpOut, "wx", 0o600);
		const buf = Buffer.allocUnsafe(Math.max(64, chunkBytes));
		const dec = new StringDecoder("utf8");
		const chunkRedactor = redactor.createChunkRedactor();
		let bytesRead = 0;
		do {
			bytesRead = readSync(inFd, buf, 0, buf.length, null);
			if (bytesRead > 0) {
				const decoded = dec.write(buf.subarray(0, bytesRead));
				const outStr = decoded ? chunkRedactor.push(decoded) : "";
				if (outStr) writeSync(outFd, outStr, null, "utf8");
			}
		} while (bytesRead > 0);
		const decTail = dec.end();
		if (decTail) {
			const flushedDec = chunkRedactor.push(decTail);
			if (flushedDec) writeSync(outFd, flushedDec, null, "utf8");
		}
		const tail = chunkRedactor.flush();
		if (tail) writeSync(outFd, tail, null, "utf8");
		fsyncSync(outFd);
		closeSync(outFd);
		outFd = undefined;
		closeSync(inFd);
		inFd = undefined;
		renameSync(tmpOut, realTarget);
		return true;
	} catch {
		if (inFd !== undefined) {
			try {
				closeSync(inFd);
			} catch {
				// ignore
			}
		}
		if (outFd !== undefined) {
			try {
				closeSync(outFd);
			} catch {
				// ignore
			}
		}
		try {
			unlinkSync(tmpOut);
		} catch {
			// ignore
		}
		try {
			atomicWriteFileSync(realTarget, "[已脱敏截断]\n", { mode: 0o600 });
			return true;
		} catch {
			return false;
		}
	}
}

export interface RedactOutputFileOptions {
	readonly allowedTmpRoot?: string;
	readonly streamThresholdBytes?: number;
	readonly chunkBytes?: number;
}

/**
 * If bash truncated output was spilled to a temp file (`details.fullOutputPath`),
 * verify it is a regular non-symlink file strictly inside `os.tmpdir()` whose basename
 * starts with an allowed prefix (`pi-bash-` / `pi-powershell-` / `pi-output-`),
 * then atomically overwrite it with redacted contents (streaming in chunks if large).
 */
export function redactTruncatedOutputFile(
	filePath: unknown,
	redactor: SecretRedactor,
	options?: string | RedactOutputFileOptions,
): boolean {
	if (typeof filePath !== "string" || !filePath.trim()) return false;
	const opts: RedactOutputFileOptions =
		typeof options === "string" ? { allowedTmpRoot: options } : (options ?? {});
	let tmpRoot: string;
	try {
		tmpRoot = realpathSync(opts.allowedTmpRoot ? resolve(opts.allowedTmpRoot) : tmpdir());
	} catch {
		return false;
	}
	const st = lstatSync(filePath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile()) return false;
	let realTarget: string;
	try {
		realTarget = realpathSync(filePath);
	} catch {
		return false;
	}
	const prefix = tmpRoot.endsWith(sep) ? tmpRoot : `${tmpRoot}${sep}`;
	if (!realTarget.startsWith(prefix)) return false;
	const base = basename(realTarget);
	if (!ALLOWED_SPILL_PREFIXES.some((p) => base.startsWith(p))) return false;
	const threshold = opts.streamThresholdBytes ?? DEFAULT_STREAM_THRESHOLD_BYTES;
	if (st.size > threshold) {
		return streamRedactFileAtomic(realTarget, redactor, opts.chunkBytes ?? DEFAULT_STREAM_CHUNK_BYTES);
	}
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
	readonly structuredContent?: unknown;
}

/**
 * Full-path `tool_result` redactor covering `content`, `details`, `structuredContent`,
 * and any truncated bash spill file referenced by `details.fullOutputPath`.
 */
export function redactToolResultEvent(
	event: RedactableToolResultEvent,
	redactor: SecretRedactor,
):
	| { readonly content?: unknown; readonly details?: unknown; readonly structuredContent?: unknown }
	| undefined {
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
	const structuredRes =
		event.structuredContent !== undefined
			? redactValueDeep(event.structuredContent, redactor)
			: { value: undefined, changed: false };
	if (!contentRes.changed && !detailsRes.changed && !structuredRes.changed) return undefined;
	return {
		...(contentRes.changed ? { content: contentRes.value } : {}),
		...(detailsRes.changed ? { details: detailsRes.value } : {}),
		...(structuredRes.changed ? { structuredContent: structuredRes.value } : {}),
	};
}
