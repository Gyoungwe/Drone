import {
	type ExtensionNotificationEvent,
	type ModelWaitEvent,
	type SessionEvent,
	sanitizeProviderError,
} from "@drone/shared";
import { isLocalInferenceEndpoint } from "./local-endpoint";

export const CLOUD_MODEL_WAIT_WARNING_MS = 60_000;
export const CLOUD_MODEL_WAIT_TIMEOUT_MS = 300_000;
export const LOCAL_MODEL_WAIT_WARNING_MS = 120_000;
export const LOCAL_MODEL_WAIT_TIMEOUT_MS = 1_200_000;
export const LOCAL_MODEL_PREFILL_HINT = "本地模型正在 Prefill，请耐心等待";

export interface ModelWaitMonitorOptions {
	resolveBaseUrl?: (sessionId: string) => string | undefined;
	onLocalHint?: (sessionId: string, message: string) => void;
}

interface Waiting {
	lastActivityAt: number;
	warned: boolean;
	isLocal: boolean;
	warningMs: number;
	timeoutMs: number;
	timer: ReturnType<typeof setTimeout>;
}

/** Watches provider silence, before publication hides deltas. Tool/approval/retry time is excluded. */
export class ModelWaitMonitor {
	private readonly sessions = new Map<string, Waiting>();
	constructor(
		private readonly notify: (sessionId: string, event: ModelWaitEvent | ExtensionNotificationEvent) => void,
		private readonly abort: (sessionId: string) => Promise<void>,
		private readonly options: ModelWaitMonitorOptions = {},
	) {}

	inspect(sessionId: string, event: SessionEvent, baseUrl?: string): void {
		if (
			event.type === "turn_start" ||
			(event.type === "message_start" && event.message.role === "assistant") ||
			(event.type === "message_update" && this.sessions.has(sessionId))
		) {
			this.cleanup(sessionId);
			const resolvedBaseUrl = baseUrl ?? this.options.resolveBaseUrl?.(sessionId);
			const isLocal = isLocalInferenceEndpoint(resolvedBaseUrl);
			const warningMs = isLocal ? LOCAL_MODEL_WAIT_WARNING_MS : CLOUD_MODEL_WAIT_WARNING_MS;
			const timeoutMs = isLocal ? LOCAL_MODEL_WAIT_TIMEOUT_MS : CLOUD_MODEL_WAIT_TIMEOUT_MS;
			const state: Waiting = {
				lastActivityAt: Date.now(),
				warned: false,
				isLocal,
				warningMs,
				timeoutMs,
				timer: setTimeout(() => this.warn(sessionId, state), warningMs),
			};
			state.timer.unref?.();
			this.sessions.set(sessionId, state);
		} else if (
			(event.type === "message_end" && event.message.role === "assistant") ||
			event.type === "turn_end" ||
			event.type === "tool_execution_start" ||
			event.type === "compaction_start" ||
			event.type === "auto_retry_start" ||
			event.type === "agent_end" ||
			event.type === "agent_settled"
		)
			this.cleanup(sessionId);
	}

	private warn(sessionId: string, state: Waiting): void {
		if (this.sessions.get(sessionId) !== state) return;
		state.warned = true;
		state.timer = setTimeout(() => {
			if (this.sessions.get(sessionId) !== state) return;
			this.sessions.delete(sessionId);
			this.notify(sessionId, {
				type: "model_wait",
				status: "stopping",
				lastActivityAt: state.lastActivityAt,
				timeoutMs: state.timeoutMs,
			});
			void this.abort(sessionId).then(
				() =>
					this.notify(sessionId, {
						type: "model_wait",
						status: "timed-out",
						lastActivityAt: state.lastActivityAt,
						timeoutMs: state.timeoutMs,
					}),
				(cause: unknown) =>
					this.notify(sessionId, {
						type: "model_wait",
						status: "stop-failed",
						lastActivityAt: state.lastActivityAt,
						timeoutMs: state.timeoutMs,
						errorMessage: sanitizeProviderError(cause instanceof Error ? cause.message : String(cause)),
					}),
			);
		}, state.timeoutMs - state.warningMs);
		state.timer.unref?.();
		this.notify(sessionId, {
			type: "model_wait",
			status: "waiting",
			lastActivityAt: state.lastActivityAt,
			timeoutMs: state.timeoutMs,
		});
		if (state.isLocal) {
			if (this.options.onLocalHint) this.options.onLocalHint(sessionId, LOCAL_MODEL_PREFILL_HINT);
			else
				this.notify(sessionId, {
					type: "extension_notification",
					severity: "info",
					message: LOCAL_MODEL_PREFILL_HINT,
				});
		}
	}

	cleanup(sessionId: string): void {
		const state = this.sessions.get(sessionId);
		if (!state) return;
		clearTimeout(state.timer);
		this.sessions.delete(sessionId);
		if (state.warned)
			this.notify(sessionId, {
				type: "model_wait",
				status: "resumed",
				lastActivityAt: state.lastActivityAt,
				timeoutMs: state.timeoutMs,
			});
	}

	dispose(): void {
		for (const sessionId of this.sessions.keys()) this.cleanup(sessionId);
	}
}
