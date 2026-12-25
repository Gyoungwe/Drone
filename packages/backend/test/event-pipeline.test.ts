import type { SessionEvent } from "@drone/shared";
import { describe, expect, it } from "vitest";
import type { SilentTruncationReport } from "../src/session/local-endpoint";
import {
	createEventPipeline,
	createSilentTruncationStage,
	runEventPipeline,
	type Stage,
} from "../src/session-engine/event-pipeline";

type Context = { seen: string[] };
const stage = (
	name: string,
	run: Stage<number, Context>["run"],
	failMode: Stage<number, Context>["failMode"] = "closed",
): Stage<number, Context> => ({ name, run, failMode });

describe("event pipeline", () => {
	it("runs stages in declaration order", () => {
		const order: string[] = [];
		const stages = [1, 2, 3].map((n) =>
			stage(String(n), (event) => {
				order.push(String(n));
				return event + 1;
			}),
		);
		expect(runEventPipeline(stages, 0, { seen: [] })).toBe(3);
		expect(order).toEqual(["1", "2", "3"]);
	});

	it.each([
		{ name: "publication", failMode: "closed" as const, expected: null, laterRuns: false },
		{ name: "trace", failMode: "open" as const, expected: 5, laterRuns: true },
	])("$name failure follows its $failMode policy", ({ name, failMode, expected, laterRuns }) => {
		const ran: number[] = [];
		const failures: Array<{ stage: string; event: number; context: Context; error: unknown }> = [];
		const result = createEventPipeline(
			[
				stage(
					name,
					() => {
						throw new Error(`${name} failed`);
					},
					failMode,
				),
				stage("next", (event) => {
					ran.push(event);
					return event + 2;
				}),
			],
			{
				onError: (failure) => failures.push(failure),
			},
		).run(3, { seen: [] });

		expect(result).toBe(expected);
		expect(ran).toEqual(laterRuns ? [3] : []);
		expect(failures).toHaveLength(failMode === "open" ? 1 : 0);
		if (failMode === "open") {
			expect(failures[0]).toMatchObject({ stage: { name }, event: 3, context: { seen: [] } });
			expect(failures[0]?.error).toBeInstanceOf(Error);
		}
	});

	it("a stage returning null suppresses downstream stages", () => {
		const ran: string[] = [];
		const result = createEventPipeline([
			stage("filter", () => null),
			stage("downstream", (event) => {
				ran.push(String(event));
				return event;
			}),
		]).run(1, { seen: [] });
		expect(result).toBeNull();
		expect(ran).toEqual([]);
	});
});

describe("silent context truncation stage", () => {
	const assistantEnd = (input: number): SessionEvent =>
		({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input } },
		}) as unknown as SessionEvent;

	it("emits structured warning when estimatedInput=10000 and usage.input=500", () => {
		const alerts: Array<{ sid: string; report: SilentTruncationReport }> = [];
		const pipeline = createEventPipeline<SessionEvent, string>([
			createSilentTruncationStage({
				estimateInputTokens: () => 10_000,
				onTruncation: (sid, report) => alerts.push({ sid, report }),
			}),
		]);
		const event = assistantEnd(500);
		expect(pipeline.run(event, "s1")).toBe(event);
		expect(alerts).toHaveLength(1);
		expect(alerts[0]?.sid).toBe("s1");
		expect(alerts[0]?.report.estimatedInputTokens).toBe(10_000);
		expect(alerts[0]?.report.reportedInputTokens).toBe(500);
		expect(alerts[0]?.report.message).toContain("num_ctx");
		expect(alerts[0]?.report.message).toContain("/compact");
	});

	it("does not warn when usage.input=9500 or estimatedInput=2000", () => {
		const alerts: SilentTruncationReport[] = [];
		const healthy = createEventPipeline<SessionEvent, string>([
			createSilentTruncationStage({
				estimateInputTokens: () => 10_000,
				onTruncation: (_sid, report) => alerts.push(report),
			}),
		]);
		healthy.run(assistantEnd(9_500), "s1");

		const small = createEventPipeline<SessionEvent, string>([
			createSilentTruncationStage({
				estimateInputTokens: () => 2_000,
				onTruncation: (_sid, report) => alerts.push(report),
			}),
		]);
		small.run(assistantEnd(500), "s1");
		expect(alerts).toHaveLength(0);
	});
});

it("counts cacheRead and cacheWrite toward reported input tokens so prompt-cached turns do not false-alert", () => {
	const alerts: SilentTruncationReport[] = [];
	const pipeline = createEventPipeline<SessionEvent, string>([
		createSilentTruncationStage({
			estimateInputTokens: () => 20_000,
			onTruncation: (_sid, report) => alerts.push(report),
		}),
	]);
	const cachedTurn = {
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			usage: { input: 1_000, cacheRead: 19_000, cacheWrite: 0 },
		},
	} as unknown as SessionEvent;
	pipeline.run(cachedTurn, "s1");

	const writeCachedTurn = {
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			usage: { input: 500, cacheRead: -10, cacheWrite: 15_000 },
		},
	} as unknown as SessionEvent;
	pipeline.run(writeCachedTurn, "s1");
	expect(alerts).toHaveLength(0);

	const trulyTruncated = {
		type: "message_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			usage: { input: 500, cacheRead: Number.NaN, cacheWrite: -5 },
		},
	} as unknown as SessionEvent;
	pipeline.run(trulyTruncated, "s1");
	expect(alerts).toHaveLength(1);
	expect(alerts[0]?.reportedInputTokens).toBe(500);
});
