import type { DroneRuntime, SessionEvent } from "@drone/shared";
import { sanitizeProviderError } from "@drone/shared";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { runClock } from "../nsh-host/run-clock";
import { slimBulkyEvent, slimMessageUpdate } from "../session/event-slim";
import { bridgeHarnessEntry } from "../session/harness-entry-bridge";
import { estimateContextChars } from "../session/local-endpoint";
import type { ModelWaitMonitor } from "../session/model-wait";
import type { EventRateTracker } from "../session/rates";
import type { StreamGuard } from "../session/stream-guard";
import type { SessionTraces } from "../session/traces";
import { getAgentDir } from "../session-engine/engine";
import {
	createEventPipeline,
	createSilentTruncationStage,
	type Stage,
} from "../session-engine/event-pipeline";
import { globalToolManifest, type ToolManifest } from "../tools/manifest";

type EventHandler = (sessionId: string, event: SessionEvent) => void;

export interface SessionContextSnapshot {
	readonly model?: { readonly baseUrl?: string };
	readonly systemPrompt?: string;
	readonly messages?: readonly unknown[];
}

export interface SessionEventServiceDeps {
	runtime: DroneRuntime;
	projectDelivery?: (sessionId: string, event: SessionEvent) => SessionEvent | null;
	streamGuard: StreamGuard;
	eventRates: EventRateTracker;
	modelWait: ModelWaitMonitor;
	traces: SessionTraces;
	sessionTools: Map<string, ToolManifest>;
	hasSession?: (sessionId: string) => boolean;
	getSession?: (sessionId: string) => SessionContextSnapshot | undefined;
	abort: (sessionId: string) => Promise<void>;
	onAgentEnd?: (sessionId: string) => void;
	onAgentSettled?: (sessionId: string) => void;
	onSessionInfoChanged?: (sessionId: string) => void;
	log: {
		info: (message: string, ...args: unknown[]) => void;
		error: (message: string, ...args: unknown[]) => void;
	};
}

/** Owns the event publication pipeline and its cleanup-sensitive state. */
export class SessionEventService {
	private readonly handlers = new Set<EventHandler>();

	constructor(private readonly deps: SessionEventServiceDeps) {}

	emit(sessionId: string, input: SessionEvent): void {
		// Activity is host metadata; hidden provider deltas must still prevent a false silence timeout.
		this.deps.modelWait.inspect(sessionId, input, this.deps.getSession?.(sessionId)?.model?.baseUrl);
		const projected = this.deps.projectDelivery ? this.deps.projectDelivery(sessionId, input) : input;
		if (!projected) return;
		const observed = runClock(this.deps.eventRates).observe(sessionId, projected);
		if (observed.stale) return;
		const timing = observed.clock;
		let event = projected;
		if (event.type === "entry_appended") {
			bridgeHarnessEntry(sessionId, event, this.deps.traces, (sid, derived) => this.emit(sid, derived));
		}
		if (event.type === "auto_retry_start")
			event = {
				...event,
				errorMessage: sanitizeProviderError(event.errorMessage || ""),
			};
		this.deps.eventRates.tick(sessionId);
		if (event.type === "session_info_changed") {
			this.deps.onSessionInfoChanged?.(sessionId);
			this.deps.log.info("session renamed", sessionId, { name: event.name });
		}
		if (event.type === "message_update") event = slimMessageUpdate(event);
		if (event.type === "tool_execution_start" && !event.hostActivity) {
			const activity = (this.deps.sessionTools.get(sessionId) ?? globalToolManifest).activity(
				event.toolName,
				event.args,
			);
			if (activity)
				event = {
					...event,
					hostActivity: { text: activity.text, phase: activity.phase },
				};
		}
		event = slimBulkyEvent(event, getAgentDir());
		const stages: Stage<SessionEvent, string>[] = [
			{
				name: "stream-guard",
				failMode: "closed",
				run: (current, sid) => {
					const verdict = this.deps.streamGuard.inspect(sid, current);
					if (verdict === "pass") return current;
					if (verdict !== "suppress") {
						this.deps.log.error("stream guard tripped, aborting session", sid, {
							verdict,
						});
						void this.deps.abort(sid).catch(() => {});
						for (const handler of this.handlers) {
							try {
								handler(sid, { type: "stream_guard_tripped", verdict });
							} catch {
								/* isolated */
							}
						}
					}
					return null;
				},
			},
			{
				name: "trace",
				failMode: "open",
				run: (current, sid) => {
					if (
						![
							"subagent_mutex",
							"stream_guard_tripped",
							"model_wait",
							"subagent_run",
							"extension_notification",
							"extension_status",
						].includes(current.type)
					)
						this.deps.traces.record(sid, current as AgentSessionEvent);
					return current;
				},
			},
			{
				name: "fanout",
				failMode: "open",
				run: (current, sid) => {
					for (const handler of this.handlers) {
						try {
							handler(sid, timing ? { ...current, ...timing } : current);
						} catch {
							/* isolated */
						}
					}
					return current;
				},
			},
			createSilentTruncationStage<string>({
				estimateInputChars: (sid, current) => {
					const session = this.deps.getSession?.(sid);
					if (!session) return undefined;
					const exclude = current.type === "message_end" ? current.message : undefined;
					return estimateContextChars(session.systemPrompt, session.messages, exclude);
				},
				onTruncation: (sid, report) => {
					this.deps.log.info("silent context truncation detected", sid, report);
					for (const handler of this.handlers) {
						try {
							handler(sid, {
								type: "extension_notification",
								severity: "warning",
								message: report.message,
							});
						} catch {
							/* isolated */
						}
					}
				},
			}),
		];
		createEventPipeline(stages, {
			onError: ({ stage, error }) =>
				this.deps.log.error("event pipeline stage failed", sessionId, {
					stage: stage.name,
					error,
				}),
		}).run(event, sessionId);
		if (event.type === "agent_end" || event.type === "agent_settled") {
			this.deps.onAgentEnd?.(sessionId);
		}
		if (event.type === "agent_settled") {
			this.deps.onAgentSettled?.(sessionId);
		}
	}

	onEvent(handler: EventHandler): () => void {
		this.handlers.add(handler);
		return () => this.handlers.delete(handler);
	}
	clear(): void {
		this.handlers.clear();
	}
}

export type { EventHandler };
