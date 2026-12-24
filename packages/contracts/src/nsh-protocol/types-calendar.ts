import type { ScheduleEntry } from "./host-types.ts";
import type {
	ResearchPlanSnapshot,
	ResearchPlanStatus,
	ResearchPlanStorageBackend,
} from "./research-plan-types.ts";

export type CalendarItemKind = "event" | "reminder";
export type CalendarItemPriority = "low" | "medium" | "high";
export type CalendarItemSource = "user" | "bot";

export interface CalendarEventItem {
	readonly id: string;
	readonly kind: "event";
	readonly title: string;
	readonly startAt: number;
	readonly endAt: number;
	readonly allDay?: boolean;
	readonly color?: string;
	readonly notes?: string;
	readonly projectDir?: string;
	readonly source: CalendarItemSource;
	readonly createdAt: number;
	readonly updatedAt: number;
}

export interface ReminderItem {
	readonly id: string;
	readonly kind: "reminder";
	readonly title: string;
	readonly dueAt: number;
	readonly completed: boolean;
	readonly priority?: CalendarItemPriority;
	readonly notes?: string;
	readonly projectDir?: string;
	readonly source: CalendarItemSource;
	readonly createdAt: number;
	readonly updatedAt: number;
}

export type CalendarItem = CalendarEventItem | ReminderItem;

export interface CalendarItemsFilter {
	readonly from?: number;
	readonly to?: number;
	readonly projectDir?: string;
	readonly includeCompleted?: boolean;
}

export interface CreateCalendarEventInput {
	readonly kind: "event";
	readonly title: string;
	readonly startAt: number;
	readonly endAt: number;
	readonly allDay?: boolean;
	readonly color?: string;
	readonly notes?: string;
	readonly projectDir?: string;
	readonly source?: CalendarItemSource;
}

export interface CreateReminderInput {
	readonly kind: "reminder";
	readonly title: string;
	readonly dueAt: number;
	readonly completed?: boolean;
	readonly priority?: CalendarItemPriority;
	readonly notes?: string;
	readonly projectDir?: string;
	readonly source?: CalendarItemSource;
}

export type CreateCalendarItemInput = CreateCalendarEventInput | CreateReminderInput;

export interface UpdateCalendarItemPatch {
	readonly title?: string;
	readonly startAt?: number;
	readonly endAt?: number;
	readonly allDay?: boolean;
	readonly color?: string | null;
	readonly dueAt?: number;
	readonly completed?: boolean;
	readonly priority?: CalendarItemPriority | null;
	readonly notes?: string | null;
	readonly projectDir?: string | null;
}

export interface CalendarDeleteResult {
	readonly deleted: boolean;
	readonly id: string;
}

export interface ScheduleRunRecord {
	readonly id: string;
	readonly startedAt: string;
	readonly finishedAt?: string;
	readonly outcome: "passed" | "failed" | "running" | "skipped";
	readonly projectDir?: string;
	readonly summary?: string;
	readonly handoffId?: string;
	readonly auditRunId?: string;
	readonly proposalCount?: number;
	readonly tokenUsage?: number;
	readonly durationMs?: number;
}

export interface ScheduleUpdatedEvent {
	readonly type: "schedule_updated";
	readonly reason: "calendar" | "routine";
	readonly itemId?: string;
	readonly updatedAt: number;
}

export interface ScheduleRunUpdatedEvent {
	readonly type: "schedule_run_updated";
	readonly scheduleId?: string;
	readonly botId: string;
	readonly runId: string;
	readonly outcome: "running" | "passed" | "failed" | "skipped";
	readonly handoffId?: string;
	readonly auditRunId?: string;
	readonly proposalCount?: number;
	readonly summary?: string;
	readonly durationMs?: number;
	readonly tokenUsage?: number;
	readonly updatedAt: number;
}

export type ScheduleEvent = ScheduleUpdatedEvent | ScheduleRunUpdatedEvent;

export interface ScheduleTemplateCapabilities {
	readonly exec: boolean;
	readonly egress: boolean;
}

export interface ScheduleTemplate {
	readonly id: string;
	readonly botId: string;
	readonly title: string;
	readonly description: string;
	readonly task: string;
	readonly rhythm: string;
	readonly frequency: "daily" | "weekly" | "hourly" | "monthly";
	readonly weekdays?: readonly ("mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun")[];
	readonly time: string;
	readonly capabilities: ScheduleTemplateCapabilities;
	readonly budgetSummary: string;
	readonly safetyNote: string;
	readonly enabled?: boolean;
	readonly scheduleId?: string;
}

export interface EnableScheduleTemplateInput {
	readonly templateId: string;
	readonly cwd?: string;
	readonly enableBackground?: boolean;
}

export interface EnableScheduleTemplateResult {
	readonly templateId: string;
	readonly schedule: ScheduleEntry;
	readonly created: boolean;
	readonly approved: boolean;
	readonly backgroundEnabled: boolean;
}

export interface NshRpcScheduleTemplateMethods {
	"ops.listScheduleTemplates": () => Promise<ScheduleTemplate[]>;
	"ops.enableScheduleTemplate": (input: EnableScheduleTemplateInput) => Promise<EnableScheduleTemplateResult>;
}

export interface ScopedResearchPlanSnapshot extends ResearchPlanSnapshot {
	readonly projectName?: string;
	readonly sessionId?: string;
}

export interface ResearchPlanSummaryItem {
	readonly planId: string;
	readonly title: string;
	readonly projectDir?: string;
	readonly projectName?: string;
	readonly sessionId?: string;
	readonly status: ResearchPlanStatus;
	readonly storageBackend: ResearchPlanStorageBackend;
	readonly ticketCount: number;
	readonly memberCount: number;
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface ResearchPlanProjectGroup {
	readonly projectDir: string;
	readonly projectName: string;
	readonly updatedAt: string;
	readonly planCount: number;
	readonly plans: readonly ResearchPlanSummaryItem[];
}

export interface ResearchPlansListGroupedInput {
	readonly projectDir?: string;
}

export interface ResearchPlansListGroupedResult {
	readonly groups: readonly ResearchPlanProjectGroup[];
}

export interface RemoveSkillScopedInput {
	readonly id: string;
	readonly scope?: "global" | "project";
	readonly projectCwd?: string;
}

export interface RemoveSkillRepoInput {
	readonly repoId: string;
	readonly sourceUrl?: string;
	readonly scope?: "global" | "project";
	readonly projectCwd?: string;
	readonly dryRun?: boolean;
}

export interface RemoveSkillRepoResult {
	readonly ok: true;
	readonly repoId: string;
	readonly removedSkillIds: readonly string[];
	readonly removedCount: number;
	readonly skipped?: readonly string[];
}
