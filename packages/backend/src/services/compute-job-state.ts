import { createHash } from "node:crypto";
import { join } from "node:path";
import type { HostProfile, JobRecord, JobState } from "@drone/compute";

const TERMINAL = new Set<JobState>(["succeeded", "failed", "cancelled", "blocked", "partial"]);
export const POLLABLE = new Set<JobState>([
	"draft",
	"authorized",
	"prepared",
	"submitting",
	"queued",
	"running",
	"collecting",
	"cancelling",
	"unknown",
	"needs-login",
	"needs_login",
]);

export function now(): number {
	return Date.now();
}

export function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function statusOf(value: JobRecord): JobState {
	const status = asRecord(value).status;
	return typeof status === "string" ? (status as JobState) : "unknown";
}

export function setRecordFields<T extends object>(value: T, fields: Record<string, unknown>): T {
	return { ...asRecord(value), ...fields } as T;
}

export function isTerminal(status: JobState): boolean {
	return TERMINAL.has(status);
}

const STATUS_RANK: Partial<Record<JobState, number>> = {
	draft: 0,
	authorized: 1,
	prepared: 2,
	submitting: 3,
	queued: 4,
	running: 5,
	collecting: 6,
	cancelling: 6,
};

/** Keep reconciliation monotonic. A stale runner response cannot revive a terminal job. */
export function mergeStatus(previous: JobState, next: JobState): JobState {
	if (isTerminal(previous)) return previous;
	if (next === "unknown") return "unknown";
	if (previous === "unknown") return next;
	// Terminal runner states are authoritative even though they are not part of
	// the in-flight rank table. Without this branch a queued job could never
	// reconcile to succeeded because the fallback rank (-1) looked stale.
	if (isTerminal(next)) return next;
	if ((STATUS_RANK[next] ?? -1) < (STATUS_RANK[previous] ?? -1)) return previous;
	return next;
}

/** Normalize persisted hosts.json: accepts HostProfile[] or legacy { hosts: HostProfile[] }; rejects other shapes so JsonStore logs & falls back to []. */
export function parseHostsJson(raw: string): HostProfile[] {
	const parsed: unknown = JSON.parse(raw);
	if (Array.isArray(parsed)) return parsed as HostProfile[];
	if (parsed && typeof parsed === "object") {
		const wrapped = (parsed as { hosts?: unknown }).hosts;
		if (Array.isArray(wrapped)) return wrapped as HostProfile[];
	}
	throw new Error("compute hosts.json must be an array or { hosts: [] }");
}

/** Host profiles are configuration, never a credential vault. */
export function sanitizeHost(host: HostProfile): HostProfile {
	const copy = { ...asRecord(host) };
	for (const key of [
		"password",
		"passphrase",
		"privateKey",
		"private_key",
		"secret",
		"token",
		"credential",
	]) {
		delete copy[key];
	}
	return copy as unknown as HostProfile;
}

export function safeAlias(alias: string): string {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(alias)) throw new Error("Invalid compute host alias");
	return alias;
}

export function safeJobId(jobId: string): string {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(jobId)) throw new Error("Invalid compute job id");
	return jobId;
}

export function specFingerprint(spec: unknown): string {
	const row = asRecord(spec);
	const { jobId: _jobId, lineage: _lineage, ...withoutId } = row;
	return createHash("sha256").update(JSON.stringify(withoutId)).digest("hex");
}

export function eventStorePath(root: string, jobId: string): string {
	return join(root, "events", `${safeJobId(jobId)}.jsonl`);
}

export function jobStorePath(root: string, jobId: string): string {
	return join(root, "jobs", `${safeJobId(jobId)}.json`);
}

const ACTIVE_DELETE_BLOCK_STATES = new Set<string>([
	"draft",
	"authorized",
	"prepared",
	"submitting",
	"pending",
	"queued",
	"running",
	"collecting",
	"cancelling",
]);

export function isActiveJobState(state: string): boolean {
	return ACTIVE_DELETE_BLOCK_STATES.has(state);
}

export function parseJsonlLines<T>(raw: string): T[] {
	return raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => JSON.parse(line) as T);
}

export function serializeJsonlLines<T>(items: readonly T[]): string {
	return items.map((item) => JSON.stringify(item)).join("\n");
}

export function toUiJobState(
	status: string,
): "queued" | "running" | "succeeded" | "failed" | "cancelled" | "unknown" {
	switch (status) {
		case "running":
		case "collecting":
			return "running";
		case "succeeded":
			return "succeeded";
		case "failed":
		case "blocked":
		case "partial":
			return "failed";
		case "cancelled":
			return "cancelled";
		case "unknown":
			return "unknown";
		default:
			return "queued";
	}
}
