import { basename, join } from "node:path";
import type { RsiCalibrationSample, RsiMemoryGroomSummary } from "@gyoungwe/drone-contracts";
import type { SessionAcceptanceTelemetry } from "@gyoungwe/drone-contracts/nsh-protocol";
import {
	type RsiAuditAnomalies,
	type RsiAuditBundle,
	scanBotRuns,
	scanDecisionCorpus,
	scanSessionJsonl,
} from "./rsi-audit-scan";
import {
	listRecentFiles,
	RSI_MAX_ERROR_CHARS,
	RSI_MAX_SCANNED_SESSIONS,
	RSI_MAX_TOTAL_READ_BYTES,
	readBoundedFile,
	scrubRsiText,
} from "./rsi-audit-scrub";

export type { RsiAuditAnomalies, RsiAuditBundle } from "./rsi-audit-scan";
export {
	RSI_MAX_BUNDLE_BYTES,
	RSI_MAX_ERROR_CHARS,
	RSI_MAX_SCANNED_SESSIONS,
	RSI_MAX_SINGLE_FILE_BYTES,
	RSI_MAX_TOTAL_READ_BYTES,
	RSI_MAX_USER_SAMPLE_CHARS,
	scrubRsiMarkdown,
	scrubRsiText,
	serializeAuditBundle,
} from "./rsi-audit-scrub";

export interface CollectAuditBundleOptions {
	readonly agentDir: string;
	readonly windowDays?: number;
	readonly nowMs?: number;
	readonly projectRoots?: readonly string[];
	readonly previewMemoryGroom?: () => Promise<{
		supported: boolean;
		unsupportedReason?: string;
		suggestions: readonly { action: string }[];
	}>;
}

function scanTelemetryFiles(
	agentDir: string,
	cutoffMs: number,
	budget: { remaining: number },
	anomalies: RsiAuditAnomalies,
	projectRoots: readonly string[],
) {
	const files = listRecentFiles(
		join(agentDir, "drone", "session-telemetry"),
		".json",
		cutoffMs,
		false,
		agentDir,
	);
	const bySession = new Map<string, SessionAcceptanceTelemetry>();
	let [totalToolCalls, totalToolFailures, routingHits, routingEval, totalTokens] = [0, 0, 0, 0, 0];
	const toolAgg = new Map<string, { failures: number; calls: number }>();

	for (const item of files.slice(0, RSI_MAX_SCANNED_SESSIONS)) {
		const raw = readBoundedFile(item.path, budget, agentDir);
		if (!raw) continue;
		try {
			const rec = JSON.parse(raw) as SessionAcceptanceTelemetry;
			if (!rec || typeof rec.sessionId !== "string") continue;
			bySession.set(rec.sessionId, rec);
			totalToolCalls += rec.tools?.totalCalls ?? 0;
			totalToolFailures += rec.tools?.failedCalls ?? 0;
			totalTokens += rec.usage?.totalTokens ?? 0;
			routingHits += rec.routing?.hits ?? 0;
			routingEval += rec.routing?.evaluatedTurns ?? 0;
			for (const t of rec.tools?.byTool ?? []) {
				const prev = toolAgg.get(t.name) ?? { failures: 0, calls: 0 };
				toolAgg.set(t.name, { failures: prev.failures + t.failures, calls: prev.calls + t.calls });
			}
			for (const turn of rec.routing?.turns ?? []) {
				if (turn.manualVerdict === "miss") {
					anomalies.manualOverrides.push({
						sessionId: rec.sessionId,
						turnIndex: turn.turnIndex,
						verdict: "miss",
						...(turn.manualNote
							? { note: scrubRsiText(turn.manualNote, RSI_MAX_ERROR_CHARS, projectRoots) }
							: {}),
						predictedDomains: [...turn.predictedDomains],
						source: "telemetry",
					});
				}
			}
		} catch {
			// Skip malformed telemetry file.
		}
	}
	return {
		filesCount: files.length,
		bySession,
		totalToolCalls,
		totalToolFailures,
		routingHits,
		routingEval,
		totalTokens,
		toolAgg,
	};
}

function scanAllSessions(
	agentDir: string,
	cutoffMs: number,
	budget: { remaining: number },
	telemetryBySession: ReadonlyMap<string, SessionAcceptanceTelemetry>,
	anomalies: RsiAuditAnomalies,
	synthesizedCases: RsiCalibrationSample[],
	projectRoots: readonly string[],
) {
	const files = [
		...listRecentFiles(join(agentDir, "sessions"), ".jsonl", cutoffMs, true, agentDir).map((f) => ({
			...f,
			sub: false,
		})),
		...listRecentFiles(join(agentDir, "sessions-subagents"), ".jsonl", cutoffMs, true, agentDir).map((f) => ({
			...f,
			sub: true,
		})),
	];
	let tokenSpikeSessions = 0;
	const scannedIds = new Set<string>(telemetryBySession.keys());
	for (const item of files.slice(0, RSI_MAX_SCANNED_SESSIONS)) {
		const raw = readBoundedFile(item.path, budget, agentDir);
		if (!raw) continue;
		const sid = basename(item.path, ".jsonl");
		scannedIds.add(sid);
		if (
			scanSessionJsonl(
				sid,
				raw,
				telemetryBySession.get(sid),
				anomalies,
				synthesizedCases,
				projectRoots,
				item.sub,
			)
		) {
			tokenSpikeSessions += 1;
		}
	}
	return { filesCount: files.length, scannedIds, tokenSpikeSessions };
}

async function readMemoryGroomSummary(
	previewFn: CollectAuditBundleOptions["previewMemoryGroom"],
	projectRoots: readonly string[],
): Promise<RsiMemoryGroomSummary> {
	if (!previewFn) {
		return { supported: false, totalCount: 0, mergeCount: 0, supersedeCount: 0, compressCount: 0 };
	}
	const preview = await previewFn();
	return {
		supported: preview.supported,
		totalCount: preview.suggestions.length,
		mergeCount: preview.suggestions.filter((s) => s.action === "merge").length,
		supersedeCount: preview.suggestions.filter((s) => s.action === "supersede").length,
		compressCount: preview.suggestions.filter((s) => s.action === "compress").length,
		...(preview.unsupportedReason
			? { unsupportedReason: scrubRsiText(preview.unsupportedReason, RSI_MAX_ERROR_CHARS, projectRoots) }
			: {}),
	};
}

function buildHealthSnapshot(
	windowDays: number,
	tele: ReturnType<typeof scanTelemetryFiles>,
	sess: ReturnType<typeof scanAllSessions>,
	anomalies: RsiAuditAnomalies,
) {
	const totalInWindow = Math.max(tele.filesCount, sess.filesCount);
	const topFailingTools = [...tele.toolAgg.entries()]
		.filter(([, v]) => v.failures > 0)
		.sort((a, b) => b[1].failures - a[1].failures || a[0].localeCompare(b[0]))
		.slice(0, 5)
		.map(([name, v]) => ({ name, failures: v.failures, calls: v.calls }));
	return {
		totalInWindow,
		health: {
			windowDays,
			scannedSessions: sess.scannedIds.size,
			totalSessionsInWindow: totalInWindow,
			toolFailureRate:
				tele.totalToolCalls > 0
					? Math.round((tele.totalToolFailures / tele.totalToolCalls) * 10_000) / 10_000
					: null,
			topFailingTools,
			routingHitRate:
				tele.routingEval > 0 ? Math.round((tele.routingHits / tele.routingEval) * 10_000) / 10_000 : null,
			manualOverrides: anomalies.manualOverrides.length,
			compactionReworks: anomalies.compactionReworks.length,
			totalTokens: tele.totalTokens,
			tokenSpikeSessions: sess.tokenSpikeSessions,
			auditTokensUsed: 0,
			auditDurationMs: 0,
		},
	};
}

export async function collectAuditBundle(options: CollectAuditBundleOptions): Promise<RsiAuditBundle> {
	const rawDays = options.windowDays;
	const windowDays =
		typeof rawDays === "number" && Number.isFinite(rawDays)
			? Math.min(30, Math.max(1, Math.floor(rawDays)))
			: 7;
	const nowMs = options.nowMs ?? Date.now();
	const cutoffMs = nowMs - windowDays * 24 * 60 * 60 * 1000;
	const projectRoots = options.projectRoots ?? [];
	const budget = { remaining: RSI_MAX_TOTAL_READ_BYTES };
	const anomalies: RsiAuditAnomalies = {
		repeatedToolErrors: [],
		shortUtteranceMisroutes: [],
		compactionReworks: [],
		tokenSpikes: [],
		manualOverrides: [],
	};
	const synthesizedCases: RsiCalibrationSample[] = [];

	const tele = scanTelemetryFiles(options.agentDir, cutoffMs, budget, anomalies, projectRoots);
	const sess = scanAllSessions(
		options.agentDir,
		cutoffMs,
		budget,
		tele.bySession,
		anomalies,
		synthesizedCases,
		projectRoots,
	);
	const decisionCorpusStats = scanDecisionCorpus(options.agentDir, cutoffMs, budget, anomalies);
	const verifiedPassRuns = scanBotRuns(options.agentDir, budget, anomalies, projectRoots);
	const memoryGroom = await readMemoryGroomSummary(options.previewMemoryGroom, projectRoots);
	const { totalInWindow, health } = buildHealthSnapshot(windowDays, tele, sess, anomalies);

	return {
		version: 1,
		generatedAt: new Date(nowMs).toISOString(),
		windowDays,
		emptyWeek: sess.scannedIds.size === 0 && anomalies.manualOverrides.length === 0,
		...(totalInWindow > RSI_MAX_SCANNED_SESSIONS
			? { sampledNote: `抽样 ${RSI_MAX_SCANNED_SESSIONS}/${totalInWindow} 个最近会话` }
			: {}),
		health,
		anomalies,
		decisionCorpusStats,
		synthesizedCases,
		verifiedPassRuns,
		memoryGroom,
	};
}
