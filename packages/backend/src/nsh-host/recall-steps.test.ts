import { CONTEXT_RECALL_CUSTOM_TYPE, type SessionEvent } from "@drone/shared";
import { expect, it } from "vitest";
import type { BackendServices } from "../create-backend";
import { customAssistantMessage, customEntryRawMessage } from "../session/custom-entries";
import { bridgeHarnessEntry } from "../session/harness-entry-bridge";
import type { SessionTraces } from "../session/traces";
import { mapSessionMessages } from "./conversation-trace";
import { bridgeBackendEvents } from "./events-bridge";
import { recallSteps } from "./recall-steps";
import type { DroneEvent, ProcessTraceStep } from "./types";

type ToolStageTraceEvent = Extract<DroneEvent, { type: "tool_stage" }> & {
	steps?: ProcessTraceStep[];
};

function runLiveRecall(sessionId: string, data: unknown): ProcessTraceStep[] {
	let listener: ((sid: string, event: SessionEvent) => void) | undefined;
	const emitted: DroneEvent[] = [];
	const backend = {
		sessions: {
			onEvent: (fn: (sid: string, event: SessionEvent) => void) => {
				listener = fn;
				return () => {
					listener = undefined;
				};
			},
		},
	} as unknown as Partial<BackendServices>;
	const detach = bridgeBackendEvents(backend, (ev) => emitted.push(ev));
	try {
		const traces = { recordCustom: () => undefined } as unknown as SessionTraces;
		bridgeHarnessEntry(
			sessionId,
			{
				type: "entry_appended",
				entry: { type: "custom", customType: CONTEXT_RECALL_CUSTOM_TYPE, data, timestamp: 100 },
			} as unknown as SessionEvent,
			traces,
			(sid, derived) => listener?.(sid, derived),
		);
		return emitted
			.filter((ev): ev is ToolStageTraceEvent => ev.type === "tool_stage")
			.flatMap((ev) => ev.steps ?? []);
	} finally {
		detach();
	}
}

function runReplayRecall(data: unknown): readonly ProcessTraceStep[] {
	const raw = customEntryRawMessage({
		type: "custom",
		customType: CONTEXT_RECALL_CUSTOM_TYPE,
		data,
		timestamp: "2026-12-24T10:00:00.000Z",
	});
	const recallMsg = raw ? customAssistantMessage(raw) : null;
	const rows = mapSessionMessages([
		...(recallMsg ? [recallMsg] : []),
		{ role: "assistant", text: "完成", thinking: "", tools: [], images: [], timestamp: 200 },
	]);
	return rows[0]?.processSteps ?? [];
}

it("filters multiline commands and long bare JSON before cleanTraceText flattens or truncates them", () => {
	expect(
		recallSteps({
			durableCount: 1,
			observationCount: 2,
			knowledgeCount: 0,
			memoryTitles: [
				"Note\npython3 script.py",
				`{"payload": "${"x".repeat(180)}"}`,
				"python3 /Users/alice/run.py",
				"Python 环境约定",
			],
			knowledgeItems: [],
		}),
	).toEqual([
		{
			id: "memory",
			kind: "memory",
			label: "召回记忆",
			status: "done",
			sourceCount: 1,
			sources: [{ title: "Python 环境约定" }],
		},
	]);
});

it("keeps live events-bridge and replay mapSessionMessages steps identical on mixed payloads", () => {
	const mixedPayload = {
		durableCount: 3,
		observationCount: 2,
		knowledgeCount: 2,
		memoryTitles: [
			"Python 环境约定",
			"python3 script.py",
			"chmod +x run.sh",
			"Python 环境约定",
			"R 语言绘图标注规范",
		],
		knowledgeItems: [
			{ path: "notes/qc.md", title: "QC 阈值" },
			{ path: "notes/qc.md", title: "QC 阈值" },
		],
	};
	const live = runLiveRecall("s-recall-mixed", mixedPayload);
	expect(live).toEqual(runReplayRecall(mixedPayload));
	expect(live).toEqual([
		{
			id: "memory",
			kind: "memory",
			label: "召回记忆",
			status: "done",
			sourceCount: 2,
			sources: [{ title: "Python 环境约定" }, { title: "R 语言绘图标注规范" }],
		},
		{
			id: "knowledge",
			kind: "knowledge",
			label: "读取知识库",
			status: "done",
			sourceCount: 1,
			sources: [{ title: "QC 阈值", path: "notes/qc.md" }],
		},
	]);
});

it("omits empty memory steps across both live and replay paths when all memoryTitles are noisy", () => {
	const allNoisyPayload = {
		durableCount: 0,
		observationCount: 2,
		knowledgeCount: 0,
		memoryTitles: ["python3 script.py", "chmod +x run.sh", "cd /tmp && ls"],
		knowledgeItems: [],
	};
	expect(runLiveRecall("s-recall-noisy", allNoisyPayload)).toEqual([]);
	expect(runReplayRecall(allNoisyPayload)).toEqual([]);

	const noisyMemWithKnowledge = {
		durableCount: 1,
		observationCount: 1,
		knowledgeCount: 1,
		memoryTitles: ["python3 script.py", "```bash\nls\n```"],
		knowledgeItems: [{ path: "notes/qc.md", title: "QC 阈值" }],
	};
	const liveKnowledgeOnly = runLiveRecall("s-recall-know", noisyMemWithKnowledge);
	expect(liveKnowledgeOnly).toEqual(runReplayRecall(noisyMemWithKnowledge));
	expect(liveKnowledgeOnly).toEqual([
		{
			id: "knowledge",
			kind: "knowledge",
			label: "读取知识库",
			status: "done",
			sourceCount: 1,
			sources: [{ title: "QC 阈值", path: "notes/qc.md" }],
		},
	]);
});

it("forwards top-level and recallRerank degradedToLexical + reason across live and replay paths", () => {
	const topLevelPayload = {
		durableCount: 1,
		observationCount: 0,
		knowledgeCount: 1,
		memoryTitles: ["Python 环境约定"],
		knowledgeItems: [{ path: "notes/qc.md", title: "QC 阈值" }],
		degradedToLexical: true,
		embeddingUnavailableReason: "not-installed\n/Users/alice/secret.onnx",
	};
	const liveTop = runLiveRecall("s-recall-degraded-top", topLevelPayload);
	expect(liveTop).toEqual(runReplayRecall(topLevelPayload));
	expect(liveTop).toEqual([
		{
			id: "memory",
			kind: "memory",
			label: "召回记忆",
			status: "done",
			sourceCount: 1,
			sources: [{ title: "Python 环境约定" }],
			degradedToLexical: true,
			embeddingUnavailableReason: "not-installed [本地路径]",
		},
		{
			id: "knowledge",
			kind: "knowledge",
			label: "读取知识库",
			status: "done",
			sourceCount: 1,
			sources: [{ title: "QC 阈值", path: "notes/qc.md" }],
			degradedToLexical: true,
			embeddingUnavailableReason: "not-installed [本地路径]",
		},
	]);

	const rerankPayload = {
		durableCount: 1,
		observationCount: 0,
		knowledgeCount: 0,
		memoryTitles: ["实验记录规范"],
		knowledgeItems: [],
		recallRerank: {
			totalCandidates: 4,
			keptCount: 1,
			degradedToLexical: true,
			embeddingUnavailableReason: "worker-timeout",
		},
	};
	const liveRerank = runLiveRecall("s-recall-degraded-rerank", rerankPayload);
	expect(liveRerank).toEqual(runReplayRecall(rerankPayload));
	expect(liveRerank).toEqual([
		{
			id: "memory",
			kind: "memory",
			label: "召回记忆",
			status: "done",
			sourceCount: 1,
			sources: [{ title: "实验记录规范" }],
			degradedToLexical: true,
			embeddingUnavailableReason: "worker-timeout",
		},
	]);
});

it("emits a compact degraded step when memoryCount and knowledgeCount are both 0", () => {
	expect(
		recallSteps({
			durableCount: 0,
			observationCount: 0,
			knowledgeCount: 0,
			memoryTitles: [],
			knowledgeItems: [],
			degradedToLexical: true,
			embeddingUnavailableReason: "not-installed",
		}),
	).toEqual([
		{
			id: "memory",
			kind: "memory",
			label: "关键词检索",
			status: "done",
			sourceCount: 0,
			degradedToLexical: true,
			embeddingUnavailableReason: "not-installed",
		},
	]);

	const zeroCountV2Payload = {
		durableCount: 0,
		observationCount: 0,
		knowledgeCount: 0,
		memoryTitles: [],
		knowledgeItems: [],
		recallRerank: {
			totalCandidates: 2,
			keptCount: 0,
			degradedToLexical: true,
			embeddingUnavailableReason: "not-installed",
		},
	};
	const liveZero = runLiveRecall("s-recall-degraded-zero", zeroCountV2Payload);
	expect(liveZero).toEqual(runReplayRecall(zeroCountV2Payload));
	expect(liveZero).toEqual([
		{
			id: "memory",
			kind: "memory",
			label: "关键词检索",
			status: "done",
			sourceCount: 0,
			degradedToLexical: true,
			embeddingUnavailableReason: "not-installed",
		},
	]);
});

it("omits degradedToLexical and embeddingUnavailableReason when recall is not degraded", () => {
	const steps = recallSteps({
		durableCount: 1,
		observationCount: 0,
		knowledgeCount: 0,
		memoryTitles: ["普通记忆"],
		knowledgeItems: [],
		degradedToLexical: false,
		embeddingUnavailableReason: "ignored-when-not-degraded",
	});
	expect(steps).toEqual([
		{
			id: "memory",
			kind: "memory",
			label: "召回记忆",
			status: "done",
			sourceCount: 1,
			sources: [{ title: "普通记忆" }],
		},
	]);
	expect(Object.hasOwn(steps[0] ?? {}, "degradedToLexical")).toBe(false);
	expect(Object.hasOwn(steps[0] ?? {}, "embeddingUnavailableReason")).toBe(false);
});

it("falls back to recallRerank.embeddingUnavailableReason when top-level reason is whitespace-only", () => {
	const steps = recallSteps({
		durableCount: 1,
		observationCount: 0,
		knowledgeCount: 0,
		memoryTitles: ["空白原因回退"],
		knowledgeItems: [],
		degradedToLexical: true,
		embeddingUnavailableReason: "   \n\t  ",
		recallRerank: {
			totalCandidates: 3,
			keptCount: 1,
			degradedToLexical: true,
			embeddingUnavailableReason: "rerank-fallback-reason",
		},
	});
	expect(steps[0]).toMatchObject({
		degradedToLexical: true,
		embeddingUnavailableReason: "rerank-fallback-reason",
	});
});
