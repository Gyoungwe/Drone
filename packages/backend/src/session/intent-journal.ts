import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { CausalContext, CausalEnvelope, ToolReplayPolicy } from "@drone/shared";
import { childCausalEnvelope } from "@drone/shared/causality";

/**
 * 工具意图日志（借鉴 Pi Durable 的 “effect sandwich”）。
 *
 * 在工具真正执行之前，把“开始执行”这一意图同步写入并 fsync 到会话的
 * 侧车文件 `drone/traces/<项目>/<session>.intents.jsonl`（不放进 Pi 的 sessions/，T762）；执行结束再追加一条 end 记录。进程在中途被杀时，
 * 下一个进程能据此知道哪些工具调用“已开始、未拿到结果”，再按重放策略处理。
 *
 * 不改写 pi 自己的会话 JSONL：侧车文件可以随时删除，旧会话没有侧车也照常打开。
 */
export const INTENT_JOURNAL_VERSION = 1 as const;
/** safe 工具保留原始参数用于重跑；超出上限只留哈希。 */
const MAX_ARGS_BYTES = 16 * 1024;

export interface ToolStartRecord {
	v: typeof INTENT_JOURNAL_VERSION;
	kind: "start";
	toolCallId: string;
	toolName: string;
	argsHash: string;
	replay: ToolReplayPolicy;
	/** 仅 safe 工具且大小在上限内时保存，用于重开后原样重跑 */
	args?: unknown;
	ts: number;
	lineage?: CausalEnvelope;
}

export interface ToolEndRecord {
	v: typeof INTENT_JOURNAL_VERSION;
	kind: "end";
	toolCallId: string;
	isError: boolean;
	ts: number;
	lineage?: CausalEnvelope;
}

export interface ToolOutputRecord {
	v: typeof INTENT_JOURNAL_VERSION;
	kind: "output";
	toolCallId: string;
	/** 截至此刻的累计部分输出（尾部截断） */
	text: string;
	ts: number;
	lineage?: CausalEnvelope;
}

export type IntentRecord = ToolStartRecord | ToolEndRecord | ToolOutputRecord;

/**
 * Drone's session sidecars (trace and intent journals) for `<agentDir>/sessions[-subagents]/<project>`:
 * `<agentDir>/drone/traces/<project>`, so Pi's `sessions/` holds only Pi sessions (T762). Kept here,
 * import-free, because crash-recovery children load this module on its own.
 */
export const sessionSidecarDir = (sessionDir: string) =>
	join(dirname(dirname(sessionDir)), "drone", "traces", basename(sessionDir));

export function intentJournalPath(sessionFile: string): string {
	return join(sessionSidecarDir(dirname(sessionFile)), `${basename(sessionFile)}.intents.jsonl`);
}

/** 稳定序列化（键排序）后取 sha256，参数顺序不同但内容相同的调用得到同一哈希。 */
export function hashArgs(args: unknown): string {
	return createHash("sha256").update(stableStringify(args)).digest("hex").slice(0, 32);
}

export function stableStringify(value: unknown): string {
	if (value === undefined) return "null";
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, v]) => v !== undefined && typeof v !== "function")
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}

export class ToolIntentJournal {
	readonly path: string;
	private readonly now: () => number;
	private readonly causality?:
		| CausalContext
		| CausalEnvelope
		| (() => CausalContext | CausalEnvelope | undefined);
	private readonly lastLineage = new Map<string, CausalEnvelope>();

	// 不用参数属性：保持可被 node --experimental-strip-types 直接加载（崩溃注入测试）。
	constructor(
		path: string,
		now: () => number = Date.now,
		causality?: CausalContext | CausalEnvelope | (() => CausalContext | CausalEnvelope | undefined),
	) {
		this.path = path;
		this.now = now;
		this.causality = causality;
	}

	private lineage(toolCallId: string, parent?: CausalEnvelope): CausalEnvelope | undefined {
		const context = typeof this.causality === "function" ? this.causality() : this.causality;
		const lineage = childCausalEnvelope(parent ?? context, {
			eventId: `event:${randomUUID()}`,
			runAttemptId: context?.runAttemptId ?? parent?.runAttemptId,
		});
		if (!lineage) return undefined;
		this.lastLineage.set(toolCallId, lineage);
		return lineage;
	}

	/** 同步追加并 fsync：返回时记录已落盘，之后工具才会执行。 */
	private append(record: IntentRecord, sync: boolean): void {
		mkdirSync(dirname(this.path), { recursive: true });
		const fd = openSync(this.path, "a");
		try {
			writeSync(fd, `${JSON.stringify(record)}\n`);
			if (sync) fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	}

	start(input: {
		toolCallId: string;
		toolName: string;
		args: unknown;
		replay: ToolReplayPolicy;
	}): ToolStartRecord {
		const record: ToolStartRecord = {
			v: INTENT_JOURNAL_VERSION,
			kind: "start",
			toolCallId: input.toolCallId,
			toolName: input.toolName,
			argsHash: hashArgs(input.args),
			replay: input.replay,
			ts: this.now(),
		};
		const lineage = this.lineage(input.toolCallId);
		if (lineage) record.lineage = lineage;
		if (input.replay === "safe") {
			const raw = stableStringify(input.args);
			if (Buffer.byteLength(raw) <= MAX_ARGS_BYTES) record.args = input.args;
		}
		this.append(record, true);
		return record;
	}

	end(toolCallId: string, isError: boolean): void {
		const lineage = this.lineage(toolCallId, this.lastLineage.get(toolCallId));
		this.append(
			{
				v: INTENT_JOURNAL_VERSION,
				kind: "end",
				toolCallId,
				isError,
				ts: this.now(),
				...(lineage ? { lineage } : {}),
			},
			false,
		);
	}

	output(toolCallId: string, text: string): void {
		const lineage = this.lineage(toolCallId, this.lastLineage.get(toolCallId));
		this.append(
			{
				v: INTENT_JOURNAL_VERSION,
				kind: "output",
				toolCallId,
				text,
				ts: this.now(),
				...(lineage ? { lineage } : {}),
			},
			true,
		);
	}
}

/** 读取侧车文件；容忍被截断的最后一行（崩溃时可能只写了一半）。 */
export function readIntentRecords(path: string): IntentRecord[] {
	if (!existsSync(path)) return [];
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return [];
	}
	const records: IntentRecord[] = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as IntentRecord;
			if (parsed?.v === INTENT_JOURNAL_VERSION && typeof parsed.toolCallId === "string") records.push(parsed);
		} catch {
			// torn tail
		}
	}
	return records;
}

export interface StartedTool {
	start: ToolStartRecord;
	ended: boolean;
	/** 最近一次刷盘的部分输出 */
	partialOutput?: string;
}

/** 按 toolCallId 汇总：每个已开始的调用、是否收到 end、最后一次部分输出。 */
export function summarizeIntents(records: IntentRecord[]): Map<string, StartedTool> {
	const calls = new Map<string, StartedTool>();
	for (const record of records) {
		if (record.kind === "start") calls.set(record.toolCallId, { start: record, ended: false });
		const call = calls.get(record.toolCallId);
		if (!call) continue;
		if (record.kind === "end") call.ended = true;
		if (record.kind === "output") call.partialOutput = record.text;
	}
	return calls;
}

interface ToolEventLike {
	type: string;
	toolCallId?: string;
	toolName?: string;
	args?: unknown;
	isError?: boolean;
	partialResult?: unknown;
}

/** 部分输出刷盘的默认节流间隔与保留上限（尾部）。 */
export const PARTIAL_OUTPUT_INTERVAL_MS = 2000;
export const PARTIAL_OUTPUT_MAX_CHARS = 16 * 1024;

/** 从 tool_execution_update 的 partialResult 提取累计文本（pi 的 bash 等工具每次给出截至此刻的输出）。 */
export function partialText(partialResult: unknown): string {
	const content = (partialResult as { content?: unknown } | null)?.content;
	if (!Array.isArray(content)) return typeof partialResult === "string" ? partialResult : "";
	return content
		.map((block) =>
			block && typeof block === "object" && (block as { type?: string }).type === "text"
				? String((block as { text?: unknown }).text ?? "")
				: "",
		)
		.join("");
}

export interface IntentObserverOptions {
	onError?: (error: unknown) => void;
	/** 同一调用两次刷盘的最小间隔（Pi Durable 默认 100ms；桌面端用 2s 降低写盘量） */
	outputIntervalMs?: number;
	now?: () => number;
}

/**
 * 会话事件观察器：tool_execution_start 在 pi 的 agent loop 里先于参数准备与执行被 await 发出，
 * 所以在这里同步落盘即可保证“意图先于效果”。长时间运行的工具，其 tool_execution_update
 * 的部分输出按节流间隔刷盘，崩溃后在恢复结果里呈现。写盘失败不能打断会话，只报告。
 */
export function createIntentObserver(
	journal: ToolIntentJournal,
	replayPolicy: (toolName: string) => ToolReplayPolicy,
	options: IntentObserverOptions | ((error: unknown) => void) = {},
): (event: ToolEventLike) => void {
	const opts = typeof options === "function" ? { onError: options } : options;
	const onError = opts.onError ?? (() => {});
	const interval = opts.outputIntervalMs ?? PARTIAL_OUTPUT_INTERVAL_MS;
	const now = opts.now ?? Date.now;
	const lastFlush = new Map<string, { at: number; text: string }>();
	return (event) => {
		try {
			if (event.type === "tool_execution_start" && event.toolCallId && event.toolName)
				journal.start({
					toolCallId: event.toolCallId,
					toolName: event.toolName,
					args: event.args,
					replay: replayPolicy(event.toolName),
				});
			else if (event.type === "tool_execution_update" && event.toolCallId) {
				const text = partialText(event.partialResult).slice(-PARTIAL_OUTPUT_MAX_CHARS);
				const previous = lastFlush.get(event.toolCallId);
				const at = now();
				if (!text || previous?.text === text) return;
				if (previous && at - previous.at < interval) return;
				journal.output(event.toolCallId, text);
				lastFlush.set(event.toolCallId, { at, text });
			} else if (event.type === "tool_execution_end" && event.toolCallId) {
				lastFlush.delete(event.toolCallId);
				journal.end(event.toolCallId, event.isError === true);
			}
		} catch (error) {
			onError(error);
		}
	};
}
