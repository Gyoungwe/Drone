import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	windows: new Set<unknown>(),
}));

vi.mock("electron", () => ({
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
			mocks.handlers.set(channel, handler),
		removeHandler: (channel: string) => mocks.handlers.delete(channel),
	},
	BrowserWindow: { fromWebContents: (sender: unknown) => (mocks.windows.has(sender) ? {} : null) },
}));

import type { BackendServices } from "@drone/backend";
import { channelOf, type HandoffRecord, HandoffsContract } from "@drone/shared";
import { mapHandoffRecord } from "../../../../backend/src/services/bots-mappers";
import { bindContract } from "./bind-contract";
import { registerHandoffsIpc } from "./handoffs";

const record: HandoffRecord = {
	v: 1,
	handoffId: "run-1",
	runId: "run-1",
	taskId: null,
	fromBotId: "main",
	toBotId: "analysis",
	toBotName: "analysis",
	projectDir: null,
	task: "t",
	brief: { goal: "g", scope: "s", acceptance: "a", verification: "v", deliverables: "d" },
	createdAt: 1,
	updatedAt: 1,
	reminded: false,
	history: [],
	verdictChanged: false,
	everFlagged: false,
	gateRefs: [],
};

function service() {
	const listeners = new Set<(handoff: HandoffRecord) => void>();
	return {
		listeners,
		get: vi.fn(async () => record),
		list: vi.fn(async () => ({ handoffs: [record], total: 1, offset: 0 })),
		markHandled: vi.fn(async () => ({ ...record, handled: { at: 5, submittedAt: 4 } })),
		onChanged: vi.fn((listener: (handoff: HandoffRecord) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		}),
	};
}

const call = (method: keyof typeof HandoffsContract.methods, event: unknown, ...args: unknown[]) => {
	const handler = mocks.handlers.get(channelOf(HandoffsContract, method));
	if (!handler) throw new Error(`missing ${method}`);
	return handler(event, ...args);
};

function mainFrameEvent() {
	const mainFrame = {};
	const sender = { mainFrame };
	mocks.windows.add(sender);
	return { sender, senderFrame: mainFrame };
}

describe("registerHandoffsIpc", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
	});

	it("binds get and list to the backend and validates arguments", async () => {
		const handoffs = service();
		registerHandoffsIpc({ bots: { handoffs } } as unknown as Pick<BackendServices, "bots">, vi.fn());
		const event = mainFrameEvent();
		await expect(call("get", event, "run-1")).resolves.toEqual(record);
		expect(handoffs.get).toHaveBeenCalledWith("run-1");
		await expect(call("list", event, { parentSessionId: "p1" })).resolves.toMatchObject({ total: 1 });
		expect(handoffs.list).toHaveBeenCalledWith({ parentSessionId: "p1" });
		await expect(call("get", event, "../etc")).resolves.toMatchObject({ code: "invalid_arguments" });
		expect(handoffs.get).toHaveBeenCalledTimes(1);
	});

	it("registers no gate-marking channel: the delivery gate marks references in the backend only", () => {
		registerHandoffsIpc(
			{ bots: { handoffs: service() } } as unknown as Pick<BackendServices, "bots">,
			vi.fn(),
		);
		expect([...mocks.handlers.keys()].sort()).toEqual([
			"handoffs:get",
			"handoffs:list",
			"handoffs:markHandled",
		]);
	});

	it("marks handled only from the main window's main frame", async () => {
		const handoffs = service();
		const bots = { handoffs };
		registerHandoffsIpc({ bots } as unknown as Pick<BackendServices, "bots">, vi.fn());
		const pluginFrame = { sender: mainFrameEvent().sender, senderFrame: {} };
		const stranger = { sender: { mainFrame: {} }, senderFrame: {} };
		for (const event of [pluginFrame, stranger]) {
			await expect(call("markHandled", event, "run-1")).rejects.toThrow(/main frame/);
		}
		expect(handoffs.markHandled).not.toHaveBeenCalled();
		const event = mainFrameEvent();
		await expect(call("markHandled", event, "run-1")).resolves.toMatchObject({ handled: { submittedAt: 4 } });
	});

	it("forwards changes to the renderer and stops after unregistering", () => {
		const handoffs = service();
		const send = vi.fn();
		const dispose = registerHandoffsIpc(
			{ bots: { handoffs } } as unknown as Pick<BackendServices, "bots">,
			send,
		);
		for (const listener of handoffs.listeners) listener(record);
		expect(send).toHaveBeenCalledWith("handoffs:changed", { handoff: record });
		dispose();
		expect(handoffs.listeners.size).toBe(0);
		expect(mocks.handlers.has(channelOf(HandoffsContract, "get"))).toBe(false);
	});
});

describe("HandoffsContract validateResult with mapHandoffRecord", () => {
	beforeEach(() => {
		mocks.handlers.clear();
		mocks.windows.clear();
	});

	it("passes bindContract validateResult: true for real PiBotsHandoffRecord mapped via mapHandoffRecord", async () => {
		const mapped = mapHandoffRecord({
			v: 1,
			id: "h-review-1",
			runId: "run-review-1",
			rootRunId: "run-review-1",
			botId: "review",
			isReview: true,
			bundledReview: true,
			verdict: "pass",
			summary: "复核完成，四项核心文件一致",
			evidence: [
				{ path: "results/deg.csv", note: "超长说明".repeat(70), lineStart: 5 },
				{ path: "results/fig1.pdf", quote: "引用片段".repeat(60) },
				{ path: "results/metrics.json" },
				{ path: "results/readme.md", note: "核验通过" },
			],
			findings: [],
			droppedWithoutEvidence: 0,
			candidates: [],
			reviewedFiles: [{ path: "results/deg.csv", sha256: "f".repeat(64) }],
			signed: true,
			signature: "a".repeat(64),
			createdAt: "2026-12-09T10:00:00.000Z",
		});
		const dispose = bindContract(
			HandoffsContract,
			{
				get: async () => mapped,
				list: async () => ({ handoffs: [mapped], total: 1, offset: 0 }),
				markHandled: async () => mapped,
			},
			{ validateResult: true },
		);
		const event = mainFrameEvent();
		const got = await call("get", event, "run-review-1");
		expect(got).toEqual(mapped);
		expect((got as { code?: string }).code).not.toBe("invalid_result");
		const listed = await call("list", event, { botId: "review" });
		expect(listed).toEqual({ handoffs: [mapped], total: 1, offset: 0 });
		dispose();
	});
});
