import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DECISION_CORPUS_CHANNEL,
	type DecisionCorpusEvent,
	MEMORY_PROPOSAL_CHANNEL,
} from "@gyoungwe/drone-harness";
import { afterEach, describe, expect, it } from "vitest";
import { CORPUS_DIR_NAME, parseCorpusJsonl } from "../src/decisions/corpus-store";
import { createDecisionPoint } from "../src/decisions/decision-point";
import { attachHarnessDecisionBridge } from "../src/extensions/harness-decision-bridge";
import { HarnessHost } from "../src/extensions/harness-host";
import type { EventBus } from "../src/session-engine/sdk";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeBus(): EventBus {
	const listeners = new Map<string, Set<(payload: unknown) => void>>();
	return {
		on: (channel, fn) => {
			const set = listeners.get(channel) ?? new Set();
			set.add(fn);
			listeners.set(channel, set);
			return () => {
				set.delete(fn);
			};
		},
		emit: (channel, payload) => {
			for (const fn of [...(listeners.get(channel) ?? [])]) fn(payload);
		},
	};
}

function emitFeedbackCorpusEvents(bus: EventBus): void {
	bus.emit(DECISION_CORPUS_CHANNEL, {
		v: 1,
		traceId: "host-mem-1",
		question: "memory-write-gate.v1",
		input: {
			userSummary: "save token sk-secret-1234567890123456",
			assistantSummary: "ok",
			toolsUsed: "",
		},
		jev: { model: "typesafe/jev-latest", source: "model", verdicts: { worthMemory: [true, 0.91] } },
		rawMinConfidence: 0.91,
	} satisfies DecisionCorpusEvent);
	bus.emit(MEMORY_PROPOSAL_CHANNEL, {
		v: 1,
		traceId: "host-mem-1",
		worthMemory: true,
		worthVault: false,
	});
	bus.emit(DECISION_CORPUS_CHANNEL, {
		v: 1,
		traceId: "host-bot-1",
		question: "bot-dispatch.v1",
		input: { request: "run qc", candidates: "analysis/qc" },
		jev: { model: "typesafe/jev-latest", source: "model", verdicts: { route: ["analysis/qc", 0.88] } },
		rawMinConfidence: 0.88,
	} satisfies DecisionCorpusEvent);
}

describe("Wave U1: HarnessHost decision feedback wiring", () => {
	it("persists 0600 scrubbed userAction outcomes via resolveDecisionOutcome and clears pending queue", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "drone-u1-host-feedback-"));
		dirs.push(agentDir);
		const bus = makeBus();
		const point = createDecisionPoint({ agentDir: () => agentDir });
		await point.saveSettings({ enabled: true, corpusCaptureEnabled: true });

		const host = new HarnessHost({
			roots: () => [],
			agentDir: () => agentDir,
			keyProtector: () => undefined,
		});
		host.setDecisionModel(point);
		const detach = attachHarnessDecisionBridge(bus, "sess-host", "/work/rna", host.deps());
		try {
			emitFeedbackCorpusEvents(bus);
			await new Promise((r) => setTimeout(r, 80));

			expect(host.listPendingMemoryProposals().map((p) => p.traceId)).toEqual(["host-mem-1"]);
			expect(
				await host.resolveDecisionOutcome("memory-write-gate.v1", "host-mem-1", { userAction: "accepted" }),
			).toBe(true);
			expect(host.listPendingMemoryProposals()).toEqual([]);
			expect(
				await host.resolveDecisionOutcome("bot-dispatch.v1", "host-bot-1", { userAction: "rejected" }),
			).toBe(true);

			const memFile = join(agentDir, "drone", CORPUS_DIR_NAME, "memory-write-gate.v1.jsonl");
			const botFile = join(agentDir, "drone", CORPUS_DIR_NAME, "bot-dispatch.v1.jsonl");
			if (process.platform !== "win32") {
				expect(statSync(memFile).mode & 0o777).toBe(0o600);
				expect(statSync(botFile).mode & 0o777).toBe(0o600);
			}
			const memRaw = readFileSync(memFile, "utf8");
			expect(memRaw).not.toContain("sk-secret-1234567890123456");
			expect(parseCorpusJsonl(memRaw)[0]?.outcome).toMatchObject({ userAction: "accepted" });
			expect(parseCorpusJsonl(readFileSync(botFile, "utf8"))[0]?.outcome).toMatchObject({
				userAction: "rejected",
			});
		} finally {
			detach();
		}
	});
});
