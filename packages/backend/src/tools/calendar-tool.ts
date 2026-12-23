import type {
	CalendarItem,
	CreateCalendarItemInput,
	DroneEvent,
	ScheduleUpdatedEvent,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { Type } from "typebox";
import { CalendarStore, CalendarStoreError } from "../dispatch/calendar-store";
import type { ExtensionAPI, InlineExtension, ToolDefinition } from "../session-engine/sdk";

export const CALENDAR_TOOL_NAME = "drone_calendar";

export interface CalendarToolOptions {
	readonly agentDir: string;
	readonly store?: CalendarStore;
	readonly emitEvent?: (event: DroneEvent) => void;
	readonly onMutated?: (event: ScheduleUpdatedEvent) => void;
	readonly isTainted?: (sessionId?: string) => boolean;
	readonly isReadOnly?: (sessionId?: string) => boolean;
	readonly allowWrites?: boolean;
	readonly getSessionCwd?: (sessionId?: string) => string | undefined;
}

const CalendarToolParams = Type.Object({
	action: Type.Union([
		Type.Literal("list"),
		Type.Literal("create"),
		Type.Literal("update"),
		Type.Literal("complete"),
		Type.Literal("delete"),
	]),
	id: Type.Optional(Type.String({ description: "Item ID for update/complete/delete" })),
	kind: Type.Optional(Type.Union([Type.Literal("event"), Type.Literal("reminder")])),
	title: Type.Optional(Type.String({ description: "Event or reminder title" })),
	startAt: Type.Optional(Type.Number({ description: "Event start epoch ms" })),
	endAt: Type.Optional(Type.Number({ description: "Event end epoch ms" })),
	allDay: Type.Optional(Type.Boolean({ description: "All-day event flag" })),
	color: Type.Optional(Type.String({ description: "Optional event color token or hex" })),
	dueAt: Type.Optional(Type.Number({ description: "Reminder due epoch ms" })),
	completed: Type.Optional(Type.Boolean({ description: "Reminder completion state" })),
	priority: Type.Optional(Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")])),
	notes: Type.Optional(Type.String({ description: "Optional notes" })),
	projectDir: Type.Optional(Type.String({ description: "Optional associated project directory" })),
	from: Type.Optional(Type.Number({ description: "Filter range start epoch ms (list)" })),
	to: Type.Optional(Type.Number({ description: "Filter range end epoch ms (list)" })),
	includeCompleted: Type.Optional(Type.Boolean({ description: "Include completed reminders (list)" })),
});

type CalendarToolInput = {
	action: "list" | "create" | "update" | "complete" | "delete";
	id?: string;
	kind?: "event" | "reminder";
	title?: string;
	startAt?: number;
	endAt?: number;
	allDay?: boolean;
	color?: string;
	dueAt?: number;
	completed?: boolean;
	priority?: "low" | "medium" | "high";
	notes?: string;
	projectDir?: string;
	from?: number;
	to?: number;
	includeCompleted?: boolean;
};

function readSessionContext(ctx: unknown): { sessionId?: string; cwd?: string } {
	if (!ctx || typeof ctx !== "object") return {};
	const rec = ctx as {
		cwd?: unknown;
		sessionManager?: { getSessionId?: () => unknown };
	};
	const rawId = rec.sessionManager?.getSessionId?.();
	return {
		sessionId: typeof rawId === "string" && rawId ? rawId : undefined,
		cwd: typeof rec.cwd === "string" && rec.cwd ? rec.cwd : undefined,
	};
}

function isCtxTainted(ctx: unknown): boolean {
	if (!ctx || typeof ctx !== "object") return false;
	const raw = (ctx as Record<string, unknown>).__droneTaintContext;
	if (!raw || typeof raw !== "object") return false;
	const taint = raw as { tainted?: unknown; taintSources?: unknown };
	if (taint.tainted === true) return true;
	return (
		Array.isArray(taint.taintSources) &&
		taint.taintSources.some((src) => typeof src === "string" && src.trim().length > 0)
	);
}

function assertWritableSession(opts: CalendarToolOptions, sessionId?: string, ctx?: unknown): void {
	if (opts.allowWrites === false) {
		throw new CalendarStoreError("FORBIDDEN", "This bot does not have permission to modify calendar items");
	}
	if (opts.isReadOnly?.(sessionId)) {
		throw new CalendarStoreError("FORBIDDEN", "Read-only session cannot modify calendar or reminders");
	}
	if (opts.isTainted?.(sessionId) || isCtxTainted(ctx)) {
		throw new CalendarStoreError(
			"FORBIDDEN",
			"Tainted session cannot silently modify or delete calendar items",
		);
	}
}

function emitCalendarUpdate(opts: CalendarToolOptions, itemId?: string): void {
	const event: ScheduleUpdatedEvent = {
		type: "schedule_updated",
		reason: "calendar",
		...(itemId ? { itemId } : {}),
		updatedAt: Date.now(),
	};
	opts.onMutated?.(event);
	opts.emitEvent?.(event);
}

function buildCreateInput(params: CalendarToolInput, defaultProjectDir?: string): CreateCalendarItemInput {
	const projectDir = params.projectDir ?? defaultProjectDir;
	if (params.kind === "event") {
		if (params.startAt === undefined || params.endAt === undefined) {
			throw new CalendarStoreError("INVALID_ARGS", "Creating an event requires startAt and endAt");
		}
		return {
			kind: "event",
			title: params.title ?? "",
			startAt: params.startAt,
			endAt: params.endAt,
			...(params.allDay !== undefined ? { allDay: params.allDay } : {}),
			...(params.color !== undefined ? { color: params.color } : {}),
			...(params.notes !== undefined ? { notes: params.notes } : {}),
			...(projectDir ? { projectDir } : {}),
			source: "bot",
		};
	}
	if (params.kind === "reminder") {
		if (params.dueAt === undefined) {
			throw new CalendarStoreError("INVALID_ARGS", "Creating a reminder requires dueAt");
		}
		return {
			kind: "reminder",
			title: params.title ?? "",
			dueAt: params.dueAt,
			...(params.completed !== undefined ? { completed: params.completed } : {}),
			...(params.priority !== undefined ? { priority: params.priority } : {}),
			...(params.notes !== undefined ? { notes: params.notes } : {}),
			...(projectDir ? { projectDir } : {}),
			source: "bot",
		};
	}
	throw new CalendarStoreError("INVALID_ARGS", "create requires kind: 'event' | 'reminder'");
}

function formatResult(text: string, details: Record<string, unknown>) {
	return {
		content: [{ type: "text" as const, text }],
		details,
	};
}

function summarizeItem(item: CalendarItem): string {
	if (item.kind === "event") {
		return `[event] ${item.title} (${new Date(item.startAt).toISOString()} -> ${new Date(item.endAt).toISOString()})`;
	}
	return `[reminder:${item.completed ? "done" : "open"}] ${item.title} (due ${new Date(item.dueAt).toISOString()})`;
}

export function createCalendarTool(opts: CalendarToolOptions): ToolDefinition {
	const store = opts.store ?? new CalendarStore(opts.agentDir);
	return {
		name: CALENDAR_TOOL_NAME,
		label: "Calendar & Reminders",
		description:
			"Manage standalone calendar events and reminders (list, create, update, complete, delete). Changes sync to the UI in real time.",
		parameters: CalendarToolParams,
		async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
			const params = rawParams as CalendarToolInput;
			const { sessionId, cwd } = readSessionContext(ctx);
			const defaultProjectDir = opts.getSessionCwd?.(sessionId) ?? cwd;
			if (params.action === "list") {
				const items = await store.list({
					from: params.from,
					to: params.to,
					projectDir: params.projectDir,
					includeCompleted: params.includeCompleted,
				});
				const summary =
					items.length === 0
						? "No calendar items matched."
						: items.map((it) => `- ${it.id}: ${summarizeItem(it)}`).join("\n");
				return formatResult(summary, { action: "list", count: items.length, items });
			}
			assertWritableSession(opts, sessionId, ctx);
			if (params.action === "create") {
				const item = await store.create(buildCreateInput(params, defaultProjectDir), "bot");
				emitCalendarUpdate(opts, item.id);
				return formatResult(`Created ${summarizeItem(item)} (id=${item.id})`, { action: "create", item });
			}
			if (!params.id?.trim()) {
				throw new CalendarStoreError("INVALID_ARGS", `${params.action} requires id`);
			}
			if (params.action === "update") {
				const item = await store.update(params.id, {
					...(params.title !== undefined ? { title: params.title } : {}),
					...(params.startAt !== undefined ? { startAt: params.startAt } : {}),
					...(params.endAt !== undefined ? { endAt: params.endAt } : {}),
					...(params.allDay !== undefined ? { allDay: params.allDay } : {}),
					...(params.color !== undefined ? { color: params.color } : {}),
					...(params.dueAt !== undefined ? { dueAt: params.dueAt } : {}),
					...(params.completed !== undefined ? { completed: params.completed } : {}),
					...(params.priority !== undefined ? { priority: params.priority } : {}),
					...(params.notes !== undefined ? { notes: params.notes } : {}),
					...(params.projectDir !== undefined ? { projectDir: params.projectDir } : {}),
				});
				emitCalendarUpdate(opts, item.id);
				return formatResult(`Updated ${summarizeItem(item)} (id=${item.id})`, { action: "update", item });
			}
			if (params.action === "complete") {
				const item = await store.complete(params.id, params.completed ?? true);
				emitCalendarUpdate(opts, item.id);
				return formatResult(`Marked ${summarizeItem(item)} (id=${item.id})`, { action: "complete", item });
			}
			const result = await store.delete(params.id);
			if (result.deleted) emitCalendarUpdate(opts, result.id);
			return formatResult(
				result.deleted ? `Deleted calendar item ${result.id}` : `Calendar item not found: ${result.id}`,
				{ action: "delete", ...result },
			);
		},
	} as ToolDefinition;
}

export function createCalendarToolExtension(opts: CalendarToolOptions): InlineExtension {
	const tool = createCalendarTool(opts);
	return {
		name: "drone-calendar",
		factory: (pi: ExtensionAPI) => {
			pi.registerTool(tool);
		},
	};
}
