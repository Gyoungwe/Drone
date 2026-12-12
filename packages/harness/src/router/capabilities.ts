import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CapabilityEntry } from "./entries.ts";
import type { RouterState } from "./router.ts";

type Entry = Pick<CapabilityEntry, "kind" | "name" | "origin"> & { tools: readonly string[] };
const active = new WeakMap<ExtensionAPI, ReturnType<typeof tracker>>();
const channel = "drone:capability/loaded/v1";
const identifier = /^[\p{L}\p{N}_.@-]{1,80}$/u;

export function tracker(publish: (data: object) => void) {
	const turnId = randomUUID();
	const calls = new Map<string, (error: boolean) => void>();
	const counts = new Map<string, { count: number; pending: number; failed: boolean }>();
	function begin(entry: Entry, name: string) {
		const kind = entry.kind === "tool" ? "extension-tool" : entry.kind;
		const origin = kind === "mcp" ? entry.name : entry.origin.replace(/^npm:(?:@[^/]+\/)?/, "");
		const source = identifier.test(origin) ? origin : kind;
		if (!identifier.test(name)) return;
		const key = JSON.stringify([source, kind, name]);
		const tally = counts.get(key) ?? { count: 0, pending: 0, failed: false };
		counts.set(key, tally);
		tally.count++;
		tally.pending++;
		const send = () =>
			publish({
				v: 1,
				turnId,
				kind,
				name,
				source,
				count: tally.count,
				status: tally.pending ? "running" : tally.failed ? "error" : "done",
			});
		send();
		return (error: boolean) => {
			tally.failed ||= error;
			tally.pending--;
			send();
		};
	}
	return {
		begin,
		start(id: string, tool: string, entries: readonly Entry[]) {
			const entry =
				entries.find((item) => item.kind === "connector" && item.tools.includes(tool)) ??
				entries.find((item) => item.tools.includes(tool));
			if (!entry || calls.has(id)) return;
			const end = begin(entry, entry.kind === "mcp" ? tool.replace(/^mcp__.+?__/, "") : tool);
			if (end) calls.set(id, end);
		},
		end(id: string, error: boolean) {
			calls.get(id)?.(error);
			calls.delete(id);
		},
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
	pi.on("before_agent_start", () => {
		active.set(
			pi,
			tracker((data) => {
				pi.events.emit(channel, data);
				pi.appendEntry(channel, data);
			}),
		);
	});
	pi.on("tool_execution_start", (event) =>
		active.get(pi)?.start(event.toolCallId, event.toolName, state.entries),
	);
	pi.on("tool_execution_end", (event) => active.get(pi)?.end(event.toolCallId, event.isError));
	pi.on("agent_end", () => {
		active.delete(pi);
	});
}
