import { type NshHostContext, NshHostError, type RpcHandler } from "../types";
import type * as T from "../types-telemetry";
import { formatTelemetryMarkdown, isRecordObj, summarizeTelemetry } from "./session-telemetry-eval";
import {
	listStoredTelemetry,
	readSessionTelemetry,
	sanitizeSessionId,
	writeSessionTelemetry,
} from "./session-telemetry-store";

async function handleAnnotateTurn(ctx: NshHostContext, raw: unknown): Promise<T.SessionAcceptanceTelemetry> {
	if (!isRecordObj(raw)) throw new NshHostError("INVALID_ARGS", "Expected { sessionId, turnIndex, verdict }");
	const safeId = sanitizeSessionId(raw.sessionId);
	const { turnIndex, verdict } = raw;
	const note = typeof raw.note === "string" ? raw.note.trim().slice(0, 240) : undefined;
	if (
		!safeId ||
		typeof turnIndex !== "number" ||
		!Number.isInteger(turnIndex) ||
		turnIndex < 1 ||
		(verdict !== "hit" && verdict !== "miss")
	) {
		throw new NshHostError("INVALID_ARGS", "Invalid annotateRoutingTurn parameters");
	}
	ctx.telemetry?.flush(safeId);
	const current = readSessionTelemetry(ctx.agentDir, safeId);
	if (!current) throw new NshHostError("NOT_FOUND", `Telemetry not found for session: ${safeId}`);
	const idx = current.routing.turns.findIndex((t) => t.turnIndex === turnIndex);
	if (idx < 0) throw new NshHostError("NOT_FOUND", `Routing turn not found: ${turnIndex}`);
	const turns: T.RoutingTurnRecord[] = current.routing.turns.map((t, i) =>
		i === idx
			? { ...t, manualVerdict: verdict === "hit" ? "hit" : "miss", ...(note ? { manualNote: note } : {}) }
			: t,
	);
	const saved = writeSessionTelemetry(ctx.agentDir, {
		...current,
		updatedAt: new Date().toISOString(),
		routing: { ...current.routing, turns },
	});
	ctx.telemetry?.syncFromStore(safeId, saved);
	return saved;
}

async function handleExportSummary(ctx: NshHostContext, raw: unknown): Promise<T.TelemetryExportResult> {
	if (raw !== undefined && raw !== null && !isRecordObj(raw))
		throw new NshHostError("INVALID_ARGS", "Expected { sessionIds?, format? }");
	ctx.telemetry?.flush();
	const params = isRecordObj(raw) ? raw : {};
	const format = params.format === undefined ? "markdown" : params.format;
	if (format !== "json" && format !== "markdown")
		throw new NshHostError("INVALID_ARGS", "Invalid export format");
	const records = Array.isArray(params.sessionIds)
		? params.sessionIds.flatMap((id) => {
				const safeId = sanitizeSessionId(id);
				if (!safeId) throw new NshHostError("INVALID_ARGS", "Invalid sessionId in sessionIds");
				const rec = readSessionTelemetry(ctx.agentDir, safeId);
				return rec ? [rec] : [];
			})
		: listStoredTelemetry(ctx.agentDir);
	const generatedAt = new Date().toISOString();
	const content =
		format === "json"
			? JSON.stringify({ generatedAt, sessions: records }, null, 2)
			: formatTelemetryMarkdown(records);
	return { format, generatedAt, sessionCount: records.length, content, sessions: records };
}

export function createTelemetryHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	return {
		"telemetry.listSessions": async (raw): Promise<T.SessionTelemetrySummary[]> => {
			if (raw !== undefined && raw !== null && !isRecordObj(raw))
				throw new NshHostError("INVALID_ARGS", "Expected { limit? }");
			ctx.telemetry?.flush();
			const limit = isRecordObj(raw) ? (raw.limit as number | undefined) : undefined;
			return listStoredTelemetry(ctx.agentDir, limit).map(summarizeTelemetry);
		},
		"telemetry.getSession": async (raw): Promise<T.SessionAcceptanceTelemetry> => {
			if (!isRecordObj(raw)) throw new NshHostError("INVALID_ARGS", "Expected { sessionId }");
			const safeId = sanitizeSessionId(raw.sessionId);
			if (!safeId) throw new NshHostError("INVALID_ARGS", "Invalid sessionId");
			ctx.telemetry?.flush(safeId);
			const found = readSessionTelemetry(ctx.agentDir, safeId);
			if (!found) throw new NshHostError("NOT_FOUND", `Telemetry not found for session: ${safeId}`);
			return found;
		},
		"telemetry.annotateRoutingTurn": (raw) => handleAnnotateTurn(ctx, raw),
		"telemetry.exportSummary": (raw) => handleExportSummary(ctx, raw),
	};
}
