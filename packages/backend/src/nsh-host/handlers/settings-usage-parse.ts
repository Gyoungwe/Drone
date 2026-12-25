import { basename } from "node:path";
import type * as T from "../types";
import { extractCommandsFromToolCall } from "./settings-usage-commands";

export const TURN_TIMING_CUSTOM_TYPE = "drone:turn_timing";
export const MAX_MODEL_TURN_MS = 10 * 60 * 1000;

export type MutableTokenCounts = { -readonly [K in keyof T.UsageTokenTotals]: T.UsageTokenTotals[K] };
export type MutableModelCounts = MutableTokenCounts & { lastUsedAt: string };

export interface ParsedDaySlice {
	tokens: MutableTokenCounts;
	reasoningTokens: number;
	systemChars: number;
	userChars: number;
	toolChars: number;
	turns: number;
	priced: boolean;
	toolCalls: number;
	toolExecMs: number;
	toolErrors: number;
	modelTotalMs: number;
	otherMs: number;
	granularCount: number;
	firstTokenMs: number;
	thinkingMs: number;
	toolArgsMs: number;
	outputMs: number;
	models: Map<string, MutableModelCounts>;
	tools: Map<string, { count: number; lastUsedAt: string }>;
	commands: Map<string, number>;
}

export interface ParsedSessionFile {
	sessionId: string;
	cwd: string;
	days: Map<string, ParsedDaySlice>;
}

export const roundUsd = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;
export const emptyTokenTotals = (): MutableTokenCounts => ({
	totalTokens: 0,
	inputTokens: 0,
	outputTokens: 0,
	cacheReadTokens: 0,
	requests: 0,
	costUsd: 0,
});

export function emptyDaySlice(): ParsedDaySlice {
	return {
		tokens: emptyTokenTotals(),
		reasoningTokens: 0,
		systemChars: 0,
		userChars: 0,
		toolChars: 0,
		turns: 0,
		priced: false,
		toolCalls: 0,
		toolExecMs: 0,
		toolErrors: 0,
		modelTotalMs: 0,
		otherMs: 0,
		granularCount: 0,
		firstTokenMs: 0,
		thinkingMs: 0,
		toolArgsMs: 0,
		outputMs: 0,
		models: new Map(),
		tools: new Map(),
		commands: new Map(),
	};
}

export function addTokenCounts(dst: MutableTokenCounts, src: Readonly<MutableTokenCounts>): void {
	dst.requests += src.requests;
	dst.totalTokens += src.totalTokens;
	dst.inputTokens += src.inputTokens;
	dst.outputTokens += src.outputTokens;
	dst.cacheReadTokens += src.cacheReadTokens;
	dst.costUsd += src.costUsd;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
	Boolean(v) && typeof v === "object" && !Array.isArray(v);
const nonNegInt = (v: unknown): number =>
	typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
const nonNegNum = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const trimStr = (v: unknown): string | undefined =>
	typeof v === "string" && v.trim() ? v.trim() : undefined;

function parseTimestamp(raw: unknown): Date | undefined {
	if ((typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) && (typeof raw !== "string" || !raw))
		return undefined;
	const d = new Date(raw);
	const year = d.getUTCFullYear();
	return Number.isNaN(d.getTime()) || year < 1970 || year > 9999 ? undefined : d;
}

function measureContentChars(content: unknown): number {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let total = 0;
	for (const block of content) {
		if (typeof block === "string") total += block.length;
		else if (isObj(block)) {
			if (typeof block.text === "string") total += block.text.length;
			if (typeof block.thinking === "string") total += block.thinking.length;
			if (typeof block.name === "string") total += block.name.length;
			if (block.arguments !== undefined) {
				try {
					total += JSON.stringify(block.arguments).length;
				} catch {
					// Ignore non-serializable tool arguments.
				}
			}
		}
	}
	return total;
}

function extractModelKey(rec: Record<string, unknown>, msg: Record<string, unknown>): string {
	const provider = trimStr(msg.provider) ?? trimStr(rec.provider);
	const model = trimStr(msg.model) ?? trimStr(rec.model) ?? trimStr(rec.modelId);
	if (!model) return "unknown";
	return provider && !model.startsWith(`${provider}/`) ? `${provider}/${model}` : model;
}

function recordAssistantLine(
	slice: ParsedDaySlice,
	parsed: Record<string, unknown>,
	msg: Record<string, unknown>,
	iso: string,
	dtMs: number,
	lastEventMs: number | undefined,
): void {
	if (Array.isArray(msg.content)) {
		for (const block of msg.content) {
			if (!isObj(block) || (block.type !== "toolCall" && block.type !== "tool_use")) continue;
			const toolName = trimStr(block.name) ?? "";
			slice.toolChars += measureContentChars([block]);
			for (const cmd of extractCommandsFromToolCall(toolName, block.arguments ?? block.input)) {
				slice.commands.set(cmd, (slice.commands.get(cmd) ?? 0) + 1);
			}
		}
	}
	if (!isObj(msg.usage)) return;
	const u = msg.usage;
	const inputTokens = nonNegInt(u.input);
	const outputTokens = nonNegInt(u.output);
	const cacheReadTokens = nonNegInt(u.cacheRead);
	const cacheWrite = nonNegInt(u.cacheWrite);
	const reasoning = nonNegInt(u.reasoning ?? u.reasoningTokens);
	const rawTotal = nonNegInt(u.totalTokens);
	const totalTokens = rawTotal > 0 ? rawTotal : inputTokens + outputTokens + cacheReadTokens + cacheWrite;
	const costUsd =
		typeof u.cost === "number" ? nonNegNum(u.cost) : isObj(u.cost) ? nonNegNum(u.cost.total) : 0;
	if (totalTokens === 0 && costUsd === 0) return;

	const counts: MutableTokenCounts = {
		requests: 1,
		totalTokens,
		inputTokens,
		outputTokens,
		cacheReadTokens,
		costUsd,
	};
	addTokenCounts(slice.tokens, counts);
	slice.reasoningTokens += reasoning;
	if (costUsd > 0) slice.priced = true;
	if (lastEventMs !== undefined && dtMs > lastEventMs) {
		slice.modelTotalMs += Math.min(dtMs - lastEventMs, MAX_MODEL_TURN_MS);
	}
	const modelKey = extractModelKey(parsed, msg);
	const existing = slice.models.get(modelKey);
	if (existing) {
		addTokenCounts(existing, counts);
		if (iso > existing.lastUsedAt) existing.lastUsedAt = iso;
	} else {
		slice.models.set(modelKey, { ...counts, lastUsedAt: iso });
	}
}

function recordToolResultLine(
	slice: ParsedDaySlice,
	parsed: Record<string, unknown>,
	msg: Record<string, unknown>,
	iso: string,
): void {
	slice.toolCalls += 1;
	const detailDuration = isObj(msg.details) ? msg.details.durationMs : undefined;
	slice.toolExecMs += nonNegInt(msg.durationMs ?? detailDuration ?? parsed.durationMs);
	if (msg.isError === true) slice.toolErrors += 1;
	slice.toolChars += measureContentChars(msg.content);
	const toolName = trimStr(msg.toolName ?? parsed.toolName);
	if (!toolName) return;
	const prev = slice.tools.get(toolName);
	slice.tools.set(toolName, {
		count: (prev?.count ?? 0) + 1,
		lastUsedAt: prev && prev.lastUsedAt > iso ? prev.lastUsedAt : iso,
	});
}

function recordTurnTiming(
	getSlice: (day: string) => ParsedDaySlice,
	parsed: Record<string, unknown>,
	fallbackMs: number,
): void {
	if (!isObj(parsed.data)) return;
	const d = parsed.data;
	const dt = parseTimestamp(d.ts) ?? parseTimestamp(parsed.timestamp) ?? parseTimestamp(fallbackMs);
	if (!dt) return;
	const firstTokenMs = Math.min(nonNegInt(d.firstTokenMs), MAX_MODEL_TURN_MS);
	const thinkingMs = Math.min(nonNegInt(d.thinkingMs), MAX_MODEL_TURN_MS);
	const toolArgsMs = Math.min(nonNegInt(d.toolArgsMs), MAX_MODEL_TURN_MS);
	const outputMs = Math.min(nonNegInt(d.outputMs), MAX_MODEL_TURN_MS);
	if (firstTokenMs + thinkingMs + toolArgsMs + outputMs <= 0) return;
	const slice = getSlice(dt.toISOString().slice(0, 10));
	slice.granularCount += 1;
	slice.firstTokenMs += firstTokenMs;
	slice.thinkingMs += thinkingMs;
	slice.toolArgsMs += toolArgsMs;
	slice.outputMs += outputMs;
}

export function parseSessionFileDetail(
	content: string,
	fallbackMs: number,
	filePath: string,
	state?: { lastEventMs?: number },
): ParsedSessionFile {
	const days = new Map<string, ParsedDaySlice>();
	let sessionId = basename(filePath, ".jsonl");
	let cwd = "";
	let lastEventMs: number | undefined = state?.lastEventMs;
	const getSlice = (day: string): ParsedDaySlice => {
		let s = days.get(day);
		if (!s) {
			s = emptyDaySlice();
			days.set(day, s);
		}
		return s;
	};
	for (const rawLine of content.split("\n")) {
		const trimmed = rawLine.trim();
		if (!trimmed.startsWith("{")) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			continue;
		}
		if (!isObj(parsed)) continue;
		if (parsed.type === "session") {
			sessionId = trimStr(parsed.id) ?? sessionId;
			cwd = trimStr(parsed.cwd) ?? cwd;
			continue;
		}
		if (parsed.type === "custom" && parsed.customType === TURN_TIMING_CUSTOM_TYPE) {
			recordTurnTiming(getSlice, parsed, fallbackMs);
			continue;
		}
		const msg = parsed.type === "message" && isObj(parsed.message) ? parsed.message : parsed;
		const dt =
			parseTimestamp(parsed.timestamp) ??
			parseTimestamp(msg.timestamp) ??
			parseTimestamp(fallbackMs) ??
			new Date(0);
		const iso = dt.toISOString();
		const day = iso.slice(0, 10);
		const dtMs = dt.getTime();
		if (msg.role === "system") getSlice(day).systemChars += measureContentChars(msg.content);
		else if (msg.role === "user") {
			const slice = getSlice(day);
			slice.turns += 1;
			slice.userChars += measureContentChars(msg.content);
			lastEventMs = dtMs;
		} else if (msg.role === "toolResult" || msg.role === "tool") {
			recordToolResultLine(getSlice(day), parsed, msg, iso);
			lastEventMs = dtMs;
		} else if (msg.role === "assistant") {
			recordAssistantLine(getSlice(day), parsed, msg, iso, dtMs, lastEventMs);
			lastEventMs = dtMs;
		}
	}
	if (state) state.lastEventMs = lastEventMs;
	return { sessionId, cwd, days };
}
