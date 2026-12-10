export interface SubagentActivityEvent {
	seq: number;
	kind: "tool" | "message";
	toolCallId?: string;
	toolName?: string;
	argsSummary?: string;
	text?: string;
	status: "running" | "done" | "error";
	occurredAt: string;
	durationMs?: number;
}

export type RecordValue = Record<string, unknown>;

export function asRecord(value: unknown): RecordValue | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as RecordValue) : undefined;
}

export function nonEmpty(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function redactText(value: string): string {
	return value
		.replaceAll(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu, "Bearer [redacted]")
		.replaceAll(
			/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[A-Za-z0-9_-]{12,})/giu,
			"[redacted]",
		)
		.replaceAll(
			/(token|secret|pass(?:word|wd)|api[_-]?key|auth(?:orization)?|cookie|credential|private[_-]?key)\s*[:=]\s*\S+/giu,
			"$1=[redacted]",
		)
		.replaceAll(/https?:\/\/[^/\s:@]+:[^@/\s]+@/giu, "https://[redacted]@");
}

export function boundedText(value: unknown, maxLength: number): string | undefined {
	const text = nonEmpty(value);
	return text ? redactText(text).slice(0, maxLength) : undefined;
}

export function briefProjection(value: unknown): Record<string, unknown> | undefined {
	const source = asRecord(value);
	if (!source) return undefined;
	const fields = [
		["goal", "goal"],
		["scope", "scope"],
		["acceptance", "acceptance"],
		["verify", "verify", "verification"],
		["report", "report", "deliverables"],
	] as const;
	const brief: Record<string, unknown> = {};
	for (const [outputKey, key, alias] of fields) {
		const item = source[key] ?? (alias ? source[alias] : undefined);
		if (Array.isArray(item)) {
			const strings = item.filter((entry): entry is string => typeof entry === "string").slice(0, 12);
			if (strings.length > 0) brief[outputKey] = strings.map((entry) => redactText(entry).slice(0, 400));
		}
		if (typeof item === "string" && item.trim()) brief[outputKey] = redactText(item.trim()).slice(0, 1200);
	}
	return Object.keys(brief).length ? brief : undefined;
}

export function reviewFiles(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const files = value
		.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
		.slice(0, 40);
	return files.length ? files.map((entry) => entry.trim().slice(0, 500)) : undefined;
}

export function stringArray(value: unknown): string[] | undefined {
	return Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string")
		: undefined;
}

export function safeActivity(value: unknown): SubagentActivityEvent | undefined {
	const raw = asRecord(value);
	if (!raw || (raw.kind !== "tool" && raw.kind !== "message")) return undefined;
	if (raw.kind === "tool" && /think|reason/iu.test(String(raw.toolName ?? ""))) return undefined;
	if (typeof raw.seq !== "number" || !Number.isFinite(raw.seq) || typeof raw.occurredAt !== "string")
		return undefined;
	if (raw.status !== "running" && raw.status !== "done" && raw.status !== "error") return undefined;
	const event: SubagentActivityEvent = {
		seq: raw.seq,
		kind: raw.kind,
		status: raw.status,
		occurredAt: raw.occurredAt,
		...(boundedText(raw.toolCallId, 120) ? { toolCallId: boundedText(raw.toolCallId, 120) } : {}),
		...(boundedText(raw.toolName, 80) ? { toolName: boundedText(raw.toolName, 80) } : {}),
		...(typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs)
			? { durationMs: Math.max(0, raw.durationMs) }
			: {}),
	};
	if (raw.kind === "message" && typeof raw.text === "string" && raw.text.trim()) {
		event.text = redactText(raw.text.trim()).slice(0, 800);
	}
	if (raw.kind === "tool" && typeof raw.argsSummary === "string") {
		event.argsSummary = redactText(raw.argsSummary).slice(0, 240);
	}
	return event;
}

export function mergeActivities(values: unknown[]): SubagentActivityEvent[] | undefined {
	const byKey = new Map<string, SubagentActivityEvent>();
	for (const value of values) {
		const event = safeActivity(value);
		if (!event) continue;
		const key = event.toolCallId ? `call:${event.toolCallId}` : `seq:${event.seq}`;
		const previous = byKey.get(key);
		if (!previous || event.seq >= previous.seq) byKey.set(key, { ...previous, ...event });
	}
	const recent = [...byKey.values()].sort((a, b) => a.seq - b.seq).slice(-12);
	return recent.length ? recent : undefined;
}
