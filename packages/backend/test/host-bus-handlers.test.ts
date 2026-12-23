import { createEventBus } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createChildEventBus } from "../src/extensions/child-event-bus";
import {
	answerLabToolsRemotePolicy,
	answerLabToolsSshHosts,
	answerPiCoreAsk,
	LAB_TOOLS_REMOTE_POLICY_TOPIC,
	LAB_TOOLS_SSH_HOSTS_TOPIC,
	PI_CORE_ASK_TOPIC,
} from "../src/extensions/host-bus-handlers";
import { AskGate } from "../src/session/ask-gate";
import {
	activateAllowedDeferredTools,
	childExtensionOptions,
	MAX_DIRECT_CHILD_TOOLS,
} from "../src/tools/subagent/child-extensions";
import { ChildPermissionContextRegistry } from "../src/tools/subagent/child-permission-context";

const SAMPLE_QUESTIONS = [
	{ id: "q1", label: "Q1", prompt: "Pick", type: "single", options: [{ value: "a", label: "A" }] },
];

describe("answerPiCoreAsk (T764)", () => {
	it("rejects mismatched sessionId and bridges matching requests to AskGate", async () => {
		const bus = createEventBus();
		const requests: Array<{ id: string }> = [];
		const gate = new AskGate((req) => {
			requests.push(req);
			return true;
		});
		gate.bindSession("sess-1");
		answerPiCoreAsk(bus, { askGate: gate });

		const wrongClaim = vi.fn(() => true);
		bus.emit(PI_CORE_ASK_TOPIC, {
			v: 1,
			sessionId: "sess-other",
			toolCallId: "tc-0",
			questions: SAMPLE_QUESTIONS,
			claim: wrongClaim,
			reply: vi.fn(),
		});
		expect(wrongClaim).not.toHaveBeenCalled();

		let claimed = false;
		const replyPromise = new Promise<unknown>((resolve) => {
			bus.emit(PI_CORE_ASK_TOPIC, {
				v: 1,
				sessionId: "sess-1",
				toolCallId: "tc-1",
				title: "Clarify",
				questions: SAMPLE_QUESTIONS,
				claim: () => {
					claimed = true;
					return true;
				},
				reply: (res: unknown) => {
					resolve(res);
					return true;
				},
			});
		});
		expect(claimed).toBe(true);
		expect(requests).toHaveLength(1);
		gate.respond(requests[0].id, { kind: "answer", mode: "submit", answers: { q1: { values: ["a"] } } });
		expect(await replyPromise).toEqual({
			kind: "answer",
			mode: "submit",
			answers: { q1: { values: ["a"] } },
		});
	});
});

describe("answerPiCoreAsk edge boundaries", () => {
	it("does not claim unbound AskGate and rejects missing sessionId when bound", () => {
		const bus = createEventBus();
		const unboundGate = new AskGate(() => true);
		answerPiCoreAsk(bus, { askGate: unboundGate });
		const unboundClaim = vi.fn(() => true);
		bus.emit(PI_CORE_ASK_TOPIC, {
			v: 1,
			sessionId: "sess-1",
			toolCallId: "tc-unbound",
			questions: SAMPLE_QUESTIONS,
			claim: unboundClaim,
			reply: vi.fn(),
		});
		expect(unboundClaim).not.toHaveBeenCalled();

		unboundGate.bindSession("sess-1");
		const missingSidClaim = vi.fn(() => true);
		bus.emit(PI_CORE_ASK_TOPIC, {
			v: 1,
			toolCallId: "tc-missing-sid",
			questions: SAMPLE_QUESTIONS,
			claim: missingSidClaim,
			reply: vi.fn(),
		});
		expect(missingSidClaim).not.toHaveBeenCalled();
	});

	it("settles cleanly on AskGate.dispose() and synchronous ask() throw", async () => {
		const bus = createEventBus();
		const gate = new AskGate(() => true);
		gate.bindSession("sess-1");
		answerPiCoreAsk(bus, { askGate: gate });

		const disposeReplies: unknown[] = [];
		const disposePromise = new Promise<unknown>((resolve) => {
			bus.emit(PI_CORE_ASK_TOPIC, {
				v: 1,
				sessionId: "sess-1",
				toolCallId: "tc-dispose",
				questions: SAMPLE_QUESTIONS,
				claim: () => true,
				reply: (res: unknown) => {
					disposeReplies.push(res);
					resolve(res);
					return true;
				},
			});
		});
		gate.dispose();
		expect(await disposePromise).toEqual({ kind: "cancel" });
		expect(disposeReplies).toHaveLength(1);

		const throwBus = createEventBus();
		answerPiCoreAsk(throwBus, {
			askGate: {
				boundSessionId: () => "sess-1",
				ask: () => {
					throw new Error("sync boom");
				},
			},
		});
		const syncReplies: unknown[] = [];
		throwBus.emit(PI_CORE_ASK_TOPIC, {
			v: 1,
			sessionId: "sess-1",
			toolCallId: "tc-sync",
			questions: SAMPLE_QUESTIONS,
			claim: () => true,
			reply: (res: unknown) => {
				syncReplies.push(res);
				return true;
			},
		});
		expect(syncReplies).toEqual([{ kind: "cancel" }]);
	});
});

describe("child bot ask origin", () => {
	it("carries the registered bot and task summary into the parent AskGate request", async () => {
		const bus = createEventBus();
		const contexts = new ChildPermissionContextRegistry();
		contexts.register("child-1", {
			parentSessionId: "sess-1",
			depth: 1,
			botName: "analysis",
			effectiveMode: "default",
			taskSummary: "Inspect the remote workflow logs",
		});
		const requests: Array<{
			id: string;
			title?: string;
			source?: { botName: string; taskSummary?: string };
		}> = [];
		const gate = new AskGate((request) => {
			requests.push(request);
			return true;
		});
		gate.bindSession("sess-1");
		const childBus = createChildEventBus(bus, "child-1");
		answerPiCoreAsk(bus, {
			askGate: gate,
			allowChildSession: true,
			childContext: (sessionId) => contexts.get(sessionId),
		});

		const reply = new Promise<unknown>((resolve) => {
			childBus.emit(PI_CORE_ASK_TOPIC, {
				v: 1,
				sessionId: "sess-1",
				toolCallId: "tc-child",
				title: "Need a choice",
				questions: SAMPLE_QUESTIONS,
				claim: () => true,
				reply: resolve,
			});
		});
		expect(requests[0]).toMatchObject({
			sessionId: "sess-1",
			title: "[analysis] Need a choice",
			source: { botName: "analysis", taskSummary: "Inspect the remote workflow logs" },
		});
		gate.respond(requests[0]?.id ?? "", { kind: "cancel" });
		expect(await reply).toEqual({ kind: "cancel" });
	});
});

describe("pi-lab-tools bus handlers (T766)", () => {
	it("bridges pi-lab-tools:ssh-hosts/v1 to registered hosts", async () => {
		const bus = createEventBus();
		answerLabToolsSshHosts(bus, async () => [{ alias: "hpc", displayName: "HPC", kind: "ssh" }]);
		let claimed = false;
		const hosts = await new Promise<unknown>((resolve) => {
			bus.emit(LAB_TOOLS_SSH_HOSTS_TOPIC, {
				v: 1,
				claim: () => {
					claimed = true;
				},
				reply: resolve,
			});
		});
		expect(claimed).toBe(true);
		expect(hosts).toEqual([{ alias: "hpc", displayName: "HPC", kind: "ssh" }]);
	});

	it("ignores pi-lab-tools:remote-policy/v1 from a mismatched sessionId", () => {
		const bus = createEventBus();
		answerLabToolsRemotePolicy(bus, {
			agentDir: "/nonexistent",
			mode: () => "default",
			expectedSessionId: () => "sess-1",
		});
		const claim = vi.fn();
		bus.emit(LAB_TOOLS_REMOTE_POLICY_TOPIC, {
			v: 1,
			tool: "ssh",
			command: "ls",
			host: "hpc",
			sessionId: "sess-other",
			claim,
			reply: vi.fn(),
		});
		expect(claim).not.toHaveBeenCalled();
	});
});

describe("pi-lab-tools remote-policy fail-closed boundaries", () => {
	it("fails closed on undeclared tool, missing confirm on ask, and missing sessionId", async () => {
		const bus = createEventBus();
		answerLabToolsRemotePolicy(bus, {
			agentDir: "/nonexistent",
			mode: () => "default",
			expectedSessionId: () => "sess-1",
		});

		// Missing sessionId is ignored when expectedSessionId is set and !allowChildSession.
		const missingClaim = vi.fn();
		bus.emit(LAB_TOOLS_REMOTE_POLICY_TOPIC, {
			v: 1,
			tool: "ssh",
			command: "ls",
			host: "hpc",
			claim: missingClaim,
			reply: vi.fn(),
		});
		expect(missingClaim).not.toHaveBeenCalled();

		// Undeclared third-party tool name is claimed and denied fail-closed.
		let undeclaredVerdict: unknown;
		bus.emit(LAB_TOOLS_REMOTE_POLICY_TOPIC, {
			v: 1,
			tool: "forged_third_party_tool",
			command: "ls",
			host: "hpc",
			sessionId: "sess-1",
			claim: () => undefined,
			reply: (v: unknown) => {
				undeclaredVerdict = v;
			},
		});
		expect(undeclaredVerdict).toMatchObject({ action: "deny" });

		// Irreversible / ask verdict without interactive confirm must fail closed (deny).
		let unattendedVerdict: unknown;
		bus.emit(LAB_TOOLS_REMOTE_POLICY_TOPIC, {
			v: 1,
			tool: "ssh",
			command: "FOO=1 echo ok && rm /data/file.bam",
			host: "hpc",
			sessionId: "sess-1",
			claim: () => undefined,
			reply: (v: unknown) => {
				unattendedVerdict = v;
			},
		});
		expect(unattendedVerdict).toMatchObject({ action: "deny" });
	});
});

describe("activateAllowedDeferredTools (bot child deferred tool compatibility)", () => {
	it("activates registered deferred tools present in the bot allowlist without activating unlisted ones", () => {
		let active = ["read", "set_status"];
		const session = {
			getAllTools: () => [
				{ name: "read" },
				{ name: "set_status" },
				{ name: "research_search_sources" },
				{ name: "knowledge_search" },
				{ name: "ssh" },
				{ name: "unlisted_deferred" },
			],
			getActiveToolNames: () => [...active],
			setActiveToolsByName: (names: string[]) => {
				active = [...names];
			},
		};
		const added = activateAllowedDeferredTools(session, [
			"read",
			"research_search_sources",
			"knowledge_search",
			"ssh",
		]);
		expect(added).toEqual(["research_search_sources", "knowledge_search", "ssh"]);
		expect(active).toEqual(["read", "set_status", "research_search_sources", "knowledge_search", "ssh"]);
	});

	it("caps direct child tools at 8 while reserving tool_search and codemode slots", () => {
		expect(MAX_DIRECT_CHILD_TOOLS).toBe(8);
		let active = ["read", "grep", "find", "ls", "write", "edit", "bash", "contact_supervisor"];
		const all = [...active, "bot_report", "analysis_run", "tool_search", "codemode"];
		const session = {
			getAllTools: () => all.map((name) => ({ name })),
			getActiveToolNames: () => [...active],
			setActiveToolsByName: (names: string[]) => {
				active = [...names];
			},
		};
		activateAllowedDeferredTools(session, all);
		expect(active).toHaveLength(8);
		expect(active).toEqual([
			"read",
			"grep",
			"write",
			"edit",
			"bash",
			"bot_report",
			"tool_search",
			"codemode",
		]);
		expect(active).not.toContain("analysis_run");
	});
});

describe("childExtensionOptions tool_search reservation", () => {
	it("reserves tool_search in childExtensionsOverride so displaced extension tools become deferred", () => {
		const tools = [
			"read",
			"grep",
			"find",
			"ls",
			"contact_supervisor",
			"bot_report",
			"subagent",
			"memory_save",
			"literature_search",
		];
		const opts = childExtensionOptions({
			cwd: "/tmp",
			agentDir: "/tmp",
			settings: {} as never,
			botId: "literature",
			tools,
			allow: undefined,
			bundled: [
				{
					key: "pi-core",
					name: "@gyoungwe/pi-core",
					root: "/tmp/pi-core",
					entries: ["/tmp/pi-core/index.readonly.js"],
				} as never,
			],
		});
		const extTools = new Map<string, { definition: { name: string; exposure: string } }>([
			["memory_save", { definition: { name: "memory_save", exposure: "direct" } }],
			["bot_report", { definition: { name: "bot_report", exposure: "direct" } }],
			["literature_search", { definition: { name: "literature_search", exposure: "direct" } }],
		]);
		expect(opts.extensionsOverride).toBeTypeOf("function");
		opts.extensionsOverride?.({
			extensions: [{ resolvedPath: "/tmp/pi-core/index.readonly.js", tools: extTools }],
			errors: [],
		} as never);
		expect(extTools.get("bot_report")?.definition.exposure).toBe("direct");
		expect(extTools.get("memory_save")?.definition.exposure).toBe("deferred");
		expect(extTools.get("literature_search")?.definition.exposure).toBe("deferred");
	});
});
