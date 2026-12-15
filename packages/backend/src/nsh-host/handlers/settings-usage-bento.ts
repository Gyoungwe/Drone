import { basename } from "node:path";
import type * as T from "../types";
import {
	addTokenCounts,
	emptyDaySlice,
	type ParsedDaySlice,
	type ParsedSessionFile,
	roundUsd,
} from "./settings-usage-parse";

const MAX_RANK_ITEMS = 8;
const MAX_MODELS = 30;
const DAY_MS = 86_400_000;

export interface DailyTokenStats {
	tokens: number;
	requests: number;
	costUsd: number;
	sessions: number;
	toolCalls: number;
}

export interface AggregateBentoOptions {
	readonly now: Date;
	readonly range: T.UsageStatsRange;
	readonly selectedDate: string | null;
	readonly heatmapDays: number;
	readonly archivedIds: ReadonlySet<string>;
	readonly projectNamesByCwd: ReadonlyMap<string, string>;
}

export interface BentoUsageAggregation {
	readonly range: T.UsageStatsRange;
	readonly selectedDate: string | null;
	readonly daily: Record<string, DailyTokenStats>;
	readonly totals: T.UsageTokenTotals;
	readonly models: readonly T.UsageModelItem[];
	readonly sessions: T.UsageSessionsOverview;
	readonly toolsSummary: T.UsageToolsSummary;
	readonly tokenBreakdown: T.UsageTokenBreakdown;
	readonly timing: T.UsageTimingBreakdown;
	readonly projectRankings: readonly T.UsageProjectRankItem[];
	readonly toolCounts: ReadonlyMap<string, { count: number; lastUsedAt: string }>;
	readonly commandRankings: readonly T.UsageCommandRankItem[];
}

function computeTokenBreakdown(acc: ParsedDaySlice): T.UsageTokenBreakdown {
	const totalTokens = acc.tokens.totalTokens;
	const outputTokens = acc.tokens.outputTokens;
	const modelThinking = Math.min(acc.reasoningTokens, totalTokens);
	const modelReply = Math.min(
		Math.max(0, outputTokens - Math.min(acc.reasoningTokens, outputTokens)),
		totalTokens - modelThinking,
	);
	const inputPool = Math.max(0, totalTokens - modelThinking - modelReply);
	const charSum = acc.systemChars + acc.userChars + acc.toolChars;
	let toolCallsAndResults = 0;
	let systemAndTools = 0;
	let userAndContext = inputPool;
	if (inputPool > 0 && charSum > 0) {
		toolCallsAndResults = Math.round((inputPool * acc.toolChars) / charSum);
		systemAndTools = Math.round((inputPool * acc.systemChars) / charSum);
		userAndContext = Math.max(0, inputPool - toolCallsAndResults - systemAndTools);
		const diff = inputPool - (toolCallsAndResults + systemAndTools + userAndContext);
		if (diff !== 0) {
			if (toolCallsAndResults >= systemAndTools && toolCallsAndResults >= userAndContext)
				toolCallsAndResults += diff;
			else if (systemAndTools >= userAndContext) systemAndTools += diff;
			else userAndContext += diff;
		}
	}
	return {
		estimatedBreakdown: true,
		totalTokens,
		toolCallsAndResults,
		modelThinking,
		systemAndTools,
		userAndContext,
		modelReply,
	};
}

function computeTimingBreakdown(acc: ParsedDaySlice): T.UsageTimingBreakdown {
	const granular = acc.granularCount > 0;
	const granularSum = acc.firstTokenMs + acc.thinkingMs + acc.toolArgsMs + acc.outputMs;
	const effectiveModelMs = granular ? Math.max(acc.modelTotalMs, granularSum) : acc.modelTotalMs;
	const otherMs = granular ? acc.otherMs + Math.max(0, effectiveModelMs - granularSum) : acc.otherMs;
	const activeDurationMs = granular
		? granularSum + acc.toolExecMs + otherMs
		: acc.modelTotalMs + acc.toolExecMs + acc.otherMs;
	const avgOutputTokPerSec =
		effectiveModelMs > 0 && acc.tokens.outputTokens > 0
			? Math.round((acc.tokens.outputTokens / (effectiveModelMs / 1000)) * 10) / 10
			: 0;
	if (!granular) {
		return {
			granular: false,
			activeDurationMs,
			modelRequests: acc.tokens.requests,
			modelTotalMs: acc.modelTotalMs,
			toolExecMs: acc.toolExecMs,
			otherMs: acc.otherMs,
			avgOutputTokPerSec,
		};
	}
	return {
		granular: true,
		activeDurationMs,
		modelRequests: acc.tokens.requests,
		modelTotalMs: effectiveModelMs,
		toolExecMs: acc.toolExecMs,
		otherMs,
		avgOutputTokPerSec,
		firstTokenMs: acc.firstTokenMs,
		thinkingMs: acc.thinkingMs,
		toolArgsMs: acc.toolArgsMs,
		outputMs: acc.outputMs,
	};
}

function mergeSliceInto(acc: ParsedDaySlice, slice: ParsedDaySlice): void {
	addTokenCounts(acc.tokens, slice.tokens);
	acc.reasoningTokens += slice.reasoningTokens;
	acc.systemChars += slice.systemChars;
	acc.userChars += slice.userChars;
	acc.toolChars += slice.toolChars;
	acc.turns += slice.turns;
	acc.toolCalls += slice.toolCalls;
	acc.toolExecMs += slice.toolExecMs;
	acc.toolErrors += slice.toolErrors;
	acc.modelTotalMs += slice.modelTotalMs;
	acc.otherMs += slice.otherMs;
	acc.granularCount += slice.granularCount;
	acc.firstTokenMs += slice.firstTokenMs;
	acc.thinkingMs += slice.thinkingMs;
	acc.toolArgsMs += slice.toolArgsMs;
	acc.outputMs += slice.outputMs;
	for (const [key, m] of slice.models) {
		const agg = acc.models.get(key);
		if (agg) {
			addTokenCounts(agg, m);
			if (m.lastUsedAt > agg.lastUsedAt) agg.lastUsedAt = m.lastUsedAt;
		} else {
			acc.models.set(key, { ...m });
		}
	}
	for (const [tool, rec] of slice.tools) {
		const prev = acc.tools.get(tool);
		acc.tools.set(tool, {
			count: (prev?.count ?? 0) + rec.count,
			lastUsedAt: prev && prev.lastUsedAt > rec.lastUsedAt ? prev.lastUsedAt : rec.lastUsedAt,
		});
	}
	for (const [cmd, cnt] of slice.commands) {
		acc.commands.set(cmd, (acc.commands.get(cmd) ?? 0) + cnt);
	}
}

function resolveDayFilter(options: AggregateBentoOptions) {
	const endMs = Date.UTC(options.now.getUTCFullYear(), options.now.getUTCMonth(), options.now.getUTCDate());
	const heatmapStart = new Date(endMs - (options.heatmapDays - 1) * DAY_MS).toISOString().slice(0, 10);
	const windowEnd = new Date(endMs).toISOString().slice(0, 10);
	const filterStart = options.selectedDate
		? options.selectedDate
		: options.range === "7d"
			? new Date(endMs - 6 * DAY_MS).toISOString().slice(0, 10)
			: options.range === "30d"
				? new Date(endMs - 29 * DAY_MS).toISOString().slice(0, 10)
				: null;
	const inFilter = (day: string): boolean =>
		options.selectedDate
			? day === options.selectedDate
			: !filterStart || (day >= filterStart && day <= windowEnd);
	return { heatmapStart, windowEnd, inFilter };
}

function recordProjectUsage(
	projectMap: Map<string, { name: string; sessions: Set<string>; tokens: number }>,
	cwd: string,
	sessionId: string,
	fileTokens: number,
	projectNamesByCwd: ReadonlyMap<string, string>,
): void {
	const trimmed = cwd.trim();
	if (!trimmed) return;
	const key = trimmed.replace(/[/\\]+$/, "") || trimmed;
	const lastSep = Math.max(key.lastIndexOf("/"), key.lastIndexOf("\\"));
	const fallbackName = (lastSep >= 0 ? key.slice(lastSep + 1) : key) || basename(key) || key;
	const name = projectNamesByCwd.get(key) ?? fallbackName;
	const proj = projectMap.get(key) ?? { name, sessions: new Set<string>(), tokens: 0 };
	proj.sessions.add(sessionId);
	proj.tokens += fileTokens;
	projectMap.set(key, proj);
}

export function aggregateBentoUsage(
	files: readonly ParsedSessionFile[],
	options: AggregateBentoOptions,
): BentoUsageAggregation {
	const { heatmapStart, windowEnd, inFilter } = resolveDayFilter(options);
	const dailyMap = new Map<string, DailyTokenStats>();
	const projectMap = new Map<string, { name: string; sessions: Set<string>; tokens: number }>();
	const acc = emptyDaySlice();
	let totalSessions = 0;
	let archivedSessions = 0;
	let pricedSessions = 0;

	for (const file of files) {
		let fileMatched = false;
		let filePriced = false;
		let fileTokens = 0;
		for (const [day, slice] of file.days) {
			if (day >= heatmapStart && day <= windowEnd) {
				const d = dailyMap.get(day) ?? { tokens: 0, requests: 0, costUsd: 0, sessions: 0, toolCalls: 0 };
				d.tokens += slice.tokens.totalTokens;
				d.requests += slice.tokens.requests;
				d.costUsd += slice.tokens.costUsd;
				d.sessions += 1;
				d.toolCalls += slice.toolCalls;
				dailyMap.set(day, d);
			}
			if (!inFilter(day)) continue;
			fileMatched = true;
			if (slice.priced) filePriced = true;
			fileTokens += slice.tokens.totalTokens;
			mergeSliceInto(acc, slice);
		}
		if (!fileMatched) continue;
		totalSessions += 1;
		if (options.archivedIds.has(file.sessionId)) archivedSessions += 1;
		if (filePriced) pricedSessions += 1;
		if (file.cwd) {
			recordProjectUsage(projectMap, file.cwd, file.sessionId, fileTokens, options.projectNamesByCwd);
		}
	}

	const daily: Record<string, DailyTokenStats> = {};
	for (const [day, d] of dailyMap) daily[day] = { ...d, costUsd: roundUsd(d.costUsd) };
	return {
		range: options.range,
		selectedDate: options.selectedDate,
		daily,
		totals: { ...acc.tokens, costUsd: roundUsd(acc.tokens.costUsd) },
		models: Array.from(acc.models.entries())
			.map(([key, m]) => ({ key, ...m, costUsd: roundUsd(m.costUsd) }))
			.sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests || a.key.localeCompare(b.key))
			.slice(0, MAX_MODELS),
		sessions: { total: totalSessions, archived: archivedSessions, turns: acc.turns, pricedSessions },
		toolsSummary: { calls: acc.toolCalls, execDurationMs: acc.toolExecMs, errors: acc.toolErrors },
		tokenBreakdown: computeTokenBreakdown(acc),
		timing: computeTimingBreakdown(acc),
		projectRankings: Array.from(projectMap.entries())
			.map(([key, p]) => ({ key, name: p.name, sessions: p.sessions.size, tokens: p.tokens }))
			.sort((a, b) => b.tokens - a.tokens || b.sessions - a.sessions || a.name.localeCompare(b.name))
			.slice(0, MAX_RANK_ITEMS),
		toolCounts: acc.tools,
		commandRankings: Array.from(acc.commands.entries())
			.map(([name, count]) => ({ name, count }))
			.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
			.slice(0, MAX_RANK_ITEMS),
	};
}
