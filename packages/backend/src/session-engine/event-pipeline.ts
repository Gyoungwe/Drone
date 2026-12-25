import type { SessionEvent } from "@drone/shared";
import {
	detectSilentContextTruncation,
	estimateInputTokensFromChars,
	type SilentTruncationReport,
} from "../session/local-endpoint";

/** A named event processing stage and its failure semantics. */
export interface Stage<Event = unknown, Context = unknown> {
	name: string;
	failMode: "closed" | "open";
	run(event: Event, context: Context): Event | null;
}

export interface PipelineError<Event = unknown, Context = unknown> {
	stage: Stage<Event, Context>;
	error: unknown;
	event: Event;
	context: Context;
}

export interface EventPipelineOptions<Event = unknown, Context = unknown> {
	/** Receives failures from open stages. */
	onError?: (failure: PipelineError<Event, Context>) => void;
}

export interface EventPipeline<Event = unknown, Context = unknown> {
	readonly stages: readonly Stage<Event, Context>[];
	run(event: Event, context: Context): Event | null;
}

/** Build a reusable, ordered event pipeline. */
export function createEventPipeline<Event, Context = undefined>(
	stages: readonly Stage<Event, Context>[],
	options: EventPipelineOptions<Event, Context> = {},
): EventPipeline<Event, Context> {
	const orderedStages = [...stages];
	return {
		stages: orderedStages,
		run(event, context) {
			let current: Event | null = event;
			for (const stage of orderedStages) {
				if (current === null) return null;
				const input: Event = current;
				try {
					current = stage.run(input, context);
				} catch (error) {
					if (stage.failMode === "closed") return null;
					options.onError?.({ stage, error, event: input, context });
					// An open stage failed; preserve the last valid event and continue.
					current = input;
				}
			}
			return current;
		},
	};
}

/** Run stages once without retaining a pipeline object. */
export function runEventPipeline<Event, Context = undefined>(
	stages: readonly Stage<Event, Context>[],
	event: Event,
	context: Context,
	options?: EventPipelineOptions<Event, Context>,
): Event | null {
	return createEventPipeline(stages, options).run(event, context);
}

export interface SilentTruncationStageOptions<Context = string> {
	/** 直接提供发送前估算输入 token 数（优先于 estimateInputChars）。 */
	estimateInputTokens?: (context: Context, event: SessionEvent) => number | undefined;
	/** 提供发送前输入总字符数（内部按 Math.ceil(chars / 3.5) 估算输入 token）。 */
	estimateInputChars?: (context: Context, event: SessionEvent) => number | undefined;
	/** 检测到静默上下文截断时发射结构化告警。 */
	onTruncation: (context: Context, report: SilentTruncationReport) => void;
}

function nonNegativeFinite(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function extractAssistantUsageInput(event: SessionEvent): number | undefined {
	if (event.type !== "message_end") return undefined;
	const msg = event.message as unknown;
	if (!msg || typeof msg !== "object") return undefined;
	const rec = msg as Record<string, unknown>;
	if (rec.role !== "assistant") return undefined;
	const usage = rec.usage;
	if (!usage || typeof usage !== "object") return undefined;
	const u = usage as Record<string, unknown>;
	const input = nonNegativeFinite(u.input);
	const cacheRead = nonNegativeFinite(u.cacheRead);
	const cacheWrite = nonNegativeFinite(u.cacheWrite);
	if (input === undefined && cacheRead === undefined && cacheWrite === undefined) return undefined;
	return (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
}

/**
 * 在 assistant message_end 时检测静默上下文截断并触发显式告警，保持事件流透传。
 */
export function createSilentTruncationStage<Context = string>(
	options: SilentTruncationStageOptions<Context>,
): Stage<SessionEvent, Context> {
	return {
		name: "silent-truncation-guard",
		failMode: "open",
		run(event, context) {
			const reportedInput = extractAssistantUsageInput(event);
			if (reportedInput === undefined) return event;
			const directTokens = options.estimateInputTokens?.(context, event);
			const estimatedTokens =
				directTokens !== undefined
					? directTokens
					: estimateInputTokensFromChars(options.estimateInputChars?.(context, event) ?? 0);
			const report = detectSilentContextTruncation(estimatedTokens, reportedInput);
			if (report) options.onTruncation(context, report);
			return event;
		},
	};
}
