import { createEventBus } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	answerLabToolsRemotePolicy,
	answerLabToolsSshHosts,
	answerPiCoreAsk,
	LAB_TOOLS_REMOTE_POLICY_TOPIC,
	LAB_TOOLS_SSH_HOSTS_TOPIC,
	PI_CORE_ASK_TOPIC,
} from "../src/extensions/host-bus-handlers";
import { AskGate } from "../src/session/ask-gate";
import { activateAllowedDeferredTools } from "../src/tools/subagent/child-extensions";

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
});
