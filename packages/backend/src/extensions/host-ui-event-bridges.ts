import { resolve } from "node:path";
import type { EventBus } from "@earendil-works/pi-coding-agent";
import { CONTROL_CHAR_RE, hasControlChar, redactSecrets } from "@gyoungwe/drone-contracts";
import type {
	ComputeJob,
	MemoryGroomSuggestedEvent,
	ResourceProposalReceiptEvent,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { getChildEventCaller } from "./child-event-bus";

export const LAB_TOOLS_TASK_UPDATED_TOPIC = "pi-lab-tools:task.updated/v1" as const;
export const MEMORY_GROOM_SUGGESTED_TOPIC = "pi-core:memory.groom.suggested" as const;

type LabTaskUpdatedListener = (job: ComputeJob) => void;
type MemoryGroomSuggestedListener = (event: MemoryGroomSuggestedEvent) => void;
type ResourceProposalReceiptListener = (event: ResourceProposalReceiptEvent) => void;

const labTaskUpdatedListeners = new Set<LabTaskUpdatedListener>();
const memoryGroomSuggestedListeners = new Set<MemoryGroomSuggestedListener>();
const resourceProposalReceiptListeners = new Set<ResourceProposalReceiptListener>();

const VALID_TASK_STATUSES = new Set(["running", "completed", "failed", "cancelled"]);
const MAX_GROOM_APPLICABLE = 100_000;
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_ESCAPE_RE = new RegExp(
	`${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\))`,
	"g",
);
const CONTROL_STRIP_RE = new RegExp(CONTROL_CHAR_RE.source, "gu");

function isPlainRecord(raw: unknown): raw is Record<string, unknown> {
	return Boolean(raw) && typeof raw === "object" && !Array.isArray(raw);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
	return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function sameResolvedPath(left: string, right: string): boolean {
	const a = resolve(left);
	const b = resolve(right);
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function resolveBoundSession(getSessionId?: () => string | undefined): {
	readonly allowed: boolean;
	readonly sessionId?: string;
} {
	if (!getSessionId) return { allowed: true };
	try {
		const raw = getSessionId();
		if (typeof raw !== "string") return { allowed: false };
		const trimmed = raw.trim();
		if (!trimmed || hasControlChar(trimmed)) return { allowed: false };
		return { allowed: true, sessionId: trimmed };
	} catch {
		return { allowed: false };
	}
}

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
	const stripped = raw
		.replaceAll(ANSI_ESCAPE_RE, "")
		.replaceAll(/[\r\n\t]+/gu, " ")
		.replaceAll(CONTROL_STRIP_RE, "")
		.trim();
	if (!stripped) return undefined;
	const cleaned = redactSecrets(stripped, undefined, "[redacted]", {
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
	try {
		if (!isPlainRecord(raw)) return undefined;
		const validId = (v: unknown): v is string =>
			typeof v === "string" && Boolean(v.trim()) && !hasControlChar(v);
		const v = ownProp(raw, "v");
		const taskId = ownProp(raw, "taskId");
		const host = ownProp(raw, "host");
		const status = ownProp(raw, "status");
		if (v !== 1 || !validId(taskId) || !validId(host)) return undefined;
		if (typeof status !== "string" || !VALID_TASK_STATUSES.has(status)) return undefined;
		const safeCwd = fallbackCwd.trim();
		if (safeCwd && hasControlChar(safeCwd)) return undefined;
		const state = mapTaskState(status);
		const logSnippet = sanitizeText(ownProp(raw, "outputPreview"), 240);
		const started = parseTimestamp(ownProp(raw, "startedAt"));
		const finished = parseTimestamp(ownProp(raw, "finishedAt"));
		const rawExit = ownProp(raw, "exitCode");
		const exitCode = typeof rawExit === "number" && Number.isSafeInteger(rawExit) ? rawExit : undefined;
		const id = taskId.trim().slice(0, 128);
		return {
			id,
			hostId: host.trim().slice(0, 128),
			name: sanitizeText(ownProp(raw, "title"), 140) ?? id,
			state,
			progress: state === "running" ? 0 : 1,
			elapsed: formatElapsed(ownProp(raw, "elapsedMs")),
			...(safeCwd ? { projectDir: safeCwd } : {}),
			...(sessionId ? { sessionId } : {}),
			...(started !== undefined ? { started } : {}),
			...(finished !== undefined ? { finished } : {}),
			...(exitCode !== undefined ? { exitCode } : {}),
			...(logSnippet ? { logSnippet } : {}),
		};
	} catch {
		return undefined;
	}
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

/** Subscribe to real-time resource proposal apply receipts for live approval cards. */
export function subscribeResourceProposalReceipt(listener: ResourceProposalReceiptListener): () => void {
	resourceProposalReceiptListeners.add(listener);
	return () => {
		resourceProposalReceiptListeners.delete(listener);
	};
}

/** Publish a real-time resource proposal apply receipt to host NSH event subscribers. */
export function publishResourceProposalReceipt(event: ResourceProposalReceiptEvent): void {
	for (const listener of resourceProposalReceiptListeners) {
		try {
			listener(event);
		} catch {
			// Isolate individual subscriber failures.
		}
	}
}

/** Forward `pi-lab-tools:task.updated/v1` events from a session bus into host ComputeJob subscribers. */
export function bridgeLabTaskUpdated(
	bus: EventBus,
	fallbackCwd: string,
	getSessionId?: () => string | undefined,
): () => void {
	return bus.on(LAB_TOOLS_TASK_UPDATED_TOPIC, (raw: unknown) => {
		const bound = resolveBoundSession(getSessionId);
		if (!bound.allowed) return;
		const job = parseLabTaskJob(raw, fallbackCwd, bound.sessionId);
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

function parseMemoryGroomEvent(raw: unknown, fallbackCwd: string): MemoryGroomSuggestedEvent | undefined {
	try {
		if (!isPlainRecord(raw)) return undefined;
		if (ownProp(raw, "v") !== 1) return undefined;
		const rawApplicable = ownProp(raw, "applicable");
		if (typeof rawApplicable !== "number" || !Number.isFinite(rawApplicable)) return undefined;
		const applicableCount = Math.min(MAX_GROOM_APPLICABLE, Math.trunc(rawApplicable));
		if (applicableCount < 1) return undefined;
		const safeFallback = fallbackCwd.trim();
		if (!safeFallback || hasControlChar(safeFallback)) return undefined;
		const rawProjectPath = ownProp(raw, "projectPath");
		if (rawProjectPath !== undefined) {
			if (typeof rawProjectPath !== "string" || !rawProjectPath.trim() || hasControlChar(rawProjectPath)) {
				return undefined;
			}
			if (!sameResolvedPath(rawProjectPath.trim(), safeFallback)) return undefined;
		}
		return {
			type: "memory_groom_suggested",
			projectCwd: safeFallback,
			applicableCount,
			suggestedAt: Date.now(),
		};
	} catch {
		return undefined;
	}
}

/** Forward `pi-core:memory.groom.suggested` events from a session bus into host NSH subscribers. */
export function bridgeMemoryGroomSuggested(
	bus: EventBus,
	fallbackCwd: string,
	getSessionId?: () => string | undefined,
): () => void {
	return bus.on(MEMORY_GROOM_SUGGESTED_TOPIC, (raw: unknown) => {
		if (getChildEventCaller(raw)) return;
		const bound = resolveBoundSession(getSessionId);
		if (!bound.allowed) return;
		const event = parseMemoryGroomEvent(raw, fallbackCwd);
		if (!event) return;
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
	const offGroom = bridgeMemoryGroomSuggested(bus, options.cwd, options.getSessionId);
	return () => {
		offTask();
		offGroom();
	};
}
