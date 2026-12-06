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

export function mapRunRecord(record: PiBotsRunRecord): BotRunRecord {
	const status: BotRunRecord["status"] =
		record.status === "completed"
			? "done"
			: record.status === "failed"
				? "error"
				: record.status === "aborted"
					? "aborted"
					: "running";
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
		...(entry.skills.length ? { skills: [...entry.skills] } : {}),
		...(entry.extensions.length ? { extensions: [...entry.extensions] } : {}),
		schedule: entry.schedule as unknown as BotScheduleEntry[],
		playbooks: [...entry.skills],
		working: false,
		main: entry.id === MAIN_BOT_ID,
		overridesBuiltin,
		digest: entry.sha256,
		path: entry.sourcePath,
	};
}
