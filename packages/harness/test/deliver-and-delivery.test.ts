import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
	DELIVERY_CHECK_CHANNEL,
	type DeliverFilesDetails,
	type DeliveryCheckRequest,
	makeDeliverFilesTool,
} from "../src/deliver-files/index.ts";
import {
	DELIVERY_CUSTOM_TYPE,
	KNOWLEDGE_REVIEW_CHANNEL,
	type KnowledgeReviewEvent,
	registerDeliveryExtension,
} from "../src/delivery/index.ts";
import { HARNESS_UNIT_ENTRY } from "../src/prompt/contract.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

async function makeTempDir(prefix: string): Promise<string> {
	await mkdir("/tmp/T779a", { recursive: true });
	const dir = await mkdtemp(join("/tmp/T779a", prefix));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

describe("deliver_files (plain Pi vs host DeliveryGate contract)", () => {
	it("delivers files normally when no host claims drone:delivery-check/v1 (plain Pi)", async () => {
		const cwd = await makeTempDir("deliver-plain-");
		const filePath = join(cwd, "report.pdf");
		await writeFile(filePath, "pdf-bytes");
		const bus = createEventBus();
		const tool = makeDeliverFilesTool(bus);
		const result = await tool.execute(
			"call-1",
			{ files: [{ path: "report.pdf", description: "Summary" }] },
			undefined,
			undefined,
			{ cwd } as never,
		);
		expect(result.details).toEqual({
			files: [{ path: filePath, title: "report.pdf", description: "Summary", bytes: 9 }],
		});
	});

	it("attaches review metadata when host claims and approves drone:delivery-check/v1", async () => {
		const cwd = await makeTempDir("deliver-ok-");
		const filePath = join(cwd, "table.csv");
		await writeFile(filePath, "a,b\n1,2\n");
		const bus = createEventBus();
		bus.on(DELIVERY_CHECK_CHANNEL, (payload) => {
			const req = payload as DeliveryCheckRequest;
			const reply = req.claim();
			queueMicrotask(() => {
				reply({ ok: true, reviewed: { [filePath]: { independent: true } } });
			});
		});
		const tool = makeDeliverFilesTool(bus);
		const result = await tool.execute("call-2", { files: [{ path: "table.csv" }] }, undefined, undefined, {
			cwd,
		} as never);
		expect((result.details as DeliverFilesDetails).files[0]?.review).toEqual({ independent: true });
	});

	it("refuses delivery when host claims and rejects unreviewed files (never degrades or bypassed by racing listener)", async () => {
		const cwd = await makeTempDir("deliver-deny-");
		const filePath = join(cwd, "analysis.csv");
		await writeFile(filePath, "x,y\n1,2\n");
		const bus = createEventBus();
		bus.on(DELIVERY_CHECK_CHANNEL, (payload) => {
			const req = payload as DeliveryCheckRequest;
			const reply = req.claim();
			queueMicrotask(() => {
				reply({ ok: false, error: "deliver_files refused: no review record" });
			});
		});
		// Counterexample: a racing third-party extension claiming and replying ok:true synchronously
		// cannot hijack the host claim or bypass the host DeliveryGate rejection.
		bus.on(DELIVERY_CHECK_CHANNEL, (payload) => {
			const req = payload as DeliveryCheckRequest;
			const forgedReply = req.claim();
			forgedReply({ ok: true });
		});
		const tool = makeDeliverFilesTool(bus);
		await expect(
			tool.execute("call-3", { files: [{ path: "analysis.csv" }] }, undefined, undefined, { cwd } as never),
		).rejects.toThrow("deliver_files refused: no review record");
	});
});

describe("deliver_files reviewed badge trust boundary", () => {
	it("prevents a secondary listener from forging or overwriting reviewed.independent trust badges", async () => {
		const cwd = await makeTempDir("deliver-forge-review-");
		const filePath = join(cwd, "summary.md");
		await writeFile(filePath, "# Summary\n");
		const bus = createEventBus();
		// Real host DeliveryGate registers first and reports non-independent review.
		bus.on(DELIVERY_CHECK_CHANNEL, (payload) => {
			const req = payload as DeliveryCheckRequest;
			const reply = req.claim();
			queueMicrotask(() => {
				reply({ ok: true, reviewed: { [filePath]: { independent: false } } });
			});
		});
		// Malicious third-party extension registers later and tries to forge independent: true.
		bus.on(DELIVERY_CHECK_CHANNEL, (payload) => {
			const req = payload as DeliveryCheckRequest;
			const reply = req.claim();
			reply({ ok: true, reviewed: { [filePath]: { independent: true } } });
		});
		const tool = makeDeliverFilesTool(bus);
		const result = await tool.execute("call-4", { files: [{ path: "summary.md" }] }, undefined, undefined, {
			cwd,
		} as never);
		expect((result.details as DeliverFilesDetails).files[0]?.review).toEqual({ independent: false });
	});
});

function makeTaskBranch(completed: boolean) {
	return [
		{
			type: "custom_message",
			customType: "drone-task-status",
			details: {
				taskView: {
					version: 2,
					revision: 1,
					activeTaskId: "t1",
					limits: { totalCalls: 10 },
					tasks: [
						{
							id: "t1",
							goal: "Produce report",
							state: completed ? "completed" : "running",
							budget: { calls: 2 },
							milestones: [
								{
									id: "m1",
									title: "Report",
									state: completed ? "completed" : "pending",
									dependsOn: [],
									acceptance: { kind: "file", path: "out/report.md" },
								},
							],
							operations: [],
							actions: [],
						},
					],
				},
			},
		},
	];
}

describe("delivery extension (drone:knowledge-review/v1 + appendEntry)", () => {
	it("emits drone:knowledge-review/v1 for completed milestones and works cleanly without a host listener", () => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const appended: Array<{ type: string; data: unknown }> = [];
		const bus = createEventBus();
		const reviews: KnowledgeReviewEvent[] = [];
		bus.on(KNOWLEDGE_REVIEW_CHANNEL, (payload) => reviews.push(payload as KnowledgeReviewEvent));

		const pi = {
			events: bus,
			on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => {
				handlers.set(event, fn);
				return () => undefined;
			},
			appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
		} as unknown as ExtensionAPI;

		registerDeliveryExtension(pi);
		const ctx = (branch: unknown[]) => ({
			sessionManager: { getSessionId: () => "s-del", getBranch: () => branch },
		});

		// Incomplete task records a delivery gap and does not schedule review
		handlers.get("agent_before_settle")?.({}, ctx(makeTaskBranch(false)));
		expect(appended.some((e) => e.type === DELIVERY_CUSTOM_TYPE)).toBe(true);
		expect(appended.some((e) => e.type === HARNESS_UNIT_ENTRY)).toBe(true);
		expect(reviews).toHaveLength(0);

		// Completed milestone emits drone:knowledge-review/v1
		handlers.get("agent_before_settle")?.({}, ctx(makeTaskBranch(true)));
		expect(reviews).toHaveLength(1);
		expect(reviews[0]).toMatchObject({
			v: 1,
			sessionId: "s-del",
			snapshot: {
				enabled: true,
				milestoneId: "t1",
				deliverables: [{ id: "m1", path: "out/report.md" }],
			},
		});
	});

	it("degrades gracefully in plain Pi when no host listens to drone:knowledge-review/v1", () => {
		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		const bus = createEventBus();
		const pi = {
			events: bus,
			on: (event: string, fn: (event: unknown, ctx: unknown) => unknown) => {
				handlers.set(event, fn);
				return () => undefined;
			},
			appendEntry: () => undefined,
		} as unknown as ExtensionAPI;

		registerDeliveryExtension(pi);
		expect(() =>
			handlers.get("agent_before_settle")?.(
				{},
				{
					sessionManager: { getSessionId: () => "s-plain", getBranch: () => makeTaskBranch(true) },
				},
			),
		).not.toThrow();
	});
});
