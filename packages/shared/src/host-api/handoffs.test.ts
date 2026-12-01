import { Check } from "typebox/value";
import { describe, expect, it } from "vitest";
import { BotRunRecordSchema } from "./bots";
import { channelOf } from "./define";
import { HandoffEvidenceSchema } from "./handoff-evidence";
import {
	HANDOFF_HISTORY_MAX,
	HandoffBriefInputSchema,
	HandoffRecordSchema,
	HandoffsContract,
} from "./handoffs";
import { SubagentsContract } from "./subagents";

const brief = { goal: "g", scope: "s", acceptance: "a", verification: "v", deliverables: "d" };
const evidence = [
	{ kind: "file", label: "样本信息表 第 7 行", path: "/p/samples.tsv", sheet: "Sheet1", row: 7 },
	{ kind: "contract", label: "证据清单 m1", ref: { kind: "evidence-manifest", id: "m1", revision: 2 } },
	{ kind: "check", label: "分析前检查 第 3 项", tool: "evidence_check", item: "3", outcome: "failed" },
	{ kind: "receipt", label: "阅读回执 r1", id: "r1" },
	{
		kind: "output",
		label: "$ wc -l",
		command: "wc -l x",
		excerpt: "1 x",
		truncated: false,
		sha256: "a".repeat(64),
	},
];
const record = {
	v: 1,
	handoffId: "run-1",
	runId: "run-1",
	taskId: null,
	fromBotId: "main",
	toBotId: "analysis",
	toBotName: "analysis",
	parentSessionId: "p1",
	childSessionId: "c1",
	projectDir: "/p",
	task: "Run DE",
	brief,
	createdAt: 1,
	updatedAt: 2,
	reminded: false,
	history: [
		{
			verdict: "issue",
			author: "bot",
			summary: "first",
			evidenceCount: 1,
			droppedFindings: 0,
			submittedAt: 2,
		},
		{
			verdict: "issue",
			author: "bot",
			summary: "Two names differ",
			evidenceCount: 2,
			droppedFindings: 1,
			submittedAt: 3,
		},
	],
	verdictChanged: false,
	everFlagged: true,
	report: {
		verdict: "issue",
		author: "bot",
		summary: "Two names differ",
		evidence: [evidence[0]],
		findings: [{ summary: "S5 missing", evidence: [evidence[2]] }],
		questions: [{ id: "q1", question: "Rename?", reason: "mismatch" }],
		droppedFindings: 1,
		dropped: [{ index: 1, summary: "weak", reason: "no evidence" }],
		submissions: 2,
		submittedAt: 3,
	},
	gateRefs: [{ ref: "delivery-1", at: 4 }],
};

describe("HandoffsContract", () => {
	it("names one channel per method and the change event", () => {
		expect(
			Object.keys(HandoffsContract.methods).map((method) => channelOf(HandoffsContract, method)),
		).toEqual([
			"handoffs:get",
			"handoffs:list",
			"handoffs:markHandled",
			"handoffs:signingStatus",
			"handoffs:resetSigningKey",
		]);
		expect(channelOf(HandoffsContract, "changed")).toBe("handoffs:changed");
	});

	it("T671: the handled mark is an optional {at, submittedAt}; reset needs confirm: true", () => {
		const { result } = HandoffsContract.methods.markHandled;
		expect(Check(result, { ...record, handled: { at: 2, submittedAt: 1 } })).toBe(true);
		expect(Check(result, { ...record, handled: { at: 2 } })).toBe(false);
		expect(Check(result, { ...record, handled: true })).toBe(false);
		const reset = HandoffsContract.methods.resetSigningKey.args;
		expect(Check(reset, [{ confirm: true }])).toBe(true);
		expect(Check(reset, [{ confirm: false }])).toBe(false);
		expect(Check(reset, [{}])).toBe(false);
		const status = HandoffsContract.methods.signingStatus.result;
		expect(Check(status, { state: "key-unreadable" })).toBe(true);
		expect(Check(status, { state: "broken" })).toBe(false);
	});

	it("validates get by run id and refuses path-like ids", () => {
		const { args, result } = HandoffsContract.methods.get;
		expect(Check(args, ["run-1"])).toBe(true);
		expect(Check(args, ["../x"])).toBe(false);
		expect(Check(args, [""])).toBe(false);
		expect(Check(result, record)).toBe(true);
		expect(Check(result, null)).toBe(true);
	});

	it("validates list by bot or by parent session, with paging", () => {
		const { args, result } = HandoffsContract.methods.list;
		expect(Check(args, [{ botId: "analysis" }])).toBe(true);
		expect(Check(args, [{ parentSessionId: "p1", offset: 0, limit: 200 }])).toBe(true);
		expect(Check(args, [{}])).toBe(false);
		expect(Check(args, [{ botId: "a", limit: 201 }])).toBe(false);
		expect(Check(result, { handoffs: [record], total: 1, offset: 0 })).toBe(true);
	});

	it("validates the change event and exposes no gate marking to the renderer", () => {
		expect(Check(HandoffsContract.events.changed, { handoff: record })).toBe(true);
		expect("markGateReference" in HandoffsContract.methods).toBe(false);
	});
});

describe("handoff shapes", () => {
	it("accepts the five evidence shapes, each with a non-empty label", () => {
		for (const item of evidence) expect(Check(HandoffEvidenceSchema, item)).toBe(true);
		for (const item of evidence) expect(Check(HandoffEvidenceSchema, { ...item, label: "" })).toBe(false);
		expect(Check(HandoffEvidenceSchema, { kind: "file", label: "x" })).toBe(false);
	});

	it("needs all five brief fields on a record and a host reason only as an enum", () => {
		const { goal: _goal, ...partial } = brief;
		expect(Check(HandoffRecordSchema, { ...record, brief: partial })).toBe(false);
		expect(Check(HandoffRecordSchema, { ...record, brief: { ...brief, goal: "" } })).toBe(false);
		const host = { ...record.report, author: "host", hostReason: "no-report", evidence: [], findings: [] };
		expect(Check(HandoffRecordSchema, { ...record, report: host })).toBe(true);
		expect(Check(HandoffRecordSchema, { ...record, report: { ...host, hostReason: "other" } })).toBe(false);
		expect(Check(HandoffRecordSchema, { ...record, report: { ...host, verdict: "failed" } })).toBe(false);
	});

	it("lets dispatch inputs carry a partial brief (the host names what is missing)", () => {
		expect(Check(HandoffBriefInputSchema, {})).toBe(true);
		expect(Check(HandoffBriefInputSchema, { goal: "" })).toBe(true);
		expect(Check(HandoffBriefInputSchema, { other: "x" })).toBe(false);
		const dispatch = SubagentsContract.methods.dispatch.args;
		expect(Check(dispatch, ["s1", { tasks: [{ agent: "analysis", task: "x", brief: { goal: "g" } }] }])).toBe(
			true,
		);
		expect(Check(dispatch, ["s1", { tasks: [{ agent: "scout", task: "x" }] }])).toBe(true);
	});

	it("adds an optional handoff id to run index records", () => {
		const run = {
			runId: "r1",
			botId: "analysis",
			botName: "analysis",
			source: "builtin",
			projectDir: null,
			startedAt: 1,
			status: "done",
		};
		expect(Check(BotRunRecordSchema, run)).toBe(true);
		expect(Check(BotRunRecordSchema, { ...run, handoffId: "r1" })).toBe(true);
		expect(Check(BotRunRecordSchema, { ...run, handoffId: "" })).toBe(false);
	});

	it("exposes a read-only history bounded by HANDOFF_HISTORY_MAX", () => {
		const entry = record.history[0];
		expect(Check(HandoffRecordSchema, { ...record, history: Array(HANDOFF_HISTORY_MAX).fill(entry) })).toBe(
			true,
		);
		expect(
			Check(HandoffRecordSchema, { ...record, history: Array(HANDOFF_HISTORY_MAX + 1).fill(entry) }),
		).toBe(false);
		expect(Check(HandoffRecordSchema, { ...record, history: [{ ...entry, verdict: "maybe" }] })).toBe(false);
		const { verdictChanged: _changed, ...withoutFlag } = record;
		expect(Check(HandoffRecordSchema, withoutFlag)).toBe(false);
	});

	it("T676: a report may carry candidates with sources, and the record the user's decisions", () => {
		const candidate = { kind: "research-note", title: "Note", body: "Text", sources: [evidence[3]] };
		const report = { ...record.report, candidates: [candidate] };
		const adoptions = [{ index: 0, decision: "adopted", submittedAt: 3, at: 5 }];
		expect(Check(HandoffRecordSchema, { ...record, report, adoptions })).toBe(true);
		expect(Check(HandoffRecordSchema, record)).toBe(true);
		const bad = (change: object) => ({
			...record,
			report: { ...report, candidates: [{ ...candidate, ...change }] },
		});
		expect(Check(HandoffRecordSchema, bad({ sources: [] }))).toBe(false);
		expect(Check(HandoffRecordSchema, bad({ kind: "wiki-apply" }))).toBe(false);
		expect(Check(HandoffRecordSchema, bad({ title: "" }))).toBe(false);
		const decided = (decision: string) => ({ ...record, report, adoptions: [{ ...adoptions[0], decision }] });
		expect(Check(HandoffRecordSchema, decided("written"))).toBe(false);
	});
});
