import type { InsectId } from "./client-types.ts";
import type { ScheduleRunRecord } from "./types-calendar.ts";

export interface BotRunRecord {
	readonly id: string;
	readonly title: string;
	readonly taskTitle?: string;
	readonly status: "running" | "done" | "failed" | "queued" | "skipped";
	readonly projectDir?: string;
	readonly startedAt?: string;
	readonly finishedAt?: string;
	readonly durationMs?: number;
	readonly durationText?: string;
	readonly summary?: string;
}

export interface BotHandoffRecord {
	readonly id: string;
	readonly peerBotId?: string;
	readonly peerName: string;
	readonly direction: "in" | "out";
	readonly title: string;
	readonly status: string;
	readonly projectDir?: string;
	readonly summary?: string;
	readonly updatedAt?: string;
	readonly toBotId?: InsectId;
	readonly at?: string;
}

export interface BotSquadronMember {
	model: string | null;
	modelFallback: boolean;
	id: InsectId;
	nameZh: string;
	nameEn: string;
	role: string;
	avatar?: InsectId;
	isBuiltin?: boolean;
	status: "idle" | "running" | "blocked";
	progressText: string;
	handoffSummary?: string;
	soulContent?: string;
	memoryContent?: string;
	recentRuns?: readonly BotRunRecord[];
	handoffs?: readonly BotHandoffRecord[];
}

export interface ScheduleEntry {
	id: string;
	botId: InsectId;
	title: string;
	task?: string;
	rhythm: string;
	enabled: boolean;
	nextRunAt: string;
	lastRunAt?: string;
	lastOutcome?: "passed" | "failed" | "running" | "idle" | "skipped";
	lastError?: string;
	recentRuns?: readonly ScheduleRunRecord[];
}

export interface NshBotsRpcMethods {
	"ops.setBotAvatar": (botId: InsectId, avatar: InsectId | null) => Promise<BotSquadronMember>;
}
