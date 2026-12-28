export const REDACTED_PLACEHOLDER = "[REDACTED]";

const MIN_SECRET_LENGTH = 4;
const SENSITIVE_FIELD_RE =
	/^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|authorization|x-api-key|secret|password|passphrase|token)$/iu;

function addUrlEncodedVariants(variants: Set<string>, encoded: string): void {
	if (encoded.length < MIN_SECRET_LENGTH) return;
	const lowerHex = encoded.replaceAll(/%[0-9A-F]{2}/gu, (m) => m.toLowerCase());
	for (const form of [encoded, lowerHex, encoded.toLowerCase()]) {
		variants.add(form);
		if (form.includes("%20") || form.includes("%20".toLowerCase())) {
			variants.add(form.replaceAll(/%20/giu, "+"));
		}
	}
}

function deriveVariants(raw: string): readonly string[] {
	const trimmed = raw.trim();
	if (trimmed.length < MIN_SECRET_LENGTH) return [];
	const variants = new Set<string>([trimmed]);
	const urlEncoded = encodeURIComponent(trimmed);
	addUrlEncodedVariants(variants, urlEncoded);
	const rfc3986 = urlEncoded.replaceAll(/[!'()*]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
	if (rfc3986 !== urlEncoded) addUrlEncodedVariants(variants, rfc3986);
	const b64 = Buffer.from(trimmed, "utf8").toString("base64");
	if (b64.length >= MIN_SECRET_LENGTH) {
		variants.add(b64);
		const noPad = b64.replaceAll("=", "");
		if (noPad.length >= MIN_SECRET_LENGTH) variants.add(noPad);
	}
	const b64url = Buffer.from(trimmed, "utf8").toString("base64url");
	if (b64url.length >= MIN_SECRET_LENGTH) variants.add(b64url);
	return [...variants];
}

export interface ChunkRedactor {
	push(chunk: string): string;
	flush(): string;
}

/**
 * Runtime secret redactor supporting raw, URL-encoded, and Base64/Base64url variants,
 * cross-chunk boundary buffering, structured object/Error scrubbing, and rotated-secret retention.
 */
export class SecretRedactor {
	private readonly activeById = new Map<string, readonly string[]>();
	private readonly retiredVariants = new Set<string>();
	private cachedSortedVariants: readonly string[] = [];
	private maxVariantLength = 0;
	private nextId = 1;

	private rebuildCache(): void {
		const merged = new Set<string>(this.retiredVariants);
		for (const variants of this.activeById.values()) {
			for (const v of variants) merged.add(v);
		}
		const sorted = [...merged].sort((a, b) => b.length - a.length);
		this.cachedSortedVariants = sorted;
		this.maxVariantLength = sorted[0]?.length ?? 0;
	}

	/** Register a secret value (and its URL/Base64 encodings). Returns an unregister callback. */
	register(secret: string, id?: string): () => void {
		const variants = deriveVariants(secret);
		if (variants.length === 0) return () => undefined;
		const key = id ?? `sec_${this.nextId++}`;
		this.activeById.set(key, variants);
		this.rebuildCache();
		return () => {
			this.unregister(key, { retainForRotation: false });
		};
	}

	/**
	 * Unregister a secret by id. When `retainForRotation` is true, its variants stay in the
	 * retired filter set so stale outputs from rotated accounts cannot leak either.
	 */
	unregister(id: string, options?: { readonly retainForRotation?: boolean }): void {
		const variants = this.activeById.get(id);
		if (!variants) return;
		this.activeById.delete(id);
		if (options?.retainForRotation) {
			for (const v of variants) this.retiredVariants.add(v);
		}
		this.rebuildCache();
	}

	/** Retain a retired/rotated account secret so late logs or queued responses are still scrubbed. */
	retainRetired(secret: string): void {
		for (const v of deriveVariants(secret)) {
			this.retiredVariants.add(v);
		}
		this.rebuildCache();
	}

	clearRetired(): void {
		this.retiredVariants.clear();
		this.rebuildCache();
	}

	variantCount(): number {
		return this.cachedSortedVariants.length;
	}

	redactString(input: string): string {
		if (!input || this.cachedSortedVariants.length === 0) return input;
		let output = input;
		for (const variant of this.cachedSortedVariants) {
			if (output.includes(variant)) {
				output = output.replaceAll(variant, REDACTED_PLACEHOLDER);
			}
		}
		return output;
	}

	redactObject<T>(value: T): T {
		return this.scrubValue(value, new WeakMap()) as T;
	}

	private scrubValue(value: unknown, seen: WeakMap<object, unknown>): unknown {
		if (typeof value === "string") return this.redactString(value);
		if (value === null || typeof value !== "object") return value;
		if (seen.has(value)) return seen.get(value);

		if (value instanceof Error) {
			const scrubbed: Record<string, unknown> = {
				name: value.name,
				message: this.redactString(value.message),
				...(value.stack ? { stack: this.redactString(value.stack) } : {}),
			};
			seen.set(value, scrubbed);
			for (const [k, v] of Object.entries(value)) {
				scrubbed[k] = SENSITIVE_FIELD_RE.test(k) ? REDACTED_PLACEHOLDER : this.scrubValue(v, seen);
			}
			return scrubbed;
		}

		if (Array.isArray(value)) {
			const out: unknown[] = [];
			seen.set(value, out);
			for (const item of value) out.push(this.scrubValue(item, seen));
			return out;
		}

		const out: Record<string, unknown> = {};
		seen.set(value, out);
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			out[k] = SENSITIVE_FIELD_RE.test(k) ? REDACTED_PLACEHOLDER : this.scrubValue(v, seen);
		}
		return out;
	}

	/**
	 * Cross-chunk streaming redactor: holds back a sliding tail window of `maxVariantLength - 1`
	 * characters so secrets split across arbitrary chunk boundaries can never slip through.
	 */
	createChunkRedactor(): ChunkRedactor {
		let tail = "";
		return {
			push: (chunk: string): string => {
				if (!chunk) return "";
				const combined = this.redactString(tail + chunk);
				const holdBack = Math.max(0, this.maxVariantLength - 1);
				if (holdBack === 0) {
					tail = "";
					return combined;
				}
				if (combined.length <= holdBack) {
					tail = combined;
					return "";
				}
				const emitEnd = combined.length - holdBack;
				tail = combined.slice(emitEnd);
				return combined.slice(0, emitEnd);
			},
			flush: (): string => {
				const remaining = this.redactString(tail);
				tail = "";
				return remaining;
			},
		};
	}
}
