import type { EventBus } from "@earendil-works/pi-coding-agent";
import { hasControlChar, redactSecrets } from "@gyoungwe/drone-contracts";
import type { ComputeJob, MemoryGroomSuggestedEvent } from "@gyoungwe/drone-contracts/nsh-protocol";

export const LAB_TOOLS_TASK_UPDATED_TOPIC = "pi-lab-tools:task.updated/v1" as const;
export const MEMORY_GROOM_SUGGESTED_TOPIC = "pi-core:memory.groom.suggested" as const;

type LabTaskUpdatedListener = (job: ComputeJob) => void;
type MemoryGroomSuggestedListener = (event: MemoryGroomSuggestedEvent) => void;

const labTaskUpdatedListeners = new Set<LabTaskUpdatedListener>();
const memoryGroomSuggestedListeners = new Set<MemoryGroomSuggestedListener>();

const VALID_TASK_STATUSES = new Set(["running", "completed", "failed", "cancelled"]);

function mapTaskState(status: string): ComputeJob["state"] {
	if (status === "running") return "running";
	if (status === "completed") return "succeeded";
	if (status === "cancelled") return "cancelled";
	return "failed";
}

function formatElapsed(elapsedMs: unknown): string {
	if (typeof elapsedMs !== "number" || !Number.isFinite(elapsedMs) || elapsedMs < 0) return "0s";
	if (elapsedMs < 1000) return `${Math.round(elapsedMs)}ms`;
	return `${(elapsedMs / 1000).toFixed(1)}s`;
}

function sanitizeText(raw: unknown, maxLen: number): string | undefined {
	if (typeof raw !== "string") return undefined;
	const cleaned = redactSecrets(raw.replaceAll(/[\r\n\t]+/gu, " ").trim(), undefined, "[redacted]", {
		highEntropy: false,
	}).slice(0, maxLen);
	return cleaned || undefined;
}

function parseTimestamp(raw: unknown): number | undefined {
	if (typeof raw !== "string" || !raw.trim()) return undefined;
	const parsed = Date.parse(raw);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function parseLabTaskJob(raw: unknown, fallbackCwd: string, sessionId?: string): ComputeJob | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const p = raw as Record<string, unknown>;
	const validId = (v: unknown): v is string =>
		typeof v === "string" && Boolean(v.trim()) && !hasControlChar(v);
	if (p.v !== 1 || !validId(p.taskId) || !validId(p.host)) return undefined;
	if (typeof p.status !== "string" || !VALID_TASK_STATUSES.has(p.status)) return undefined;
	const state = mapTaskState(p.status);
	const logSnippet = sanitizeText(p.outputPreview, 240);
	const started = parseTimestamp(p.startedAt);
	const finished = parseTimestamp(p.finishedAt);
	const exitCode = typeof p.exitCode === "number" ? p.exitCode : undefined;
	return {
		id: p.taskId.trim().slice(0, 128),
		hostId: p.host.trim().slice(0, 128),
		name: sanitizeText(p.title, 140) ?? p.taskId.trim(),
		state,
		progress: state === "running" ? 0 : 1,
		elapsed: formatElapsed(p.elapsedMs),
		...(fallbackCwd ? { projectDir: fallbackCwd } : {}),
		...(sessionId ? { sessionId } : {}),
		...(started !== undefined ? { started } : {}),
		...(finished !== undefined ? { finished } : {}),
		...(exitCode !== undefined ? { exitCode } : {}),
		...(logSnippet ? { logSnippet } : {}),
	};
}

/** Subscribe to `pi-lab-tools:task.updated/v1` notifications bridged from active session buses. */
export function subscribeLabTaskUpdated(listener: LabTaskUpdatedListener): () => void {
	labTaskUpdatedListeners.add(listener);
	return () => {
		labTaskUpdatedListeners.delete(listener);
	};
}

/** Subscribe to `pi-core:memory.groom.suggested` notifications bridged from active session buses. */
export function subscribeMemoryGroomSuggested(listener: MemoryGroomSuggestedListener): () => void {
	memoryGroomSuggestedListeners.add(listener);
	return () => {
		memoryGroomSuggestedListeners.delete(listener);
	};
}

/** Forward `pi-lab-tools:task.updated/v1` events from a session bus into host ComputeJob subscribers. */
export function bridgeLabTaskUpdated(
	bus: EventBus,
	fallbackCwd: string,
	getSessionId?: () => string | undefined,
): () => void {
	return bus.on(LAB_TOOLS_TASK_UPDATED_TOPIC, (raw: unknown) => {
		const job = parseLabTaskJob(raw, fallbackCwd, getSessionId?.());
		if (!job) return;
		for (const listener of labTaskUpdatedListeners) {
			try {
				listener(job);
			} catch {
				// Isolate individual subscriber failures.
			}
		}
	});
}

/** Forward `pi-core:memory.groom.suggested` events from a session bus into host NSH subscribers. */
export function bridgeMemoryGroomSuggested(bus: EventBus, fallbackCwd: string): () => void {
	return bus.on(MEMORY_GROOM_SUGGESTED_TOPIC, (raw: unknown) => {
		if (!raw || typeof raw !== "object") return;
		const payload = raw as { v?: unknown; projectPath?: unknown; applicable?: unknown };
		if (payload.v !== 1) return;
		if (
			typeof payload.applicable !== "number" ||
			!Number.isFinite(payload.applicable) ||
			payload.applicable <= 0
		) {
			return;
		}
		const rawPath =
			typeof payload.projectPath === "string" &&
			payload.projectPath.trim() &&
			!hasControlChar(payload.projectPath)
				? payload.projectPath.trim()
				: fallbackCwd;
		if (!rawPath) return;
		const event: MemoryGroomSuggestedEvent = {
			type: "memory_groom_suggested",
			projectCwd: rawPath,
			applicableCount: Math.trunc(payload.applicable),
			suggestedAt: Date.now(),
		};
		for (const listener of memoryGroomSuggestedListeners) {
			try {
				listener(event);
			} catch {
				// Isolate individual subscriber failures.
			}
		}
	});
}

/** Attach all Stage-3 UI host notification bridges on a session EventBus. */
export function bridgeHostUiEvents(
	bus: EventBus,
	options: { readonly cwd: string; readonly getSessionId?: () => string | undefined },
): () => void {
	const offTask = bridgeLabTaskUpdated(bus, options.cwd, options.getSessionId);
	const offGroom = bridgeMemoryGroomSuggested(bus, options.cwd);
	return () => {
		offTask();
		offGroom();
	};
}
