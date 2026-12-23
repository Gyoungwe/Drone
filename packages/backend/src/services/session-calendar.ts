import type { ScheduleUpdatedEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { RegisteredSession, SessionRegistry } from "../session/registry";
import type { InlineExtension } from "../session-engine/sdk";
import { CALENDAR_TOOL_NAME, createCalendarTool } from "../tools/calendar-tool";

const READONLY_BOT_ROLE_RE =
	/(?:^|[-_\s])(review(?:er)?|blind[-_\s]?review(?:er)?|readonly|read[-_\s]?only)(?:$|[-_\s])/iu;
const CALENDAR_WRITE_TOOLS = new Set(["write", "edit", "bash", "powershell", CALENDAR_TOOL_NAME]);

/**
 * Returns true when a child bot must not create/update/complete/delete calendar items:
 * - review / blind-review / readonly bot identities;
 * - bots whose explicit tool allowlist grants no write/exec or `drone_calendar` capability.
 */
export function isReadOnlyCalendarBot(
	botId: string | undefined,
	botName?: string,
	tools?: readonly string[],
): boolean {
	const id = botId?.trim() ?? "";
	const name = botName?.trim() ?? "";
	if (READONLY_BOT_ROLE_RE.test(id) || READONLY_BOT_ROLE_RE.test(name)) return true;
	if (!tools) return false;
	if (tools.includes("*")) return false;
	return !tools.some((tool) => CALENDAR_WRITE_TOOLS.has(tool.trim().toLowerCase()));
}

export function isRegisteredSessionTainted(entry: RegisteredSession | undefined): boolean {
	if (!entry) return false;
	if (entry.tainted === true) return true;
	return Boolean(entry.taintSources?.some((src) => typeof src === "string" && src.trim().length > 0));
}

export function createScheduleNotifier() {
	const handlers = new Set<(event: ScheduleUpdatedEvent) => void>();
	return {
		emit: (event: ScheduleUpdatedEvent): void => {
			for (const handler of handlers) {
				try {
					handler(event);
				} catch {
					/* isolate observer failures */
				}
			}
		},
		subscribe: (handler: (event: ScheduleUpdatedEvent) => void): (() => void) => {
			handlers.add(handler);
			return () => {
				handlers.delete(handler);
			};
		},
	};
}

export function buildMainCalendarExtension(
	host: {
		readonly registry: Pick<SessionRegistry, "get">;
		dispatchScheduleUpdated?(event: ScheduleUpdatedEvent): void;
	},
	agentDir: string,
	cwd: string,
	readOnly: boolean,
): InlineExtension {
	return {
		name: "drone-calendar",
		factory: (pi) => {
			pi.registerTool(
				createCalendarTool({
					agentDir,
					allowWrites: !readOnly,
					isReadOnly: (sessionId) => readOnly || Boolean(sessionId && host.registry.get(sessionId)?.readOnly),
					isTainted: (sessionId) =>
						isRegisteredSessionTainted(sessionId ? host.registry.get(sessionId) : undefined),
					getSessionCwd: (sessionId) => (sessionId ? host.registry.get(sessionId)?.cwd : undefined) ?? cwd,
					onMutated: (event) => host.dispatchScheduleUpdated?.(event),
				}),
			);
		},
	};
}

export function buildChildCalendarExtension(deps: {
	readonly agentDir: string;
	readonly cwd: string;
	readonly botId: string;
	readonly botName?: string;
	readonly tools: readonly string[];
	readonly tainted?: boolean;
	readonly taintSources?: readonly string[];
	readonly onMutated?: (event: ScheduleUpdatedEvent) => void;
}): InlineExtension {
	const readOnlyBot = isReadOnlyCalendarBot(deps.botId, deps.botName, deps.tools);
	const childTainted =
		deps.tainted === true ||
		Boolean(deps.taintSources?.some((src) => typeof src === "string" && src.trim().length > 0));
	return {
		name: "drone-calendar",
		factory: (pi) => {
			pi.registerTool(
				createCalendarTool({
					agentDir: deps.agentDir,
					allowWrites: !readOnlyBot && !childTainted,
					isReadOnly: () => readOnlyBot,
					isTainted: () => childTainted,
					getSessionCwd: () => deps.cwd,
					onMutated: deps.onMutated,
				}),
			);
		},
	};
}
