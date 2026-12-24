import { join } from "node:path";
import type {
	RsiCalibrationSample,
	RsiHealthSnapshot,
	RsiMemoryGroomSummary,
} from "@gyoungwe/drone-contracts";
import type { SessionAcceptanceTelemetry } from "@gyoungwe/drone-contracts/nsh-protocol";
import {
	listRecentFiles,
	RSI_MAX_ERROR_CHARS,
	RSI_MAX_USER_SAMPLE_CHARS,
	readBoundedFile,
	scrubRsiText,
} from "./rsi-audit-scrub";

const SHORT_UTTERANCE_CHARS = 24;
const TOKEN_SPIKE_THRESHOLD = 50_000;

export interface RsiAuditAnomalies {
	readonly repeatedToolErrors: {
		sessionId: string;
		turnIndex: number;
		toolName: string;
		count: number;
		errorSignature: string;
	}[];
	readonly shortUtteranceMisroutes: {
		sessionId: string;
		turnIndex: number;
		prompt: string;
		predictedDomains: readonly string[];
		confidence: number;
	}[];
	readonly compactionReworks: {
		sessionId: string;
		turnIndex: number;
		toolName: string;
		snippet: string;
	}[];
	readonly tokenSpikes: {
		sessionId: string;
		turnIndex: number;
		tokens: number;
		source: "session" | "subagent";
	}[];
	readonly manualOverrides: {
		sessionId: string;
		turnIndex: number;
		verdict: string;
		note?: string;
		predictedDomains: readonly string[];
		source: "telemetry" | "decision-corpus";
	}[];
}

export interface RsiAuditBundle {
	readonly version: 1;
	readonly generatedAt: string;
	readonly windowDays: number;
	readonly emptyWeek: boolean;
	readonly sampledNote?: string;
	readonly health: RsiHealthSnapshot;
	readonly anomalies: RsiAuditAnomalies;
	readonly decisionCorpusStats: { totalRows: number; highConfOverrides: number; fallbackRows: number };
	readonly synthesizedCases: RsiCalibrationSample[];
	readonly verifiedPassRuns: { runId: string; botId: string; summary: string }[];
	readonly memoryGroom: RsiMemoryGroomSummary;
}

function extractText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((p) =>
			p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string"
				? (p as { text: string }).text
				: "",
		)
		.filter(Boolean)
		.join(" ");
}

function synthesizeFromTelemetry(
	sessionId: string,
	telemetry: SessionAcceptanceTelemetry,
	userTurns: ReadonlyMap<number, string>,
	anomalies: RsiAuditAnomalies,
	synthesizedCases: RsiCalibrationSample[],
	projectRoots: readonly string[],
): void {
	for (const turn of telemetry.routing.turns) {
		const rawPrompt = userTurns.get(turn.turnIndex);
		if (!rawPrompt) continue;
		const scrubbed = scrubRsiText(rawPrompt, RSI_MAX_USER_SAMPLE_CHARS, projectRoots);
		if (
			scrubbed.length > 0 &&
			scrubbed.length <= SHORT_UTTERANCE_CHARS &&
			turn.predictedDomains.length > 0 &&
			(turn.confidence ?? 0) >= 0.8
		) {
			anomalies.shortUtteranceMisroutes.push({
				sessionId,
				turnIndex: turn.turnIndex,
				prompt: scrubbed,
				predictedDomains: [...turn.predictedDomains],
				confidence: turn.confidence ?? 0,
			});
			synthesizedCases.push({
				id: `short-${sessionId}-${turn.turnIndex}`,
				question: "bot-dispatch.v1",
				input: { prompt: scrubbed },
				expected: { route: "none", autoUnlock: false },
				sourceTraceRef: `${sessionId}#turn:${turn.turnIndex}`,
			});
		}
		if (turn.manualVerdict === "miss") {
			synthesizedCases.push({
				id: `miss-${sessionId}-${turn.turnIndex}`,
				question: "bot-dispatch.v1",
				input: { prompt: scrubbed },
				expected: { route: "none" },
				sourceTraceRef: `${sessionId}#turn:${turn.turnIndex}`,
			});
		}
	}
}

export function scanSessionJsonl(
	sessionId: string,
	raw: string,
	telemetry: SessionAcceptanceTelemetry | undefined,
	anomalies: RsiAuditAnomalies,
	synthesizedCases: RsiCalibrationSample[],
	projectRoots: readonly string[],
	isSubagent: boolean,
): boolean {
	let [turnIndex, errStreak, lastErrTool, sawTruncation, tokenSpike] = [0, 0, "", false, false];
	const userTurns = new Map<number, string>();
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		let entry: Record<string, unknown>;
		try {
			entry = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		const msg = (entry.message && typeof entry.message === "object" ? entry.message : entry) as Record<
			string,
			unknown
		>;
		const role = typeof msg.role === "string" ? msg.role : typeof entry.type === "string" ? entry.type : "";
		if (role === "user") {
			userTurns.set(++turnIndex, extractText(msg.content));
			sawTruncation = false;
		} else if (entry.type === "compaction" || entry.customType === "drone-compaction-guard") {
			sawTruncation = true;
		} else if (role === "toolResult") {
			const toolName = typeof msg.toolName === "string" ? msg.toolName : "unknown_tool";
			const text = extractText(msg.content);
			if (text.includes("[truncated")) sawTruncation = true;
			if (msg.isError === true) {
				errStreak = toolName === lastErrTool ? errStreak + 1 : 1;
				lastErrTool = toolName;
				if (errStreak === 2) {
					anomalies.repeatedToolErrors.push({
						sessionId,
						turnIndex,
						toolName,
						count: errStreak,
						errorSignature: scrubRsiText(text || "tool error", RSI_MAX_ERROR_CHARS, projectRoots),
					});
				}
			} else {
				[lastErrTool, errStreak] = ["", 0];
				if (sawTruncation) {
					anomalies.compactionReworks.push({
						sessionId,
						turnIndex,
						toolName,
						snippet: scrubRsiText(text || toolName, RSI_MAX_ERROR_CHARS, projectRoots),
					});
					sawTruncation = false;
				}
			}
		} else if (role === "assistant") {
			const usage = msg.usage as Record<string, unknown> | undefined;
			const tokens = Number(usage?.totalTokens ?? Number(usage?.input ?? 0) + Number(usage?.output ?? 0));
			if (Number.isFinite(tokens) && tokens >= TOKEN_SPIKE_THRESHOLD) {
				tokenSpike = true;
				anomalies.tokenSpikes.push({
					sessionId,
					turnIndex: Math.max(1, turnIndex),
					tokens: Math.trunc(tokens),
					source: isSubagent ? "subagent" : "session",
				});
			}
		}
	}
	if (telemetry) {
		synthesizeFromTelemetry(sessionId, telemetry, userTurns, anomalies, synthesizedCases, projectRoots);
	}
	return tokenSpike;
}

export function scanDecisionCorpus(
	agentDir: string,
	cutoffMs: number,
	budget: { remaining: number },
	anomalies: RsiAuditAnomalies,
): { totalRows: number; highConfOverrides: number; fallbackRows: number } {
	const stats = { totalRows: 0, highConfOverrides: 0, fallbackRows: 0 };
	const files = listRecentFiles(
		join(agentDir, "drone", "decision-corpus"),
		".jsonl",
		cutoffMs,
		false,
		agentDir,
	);
	for (const item of files) {
		const raw = readBoundedFile(item.path, budget, agentDir);
		if (!raw) continue;
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			try {
				const row = JSON.parse(line) as Record<string, unknown>;
				stats.totalRows += 1;
				if ((row.jev as Record<string, unknown> | undefined)?.source === "fallback") stats.fallbackRows += 1;
				const userAction = String((row.outcome as Record<string, unknown> | undefined)?.userAction ?? "");
				if (
					Number(row.rawMinConfidence ?? 0) >= 0.8 &&
					(userAction === "overridden" || userAction === "rejected")
				) {
					stats.highConfOverrides += 1;
					anomalies.manualOverrides.push({
						sessionId: String(row.traceId ?? "corpus"),
						turnIndex: 0,
						verdict: userAction,
						predictedDomains: [],
						source: "decision-corpus",
					});
				}
			} catch {
				// Skip malformed line.
			}
		}
	}
	return stats;
}

export function scanBotRuns(
	agentDir: string,
	budget: { remaining: number },
	anomalies: RsiAuditAnomalies,
	projectRoots: readonly string[],
): { runId: string; botId: string; summary: string }[] {
	const verifiedPassRuns: { runId: string; botId: string; summary: string }[] = [];
	const runsRaw = readBoundedFile(join(agentDir, "pi-bots", "runs.json"), budget, agentDir);
	if (!runsRaw) return verifiedPassRuns;
	try {
		const parsed = JSON.parse(runsRaw) as { runs?: Record<string, unknown>[] } | Record<string, unknown>[];
		const runs = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.runs) ? parsed.runs : [];
		for (const run of runs) {
			if (run.stallAborted === true) {
				anomalies.repeatedToolErrors.push({
					sessionId: String(run.runId ?? "bot-run"),
					turnIndex: Number(run.stepCount ?? 0),
					toolName: String(run.to ?? "bot"),
					count: 5,
					errorSignature: scrubRsiText(
						String(run.stallReason ?? "stallAborted"),
						RSI_MAX_ERROR_CHARS,
						projectRoots,
					),
				});
			}
			const handoff = run.handoff as { report?: { verdict?: string; summary?: string } } | undefined;
			if (handoff?.report?.verdict === "pass") {
				verifiedPassRuns.push({
					runId: String(run.runId ?? ""),
					botId: String(run.to ?? ""),
					summary: scrubRsiText(
						String(handoff.report.summary ?? ""),
						RSI_MAX_USER_SAMPLE_CHARS,
						projectRoots,
					),
				});
			}
		}
	} catch {
		// Skip unreadable runs.json.
	}
	return verifiedPassRuns;
}
