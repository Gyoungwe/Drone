import {
	type BotMemoryAccess,
	type BotRunRecord,
	type BotScheduleEntry,
	type BotSummary,
	DEFAULT_BOT_MEMORY_ACCESS,
	type HandoffRecord,
} from "@drone/shared";
import { MAIN_BOT_ID } from "../bots/catalog";
import type { PiBotsDefinition, PiBotsHandoffRecord, PiBotsRunRecord } from "../extensions/pi-bots-store";

function mapSource(kind: PiBotsDefinition["sourceKind"]): BotSummary["source"] {
	return kind === "bundled" ? "builtin" : kind;
}

function mapMemoryAccess(access: PiBotsDefinition["memoryAccess"]): BotMemoryAccess {
	return {
		global: access.global ?? DEFAULT_BOT_MEMORY_ACCESS.global,
		project: access.project ?? DEFAULT_BOT_MEMORY_ACCESS.project,
	};
}

export function mapHandoffRecord(record: PiBotsHandoffRecord): HandoffRecord {
	const createdAt = Date.parse(record.createdAt) || Date.now();
	return {
		v: 1,
		handoffId: record.id,
		runId: record.runId,
		taskId: record.itemId ?? null,
		fromBotId: null,
		toBotId: record.botId,
		toBotName: record.botId,
		toBotSource: record.bundledReview ? "builtin" : "user",
		projectDir: null,
		task: record.summary.slice(0, 200),
		createdAt,
		updatedAt: createdAt,
		reminded: false,
		verdictChanged: false,
		everFlagged: record.verdict !== "pass",
		brief: {
			goal: record.summary.slice(0, 200),
			scope: "",
			acceptance: "",
			verification: "",
			deliverables: "",
		},
		report: {
			verdict: record.verdict,
			summary: record.summary,
			evidence: record.evidence.map((ev) => ({
				kind: "file" as const,
				path: ev.path,
				label: ev.note ?? ev.quote ?? ev.path,
			})),
			findings: record.findings.map((f) => ({
				summary: f.message,
				evidence: f.evidence.map((ev) => ({
					kind: "file" as const,
					path: ev.path,
					label: ev.note ?? ev.quote ?? ev.path,
				})),
			})),
			questions: [],
			dropped: [],
			droppedFindings: record.droppedWithoutEvidence,
			submissions: 1,
			submittedAt: createdAt,
			author: "bot",
			...(record.steps ? { steps: record.steps } : {}),
			...(record.stepsSummary ? { stepsSummary: record.stepsSummary } : {}),
		},
		history: [],
		gateRefs: [],
		...(record.reviewedFiles.length
			? {
					reviewFiles: record.reviewedFiles.map((f) => ({
						path: f.path,
						sha256: f.sha256,
						bytes: 0,
					})),
				}
			: {}),
		...(record.signature ? { signature: record.signature } : {}),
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
