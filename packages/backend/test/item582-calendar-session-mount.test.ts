import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DroneEvent, ReminderItem, ScheduleUpdatedEvent } from "@gyoungwe/drone-contracts/nsh-protocol";
import { afterEach, expect, it } from "vitest";
import { CalendarStore } from "../src/dispatch/calendar-store";
import { bridgeBackendEvents } from "../src/nsh-host/events-bridge";
import {
	buildChildCalendarExtension,
	buildMainCalendarExtension,
	createScheduleNotifier,
	isReadOnlyCalendarBot,
} from "../src/services/session-calendar";
import {
	applyMainBotInitialTools,
	MAIN_CORE_HARNESS_TOOLS,
} from "../src/services/session-codemode-and-tools";
import { SessionRegistry } from "../src/session/registry";
import type { ExtensionAPI, InlineExtension, ToolDefinition } from "../src/session-engine/sdk";
import { CALENDAR_TOOL_NAME } from "../src/tools/calendar-tool";
import { childInlineCalendarExtension, resolveChildSessionTools } from "../src/tools/subagent/child-mcp";

const tempDirs: string[] = [];
const makeTemp = async (prefix = "i582-cal-mount-") => {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};
afterEach(async () => {
	while (tempDirs.length > 0) await rm(tempDirs.pop() as string, { recursive: true, force: true });
});

function extractTool(ext: InlineExtension, name: string): ToolDefinition {
	const tools = new Map<string, ToolDefinition>();
	const pi = {
		registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
	} as unknown as ExtensionAPI;
	ext.factory(pi);
	const found = tools.get(name);
	if (!found) throw new Error(`Expected tool ${name} to be registered by ${ext.name}`);
	return found;
}

const fakeCtx = (sessionId: string, cwd: string) =>
	({ cwd, sessionManager: { getSessionId: () => sessionId } }) as never;

async function setupMainFixture(readOnly = false) {
	const root = await makeTemp();
	const agentDir = join(root, "agent");
	const cwd = join(root, "proj");
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
	const registry = new SessionRegistry();
	const entry = {
		session: { sessionId: "main-1" } as never,
		cwd,
		unsubscribe: () => undefined,
		readOnly,
		tainted: false,
	};
	registry.add(entry);
	const notifier = createScheduleNotifier();
	const bridgedEvents: DroneEvent[] = [];
	const detach = bridgeBackendEvents({ sessions: { onScheduleUpdated: notifier.subscribe } as never }, (ev) =>
		bridgedEvents.push(ev),
	);
	const ext = buildMainCalendarExtension(
		{ registry, dispatchScheduleUpdated: notifier.emit },
		agentDir,
		cwd,
		readOnly,
	);
	return { agentDir, cwd, entry, bridgedEvents, detach, tool: extractTool(ext, CALENDAR_TOOL_NAME) };
}

it("main session drone_calendar persists and pushes schedule_updated through bridgeBackendEvents", async () => {
	const { agentDir, cwd, bridgedEvents, detach, tool } = await setupMainFixture(false);
	try {
		const created = await tool.execute(
			"c1",
			{ action: "create", kind: "reminder", title: "Submit PR", dueAt: 10_000 },
			undefined,
			undefined,
			fakeCtx("main-1", cwd),
		);
		const itemId = (created.details as { item: ReminderItem }).item.id;
		expect(bridgedEvents).toHaveLength(1);
		expect(bridgedEvents[0]).toMatchObject({ type: "schedule_updated", reason: "calendar", itemId });
		expect((await new CalendarStore(agentDir).list()).map((it) => it.id)).toEqual([itemId]);
		await tool.execute(
			"c2",
			{ action: "complete", id: itemId, completed: true },
			undefined,
			undefined,
			fakeCtx("main-1", cwd),
		);
		expect(bridgedEvents).toHaveLength(2);
	} finally {
		detach();
	}
});

it("main session rejects calendar mutations when tainted or readOnly while keeping list", async () => {
	const { cwd, entry, bridgedEvents, detach, tool } = await setupMainFixture(false);
	const ro = await setupMainFixture(true);
	try {
		const created = await tool.execute(
			"c1",
			{ action: "create", kind: "reminder", title: "Keep", dueAt: 5_000 },
			undefined,
			undefined,
			fakeCtx("main-1", cwd),
		);
		const itemId = (created.details as { item: ReminderItem }).item.id;
		entry.tainted = true;
		await expect(
			tool.execute(
				"c2",
				{ action: "create", kind: "reminder", title: "No", dueAt: 1 },
				undefined,
				undefined,
				fakeCtx("main-1", cwd),
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			tool.execute("c3", { action: "delete", id: itemId }, undefined, undefined, fakeCtx("main-1", cwd)),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(
			(await tool.execute("c4", { action: "list" }, undefined, undefined, fakeCtx("main-1", cwd))).details,
		).toMatchObject({ count: 1 });
		expect(bridgedEvents).toHaveLength(1);
		await expect(
			ro.tool.execute(
				"c5",
				{ action: "create", kind: "reminder", title: "RO", dueAt: 1 },
				undefined,
				undefined,
				fakeCtx("main-1", ro.cwd),
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
	} finally {
		detach();
		ro.detach();
	}
});

it("preserves drone_calendar in MAIN_CORE_HARNESS_TOOLS during applyMainBotInitialTools", async () => {
	expect(MAIN_CORE_HARNESS_TOOLS).toContain(CALENDAR_TOOL_NAME);
	let active = ["read", "bash", CALENDAR_TOOL_NAME, "analysis_run"];
	await applyMainBotInitialTools(
		{
			getAllTools: () => active.map((name) => ({ name }) as never),
			getActiveToolNames: () => active,
			setActiveToolsByName: (names) => {
				active = names;
			},
		},
		"/tmp/proj",
		{ readRoster: async () => [{ id: "main", tools: ["read", "bash"] }] },
		true,
	);
	expect(active).toContain(CALENDAR_TOOL_NAME);
	expect(active).not.toContain("analysis_run");
});

it("classifies read-only, blind-review, readonly, and writable bots accurately", () => {
	expect(isReadOnlyCalendarBot("review", undefined, ["read", "write"])).toBe(true);
	expect(isReadOnlyCalendarBot("blind-review", undefined, ["read", "write", "bash"])).toBe(true);
	expect(isReadOnlyCalendarBot("helper", "read-only auditor", ["write"])).toBe(true);
	expect(isReadOnlyCalendarBot("literature", undefined, ["read", "grep", "find"])).toBe(true);
	expect(isReadOnlyCalendarBot("analysis", undefined, ["read", "write", "edit", "bash"])).toBe(false);
	expect(isReadOnlyCalendarBot("planner", undefined, [CALENDAR_TOOL_NAME])).toBe(false);
});

it("mounts drone_calendar for writable bots with live push", async () => {
	const root = await makeTemp();
	const [agentDir, cwd] = [join(root, "agent"), join(root, "proj")];
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
	const events: ScheduleUpdatedEvent[] = [];
	const onMutated = (ev: ScheduleUpdatedEvent) => events.push(ev);
	expect(
		resolveChildSessionTools({ botId: "analysis", tools: ["read", "write", "edit", "bash"], mcpServers: [] }),
	).toContain(CALENDAR_TOOL_NAME);
	const ext = childInlineCalendarExtension({
		agentDir,
		cwd,
		botId: "analysis",
		tools: ["read", "write", "edit", "bash"],
		onMutated,
	});
	const tool = extractTool(ext, CALENDAR_TOOL_NAME);
	const created = await tool.execute(
		"b1",
		{ action: "create", kind: "event", title: "Run QC", startAt: 1000, endAt: 2000 },
		undefined,
		undefined,
		fakeCtx("child-analysis", cwd),
	);
	const itemId = (created.details as { item: { id: string } }).item.id;
	expect(events).toEqual([expect.objectContaining({ type: "schedule_updated", reason: "calendar", itemId })]);
});

it("blocks readonly, blind-review, and tainted child bots from calendar mutations", async () => {
	const root = await makeTemp();
	const [agentDir, cwd] = [join(root, "agent"), join(root, "proj")];
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(cwd, { recursive: true })]);
	const events: ScheduleUpdatedEvent[] = [];
	const onMutated = (ev: ScheduleUpdatedEvent) => events.push(ev);
	const seed = await new CalendarStore(agentDir).create(
		{ kind: "event", title: "Seed", startAt: 1000, endAt: 2000 },
		"user",
	);
	const cases = [
		{ botId: "blind-review", botName: "blind-review", tools: ["read", "grep"] },
		{ botId: "review", botName: "Reviewer", tools: ["read", "write"] },
		{ botId: "readonly", botName: "readonly-bot", tools: ["read", "write"] },
		{ botId: "analysis", tools: ["read", "write", "edit", "bash"], taintSources: ["untrusted.pdf"] },
	];
	for (const cfg of cases) {
		const ext = buildChildCalendarExtension({ agentDir, cwd, ...cfg, onMutated });
		const tool = extractTool(ext, CALENDAR_TOOL_NAME);
		await expect(
			tool.execute(
				"r1",
				{ action: "create", kind: "reminder", title: "No", dueAt: 1 },
				undefined,
				undefined,
				fakeCtx(cfg.botId, cwd),
			),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			tool.execute("r2", { action: "delete", id: seed.id }, undefined, undefined, fakeCtx(cfg.botId, cwd)),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(
			(await tool.execute("r3", { action: "list" }, undefined, undefined, fakeCtx(cfg.botId, cwd))).details,
		).toMatchObject({ count: 1 });
	}
	expect(events).toHaveLength(0);
});
