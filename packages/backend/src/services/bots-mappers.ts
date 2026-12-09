import {
	type BotMemoryAccess,
	type BotRunRecord,
	type BotScheduleEntry,
	type BotSummary,
	DEFAULT_BOT_MEMORY_ACCESS,
	HANDOFF_BRIEF_MAX,
	HANDOFF_REVIEW_FILES_MAX,
	type HandoffDroppedFinding,
	type HandoffEvidence,
	type HandoffFinding,
	type HandoffRecord,
	type HandoffReviewFile,
	type HandoffStep,
	type HandoffStepsSummary,
} from "@drone/shared";
import { MAIN_BOT_ID } from "../bots/catalog";
import type { PiBotsDefinition, PiBotsHandoffRecord, PiBotsRunRecord } from "../extensions/pi-bots-store";

const EVIDENCE_LABEL_MAX = 160;
const FINDING_SUMMARY_MAX = 2000;
const REPORT_SUMMARY_MAX = 4000;
const STEP_NOTE_MAX = 1000;
const STEPS_INCOMPLETE_REASON_MAX = 500;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function mapSource(kind: PiBotsDefinition["sourceKind"]): BotSummary["source"] {
	return kind === "bundled" ? "builtin" : kind;
}

function mapMemoryAccess(access: PiBotsDefinition["memoryAccess"]): BotMemoryAccess {
	return {
		global: access.global ?? DEFAULT_BOT_MEMORY_ACCESS.global,
		project: access.project ?? DEFAULT_BOT_MEMORY_ACCESS.project,
	};
}

function clampText(raw: string | undefined, maxLen: number): string {
	const trimmed = raw?.trim() ?? "";
	return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function mapEvidenceList(items: PiBotsHandoffRecord["evidence"]): HandoffEvidence[] {
	const out: HandoffEvidence[] = [];
	for (const ev of items) {
		const path = ev.path?.trim();
		if (!path) continue;
		const label = clampText(ev.note?.trim() || ev.quote?.trim() || path, EVIDENCE_LABEL_MAX) || "file";
		const line =
			typeof ev.lineStart === "number" && Number.isInteger(ev.lineStart) && ev.lineStart >= 1
				? ev.lineStart
				: undefined;
		out.push({ kind: "file", path, label, ...(line !== undefined ? { line } : {}) });
	}
	return out;
}

function mapFindings(items: PiBotsHandoffRecord["findings"]): {
	findings: HandoffFinding[];
	dropped: HandoffDroppedFinding[];
} {
	const findings: HandoffFinding[] = [];
	const dropped: HandoffDroppedFinding[] = [];
	items.forEach((item, index) => {
		const summary = clampText(item.message, FINDING_SUMMARY_MAX);
		if (!summary) return;
		const evidence = mapEvidenceList(item.evidence);
		if (evidence.length === 0) {
			dropped.push({ index, summary, reason: "missing-evidence" });
			return;
		}
		findings.push({ summary, evidence });
	});
	return { findings, dropped };
}

function mapReviewFiles(items: PiBotsHandoffRecord["reviewedFiles"]): HandoffReviewFile[] {
	const out: HandoffReviewFile[] = [];
	for (const file of items) {
		if (out.length >= HANDOFF_REVIEW_FILES_MAX) break;
		const path = file.path?.trim();
		if (!path || !SHA256_HEX_RE.test(file.sha256)) continue;
		out.push({ path, sha256: file.sha256, bytes: 0 });
	}
	return out;
}

function mapSteps(steps: PiBotsHandoffRecord["steps"]): HandoffStep[] | undefined {
	if (!steps) return undefined;
	return steps
		.filter((step) => Number.isInteger(step.n) && step.n >= 1)
		.map((step) => {
			const note = clampText(step.note, STEP_NOTE_MAX);
			return { n: step.n, status: step.status, ...(note ? { note } : {}) };
		});
}

function mapStepsSummary(summary: PiBotsHandoffRecord["stepsSummary"]): HandoffStepsSummary | undefined {
	if (!summary) return undefined;
	const reason = clampText(summary.incompleteReason, STEPS_INCOMPLETE_REASON_MAX);
	const missingSteps = summary.missingSteps?.filter((n) => Number.isInteger(n) && n >= 1);
	return {
		reported: Math.max(0, Math.trunc(summary.reported)),
		done: Math.max(0, Math.trunc(summary.done)),
		skipped: Math.max(0, Math.trunc(summary.skipped)),
		blocked: Math.max(0, Math.trunc(summary.blocked)),
		...(summary.expected !== undefined ? { expected: Math.max(0, Math.trunc(summary.expected)) } : {}),
		...(missingSteps ? { missingSteps } : {}),
		incomplete: summary.incomplete,
		...(reason ? { incompleteReason: reason } : {}),
	};
}

export function mapHandoffRecord(record: PiBotsHandoffRecord, run?: PiBotsRunRecord): HandoffRecord {
	const createdAt = Date.parse(record.createdAt) || Date.now();
	const runBrief = run?.brief;
	const taskText = run?.task?.trim() || runBrief?.goal?.trim() || record.summary.trim().slice(0, 200);
	const goal =
		clampText(runBrief?.goal, HANDOFF_BRIEF_MAX) ||
		clampText(run?.task, HANDOFF_BRIEF_MAX) ||
		clampText(record.summary, HANDOFF_BRIEF_MAX) ||
		record.botId.trim() ||
		record.id.trim() ||
		"handoff";
	const { findings, dropped } = mapFindings(record.findings);
	const reviewFiles = mapReviewFiles(record.reviewedFiles);
	const steps = mapSteps(record.steps);
	const stepsSummary = mapStepsSummary(record.stepsSummary);
	const fromBotId = run?.from?.trim() || null;
	const parentSessionId = run?.parentSessionId?.trim();
	const childSessionId = run?.sessionId?.trim();
	const projectDir = run?.cwd?.trim() || null;
	return {
		v: 1,
		handoffId: record.id.trim() || record.runId.trim() || "handoff",
		runId: record.runId.trim() || record.id.trim() || "run",
		taskId: record.itemId?.trim() || null,
		fromBotId,
		toBotId: record.botId.trim() || run?.to?.trim() || "subagent",
		toBotName: record.botId.trim() || run?.to?.trim() || "subagent",
		toBotSource: record.bundledReview ? "builtin" : "user",
		...(parentSessionId ? { parentSessionId } : {}),
		...(childSessionId ? { childSessionId } : {}),
		projectDir,
		task: taskText,
		createdAt,
		updatedAt: createdAt,
		reminded: false,
		verdictChanged: false,
		everFlagged: record.verdict !== "pass",
		brief: {
			goal,
			scope: clampText(runBrief?.scope, HANDOFF_BRIEF_MAX),
			acceptance: clampText(runBrief?.acceptance, HANDOFF_BRIEF_MAX),
			verification: clampText(runBrief?.verify, HANDOFF_BRIEF_MAX),
			deliverables: clampText(runBrief?.report, HANDOFF_BRIEF_MAX),
		},
		report: {
			verdict: record.verdict,
			summary: clampText(record.summary, REPORT_SUMMARY_MAX),
			evidence: mapEvidenceList(record.evidence),
			findings,
			questions: [],
			dropped,
			droppedFindings: Math.max(0, Math.trunc(record.droppedWithoutEvidence || 0)) + dropped.length,
			submissions: 1,
			submittedAt: createdAt,
			author: "bot",
			...(steps ? { steps } : {}),
			...(stepsSummary ? { stepsSummary } : {}),
		},
		history: [],
		gateRefs: [],
		...(reviewFiles.length ? { reviewFiles } : {}),
		signatureValid: record.signed,
	};
}

const MAX_RUN_TASK_LEN = 240;
const MAX_RUN_SUMMARY_LEN = 300;

function firstLineSnippet(raw: string | undefined, maxLen: number): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	const firstLine = trimmed
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.find(Boolean);
	if (!firstLine) return undefined;
	return firstLine.length > maxLen ? firstLine.slice(0, maxLen) : firstLine;
}

function truncateText(raw: string | undefined, maxLen: number): string | undefined {
	const trimmed = raw?.trim();
	if (!trimmed) return undefined;
	return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

export function mapRunRecord(record: PiBotsRunRecord): BotRunRecord {
	const status: BotRunRecord["status"] =
		record.status === "completed"
			? "done"
			: record.status === "failed"
				? "error"
				: record.status === "aborted"
					? "aborted"
					: "running";
	const task = firstLineSnippet(record.brief?.goal?.trim() || record.task, MAX_RUN_TASK_LEN);
	const summary = truncateText(record.summary, MAX_RUN_SUMMARY_LEN);
	return {
		runId: record.runId,
		botId: record.to,
		botName: record.to,
		source: "user" as const,
		parentSessionId: record.parentSessionId ?? record.sessionId,
		childSessionId: record.sessionId,
		projectDir: record.cwd || null,
		startedAt: Date.parse(record.startedAt) || Date.now(),
		...(record.finishedAt ? { endedAt: Date.parse(record.finishedAt) || Date.now() } : {}),
		status,
		...(task ? { task } : {}),
		...(summary ? { summary } : {}),
		...(record.handoffId ? { handoffId: record.handoffId } : {}),
	};
}

export function mapBotSummary(
	entry: PiBotsDefinition,
	isConfirmed: (sourcePath: string, sha256: string) => boolean,
	overridesBuiltin = false,
): BotSummary {
	const confirmed = entry.bundled ? entry.bundledVerified : isConfirmed(entry.sourcePath, entry.sha256);
	const approval: BotSummary["approval"] = entry.bundled
		? entry.bundledVerified
			? "builtin"
			: "pending"
		: confirmed
			? "approved"
			: "pending";
	const state: BotSummary["state"] = entry.verificationError
		? "invalid"
		: approval === "pending"
			? "unapproved"
			: "ready";
	const isMain = entry.id === MAIN_BOT_ID;
	const playbooks = [...(entry.baseSkills ?? entry.skills)];
	const exposeSkills = isMain && entry.bundled ? false : entry.skills.length > 0;
	return {
		id: entry.id,
		name: entry.name,
		description: entry.description,
		source: mapSource(entry.sourceKind),
		...(entry.avatar ? { avatar: entry.avatar } : {}),
		approval,
		confirmedBefore: confirmed,
		state,
		issues: entry.verificationError
			? [{ code: "bundled-unverified", params: { detail: entry.verificationError } }]
			: [],
		...(entry.model ? { model: entry.model } : {}),
		tools: [...entry.tools],
		...(entry.memory ? { memory: entry.memory } : {}),
		enabled: entry.enabled,
		memoryAccess: mapMemoryAccess(entry.memoryAccess),
		permission: entry.permission,
		...(entry.mcpServers?.length ? { mcpServers: [...entry.mcpServers] } : {}),
		...(exposeSkills ? { skills: [...entry.skills] } : {}),
		...(entry.extensions.length ? { extensions: [...entry.extensions] } : {}),
		schedule: entry.schedule as unknown as BotScheduleEntry[],
		playbooks,
		working: false,
		main: isMain,
		overridesBuiltin,
		...(entry.hasCapabilityOverrides ? { hasCapabilityOverrides: true } : {}),
		...(entry.autoSkills?.length ? { autoSkills: [...entry.autoSkills] } : {}),
		...(entry.removedSkills?.length ? { removedSkills: [...entry.removedSkills] } : {}),
		...(entry.removedExtensions?.length ? { removedExtensions: [...entry.removedExtensions] } : {}),
		...(entry.removedMcpServers?.length ? { removedMcpServers: [...entry.removedMcpServers] } : {}),
		digest: entry.sha256,
		path: entry.sourcePath,
	};
}
