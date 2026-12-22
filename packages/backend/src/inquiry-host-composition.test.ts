import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { attachInquiryHostComposition } from "./inquiry-host-composition";
import { canonicalProjectId } from "./project-id";
import type { InquiryComputeEvent } from "./services/inquiry-events";

const roots: string[] = [];
afterEach(async () => rmRoots());

type ComputeTestEvent = InquiryComputeEvent | { readonly type: "cleanup"; readonly jobId: string };

async function rmRoots(): Promise<void> {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
}

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "inquiry-host-events-"));
	roots.push(root);
	const computeHandlers = new Set<(event: ComputeTestEvent) => void>();
	const sessionHandlers = new Set<(sessionId: string, event: AgentSessionEvent) => void>();
	const hostPayloads: unknown[] = [];
	const hostEvents = { publish: (topic: string, payload: unknown) => hostPayloads.push({ topic, payload }) };
	const compute = {
		onEvent: (handler: (event: ComputeTestEvent) => void) => {
			computeHandlers.add(handler);
			return () => computeHandlers.delete(handler);
		},
		getJob: async () => null,
	};
	const sessions = {
		harness: { hostEvents, setTools: () => undefined },
		registry: { get: () => ({ cwd: root }) },
		onEvent: (handler: (sessionId: string, event: AgentSessionEvent) => void) => {
			sessionHandlers.add(handler);
			return () => sessionHandlers.delete(handler);
		},
	};
	const detach = attachInquiryHostComposition(
		sessions as never,
		compute as never,
		{} as never,
		{ defaultCwd: root },
		root,
	);
	return { root, computeHandlers, sessionHandlers, hostPayloads, detach };
}

it("registers the compute_rerun and compute_sandbox_run harness tools and clears them on detach", () => {
	const registered: string[][] = [];
	const sessions = {
		harness: {
			hostEvents: { publish: () => undefined },
			setTools: (tools: readonly { name: string }[]) => registered.push(tools.map((tool) => tool.name)),
		},
		registry: { get: () => undefined },
		onEvent: () => () => undefined,
	};
	const compute = { onEvent: () => () => undefined, getJob: async () => null };
	const detach = attachInquiryHostComposition(sessions as never, compute as never, {} as never, {}, "");
	expect(registered).toEqual([["compute_rerun", "compute_sandbox_run"]]);
	detach();
	expect(registered).toEqual([["compute_rerun", "compute_sandbox_run"], []]);
});

const computeEvent: InquiryComputeEvent = {
	id: "compute-event",
	jobId: "job-1",
	type: "collected",
	at: "2026-11-28T00:00:00Z",
	status: "succeeded",
	cursor: "cursor-1",
	detail: "collected",
	runId: "run-1",
	startedAt: "2026-11-27T23:59:00Z",
	codeFingerprint: "a".repeat(64),
	parameters: { seed: 7 },
	hostId: "host-1",
	sessionId: "session-1",
	turn: 3,
	runProvenance: { workflow: "local", modules: ["analysis"] },
	artifacts: [{ path: "result.csv", bytes: 8, sha256: "b".repeat(64), sourceKind: "run", sourceId: "job-1" }],
	manifest: { entries: [{ path: "result.csv", bytes: 8, sha256: "b".repeat(64) }] },
	projectId: "/old-project",
};

it("publishes compute and task-terminal events to host subscribers and ignores cleanup", async () => {
	const test = await fixture();
	const expectedProjectId = canonicalProjectId(test.root);
	try {
		for (const handler of test.computeHandlers) handler({ type: "cleanup", jobId: "job-1" });
		expect(test.hostPayloads).toHaveLength(0);
		for (const handler of test.computeHandlers) handler(computeEvent);
		for (const handler of test.sessionHandlers)
			handler("session-1", { type: "agent_end", messages: [], willRetry: true });
		await vi.waitFor(() => expect(test.hostPayloads).toHaveLength(2));

		const computeEnvelope = test.hostPayloads.find(
			(value) => (value as { topic: string }).topic === "inquiry.compute",
		) as { payload: unknown };
		const taskEnvelope = test.hostPayloads.find(
			(value) => (value as { topic: string }).topic === "inquiry.task-terminal",
		) as { payload: unknown };
		expect(computeEnvelope.payload).toMatchObject({ ...computeEvent, projectId: expectedProjectId });
		expect(taskEnvelope.payload).toMatchObject({
			id: expect.stringMatching(/^session:session-1:/),
			taskId: "session-1",
			status: "partial",
			at: expect.any(Number),
			projectId: expectedProjectId,
			sessionId: "session-1",
		});
		expect(test.computeHandlers.size).toBe(1);
	} finally {
		test.detach();
	}
});

it("detaches all host event listeners cleanly", async () => {
	const test = await fixture();
	expect(test.computeHandlers.size).toBe(1);
	for (const handler of test.computeHandlers) handler(computeEvent);
	for (const handler of test.sessionHandlers)
		handler("session-2", { type: "agent_end", messages: [], willRetry: false });
	await vi.waitFor(() => expect(test.hostPayloads).toHaveLength(2));
	test.detach();
	for (const handler of test.computeHandlers) handler(computeEvent);
	for (const handler of test.sessionHandlers)
		handler("session-2", { type: "agent_end", messages: [], willRetry: false });
	await Promise.resolve();
	expect(test.hostPayloads).toHaveLength(2);
	expect(test.computeHandlers.size).toBe(0);
	expect(test.sessionHandlers.size).toBe(0);
});

it("does not fall back to defaultCwd when a compute job has no workDir and no live session", async () => {
	const root = await mkdtemp(join(tmpdir(), "inquiry-host-no-fallback-"));
	roots.push(root);
	const computeHandlers = new Set<(event: ComputeTestEvent) => void>();
	const hostPayloads: unknown[] = [];
	const detach = attachInquiryHostComposition(
		{
			harness: {
				hostEvents: { publish: (topic: string, payload: unknown) => hostPayloads.push({ topic, payload }) },
				setTools: () => undefined,
			},
			registry: { get: () => undefined },
			onEvent: () => () => undefined,
		} as never,
		{
			onEvent: (handler: (event: ComputeTestEvent) => void) => {
				computeHandlers.add(handler);
				return () => computeHandlers.delete(handler);
			},
			getJob: async () => null,
		} as never,
		{} as never,
		{ defaultCwd: root },
		root,
	);
	try {
		const unscopedEvent: InquiryComputeEvent = { ...computeEvent, sessionId: undefined };
		for (const handler of computeHandlers) handler(unscopedEvent);
		await vi.waitFor(() => expect(hostPayloads).toHaveLength(1));
		expect((hostPayloads[0] as { payload: { projectId: string } }).payload.projectId).toBe("");
	} finally {
		detach();
	}
});
