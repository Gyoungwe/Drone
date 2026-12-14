import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type CapabilityEntry, canonicalMcpServerName } from "./entries.ts";
import type { RouterState } from "./router.ts";

type Entry = Pick<CapabilityEntry, "kind" | "name" | "origin"> & { tools: readonly string[] };

export interface CapabilityRealtimeEvent {
	v: 1;
	turnId: string;
	kind: string;
	name: string;
	source: string;
	count: number;
	status: "running" | "done" | "error";
}

export interface CapabilityAggregatedRecord extends CapabilityRealtimeEvent {
	okCount: number;
	errorCount: number;
	cancelledCount: number;
	pendingCount: number;
	firstAt: number;
	lastAt: number;
}

interface Tally {
	kind: string;
	name: string;
	source: string;
	count: number;
	okCount: number;
	errorCount: number;
	cancelledCount: number;
	pendingCount: number;
	firstAt: number;
	lastAt: number;
	dirty: boolean;
}

const active = new WeakMap<ExtensionAPI, ReturnType<typeof tracker>>();
const channel = "drone:capability/loaded/v1";
const identifier = /^[\p{L}\p{N}_.@-]{1,80}$/u;
const MCP_TOOL_RE = /^mcp__([^_].*?)__(.+)$/;

function statusOf(
	tally: Pick<Tally, "pendingCount" | "errorCount" | "cancelledCount">,
): "running" | "done" | "error" {
	if (tally.pendingCount > 0) return "running";
	if (tally.errorCount > 0 || tally.cancelledCount > 0) return "error";
	return "done";
}

function resolveEntryForTool(
	tool: string,
	entries: readonly Entry[],
): { entry: Entry; displayName: string } | undefined {
	const mcpMatch = tool.match(MCP_TOOL_RE);
	if (mcpMatch?.[1] && mcpMatch[2]) {
		const rawServer = mcpMatch[1];
		const shortName = mcpMatch[2];
		const canon = canonicalMcpServerName(rawServer);
		const matched = entries.find(
			(item) =>
				item.kind === "mcp" && (item.tools.includes(tool) || canonicalMcpServerName(item.name) === canon),
		);
		return {
			entry: matched ?? { kind: "mcp", name: rawServer, origin: rawServer, tools: [tool] },
			displayName: shortName,
		};
	}
	const entry =
		entries.find((item) => item.kind === "connector" && item.tools.includes(tool)) ??
		entries.find((item) => item.tools.includes(tool));
	if (!entry) return undefined;
	return { entry, displayName: tool };
}

function createTally(kind: string, name: string, source: string, ts: number): Tally {
	return {
		kind,
		name,
		source,
		count: 0,
		okCount: 0,
		errorCount: 0,
		cancelledCount: 0,
		pendingCount: 0,
		firstAt: ts,
		lastAt: ts,
		dirty: true,
	};
}

function toRealtimeEvent(turnId: string, tally: Tally): CapabilityRealtimeEvent {
	return {
		v: 1,
		turnId,
		kind: tally.kind,
		name: tally.name,
		source: tally.source,
		count: tally.count,
		status: statusOf(tally),
	};
}

function toAggregatedRecord(turnId: string, tally: Tally): CapabilityAggregatedRecord {
	return {
		...toRealtimeEvent(turnId, tally),
		okCount: tally.okCount,
		errorCount: tally.errorCount,
		cancelledCount: tally.cancelledCount,
		pendingCount: tally.pendingCount,
		firstAt: tally.firstAt,
		lastAt: tally.lastAt,
	};
}

export function tracker(
	publish: (data: CapabilityRealtimeEvent) => void,
	persist?: (data: CapabilityAggregatedRecord) => void,
	now: () => number = Date.now,
) {
	const turnId = randomUUID();
	const calls = new Map<string, (error: boolean, cancelled?: boolean) => void>();
	const tallies = new Map<string, Tally>();

	function begin(entry: Entry, name: string) {
		const kind = entry.kind === "tool" ? "extension-tool" : entry.kind;
		const origin = kind === "mcp" ? entry.name : entry.origin.replace(/^npm:(?:@[^/]+\/)?/, "");
		const source = identifier.test(origin) ? origin : kind;
		if (!identifier.test(name)) return;
		const key = JSON.stringify([source, kind, name]);
		const ts = now();
		const tally = tallies.get(key) ?? createTally(kind, name, source, ts);
		tallies.set(key, tally);
		tally.count += 1;
		tally.pendingCount += 1;
		tally.lastAt = ts;
		tally.dirty = true;
		publish(toRealtimeEvent(turnId, tally));
		let finished = false;
		return (error: boolean, cancelled = false) => {
			if (finished) return;
			finished = true;
			tally.pendingCount = Math.max(0, tally.pendingCount - 1);
			if (cancelled) tally.cancelledCount += 1;
			else if (error) tally.errorCount += 1;
			else tally.okCount += 1;
			tally.lastAt = now();
			tally.dirty = true;
			publish(toRealtimeEvent(turnId, tally));
		};
	}

	function flush(): CapabilityAggregatedRecord[] {
		const flushed: CapabilityAggregatedRecord[] = [];
		for (const tally of tallies.values()) {
			if (!tally.dirty) continue;
			tally.dirty = false;
			const record = toAggregatedRecord(turnId, tally);
			flushed.push(record);
			persist?.(record);
		}
		return flushed;
	}

	return {
		turnId,
		begin,
		start(id: string, tool: string, entries: readonly Entry[]) {
			if (calls.has(id)) return;
			const resolved = resolveEntryForTool(tool, entries);
			if (!resolved) return;
			const end = begin(resolved.entry, resolved.displayName);
			if (end) calls.set(id, end);
		},
		end(id: string, error: boolean, cancelled = false) {
			calls.get(id)?.(error, cancelled);
			calls.delete(id);
		},
		flush,
	};
}

export function trackSkills(
	pi: ExtensionAPI,
	entries: readonly Entry[],
	names: string[],
	append: () => void,
) {
	const turn = active.get(pi);
	const done = entries
		.filter((item) => item.kind === "skill" && names.includes(item.name))
		.map((item) => turn?.begin(item, item.name));
	try {
		append();
	} catch (error) {
		for (const finish of done) finish?.(true);
		throw error;
	}
	for (const finish of done) finish?.(false);
}

export function watchCapabilities(pi: ExtensionAPI, state: RouterState) {
	const flushAndClear = () => {
		active.get(pi)?.flush();
		active.delete(pi);
	};
	pi.on("before_agent_start", () => {
		active.get(pi)?.flush();
		active.set(
			pi,
			tracker(
				(data) => {
					pi.events.emit(channel, data);
				},
				(aggregated) => {
					pi.appendEntry(channel, aggregated);
				},
			),
		);
	});
	pi.on("tool_execution_start", (event) =>
		active.get(pi)?.start(event.toolCallId, event.toolName, state.entries),
	);
	pi.on("tool_execution_end", (event) => {
		const cancelled = Boolean(
			(event as { cancelled?: unknown; aborted?: unknown }).cancelled ||
				(event as { aborted?: unknown }).aborted,
		);
		active.get(pi)?.end(event.toolCallId, event.isError, cancelled);
	});
	pi.on("agent_end", flushAndClear);
	pi.on("session_shutdown", flushAndClear);
}
