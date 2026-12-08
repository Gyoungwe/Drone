import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { BotHostRuntime } from "../bots/host-runtime";
import { resolveWaitCwd } from "../create-backend";
import type { PiBotsStoreLibrary, PiBotsWaitRecord } from "../extensions/pi-bots-store";
import { ItemsService } from "../services/items";
import { createHostEventBus } from "../session-engine/extensions";
import { createChildMessageTracker, resolveModel } from "../tools/subagent/runner";
import { WaitRelayService } from "./wait-relay";

function makeBotsRuntime(store: Partial<PiBotsStoreLibrary>, agentDir = "/tmp/agent"): BotHostRuntime {
	return {
		agentDir: () => agentDir,
		store: async () => store as PiBotsStoreLibrary,
	} as unknown as BotHostRuntime;
}

describe("WaitRelayService & ItemsService.cancelWait", () => {
	it("broadcasts wait.deadline_expired and invokes onFired when a deadline wait expires", async () => {
		const wait: PiBotsWaitRecord = {
			id: "wait-deadline-1",
			botId: "analysis",
			projectDir: "/tmp/project-a",
			deadlineAt: new Date(Date.now() - 1000).toISOString(),
			prompt: "Check results",
			once: true,
			status: "armed",
			createdAt: new Date(Date.now() - 5000).toISOString(),
		};
		const broadcastEvent = vi.fn();
		const wakeBot = vi.fn(async () => undefined);
		const onFired = vi.fn();
		const relay = new WaitRelayService({
			bots: makeBotsRuntime({ listArmedWaits: () => [wait] }),
			broadcastEvent,
			wakeBot,
			onFired,
		});
		await relay.refresh();
		await vi.waitFor(() => expect(onFired).toHaveBeenCalledTimes(1));
		expect(broadcastEvent).toHaveBeenCalledWith("wait.deadline_expired", { waitId: "wait-deadline-1" });
		expect(wakeBot).toHaveBeenCalledWith(wait, "deadline-expired");
		expect(onFired).toHaveBeenCalledWith(wait, "deadline-expired");
		relay.stop();
	});

	it("cancels an armed wait via /wait cancel, refreshes relay, and notifies listeners", async () => {
		let current: PiBotsWaitRecord = {
			id: "wait-cancel-1",
			botId: "analysis",
			projectDir: "/tmp/project-b",
			prompt: "Wait for job",
			once: true,
			status: "armed",
			createdAt: "2026-12-05T00:00:00Z",
		};
		const sendWaitCommand = vi.fn(async () => {
			current = { ...current, status: "cancelled" };
		});
		const onWaitCancelled = vi.fn();
		const events: unknown[] = [];
		const items = new ItemsService({
			bots: makeBotsRuntime({
				readWait: (id) => (id === current.id ? current : undefined),
			}),
			sendAnswerCommand: async () => undefined,
			sendWaitCommand,
			onWaitCancelled,
		});
		items.onChanged((ev) => events.push(ev));

		const result = await items.cancelWait("wait-cancel-1");
		expect(sendWaitCommand).toHaveBeenCalledWith(
			expect.objectContaining({ id: "wait-cancel-1", projectDir: "/tmp/project-b" }),
			"/wait cancel wait-cancel-1",
		);
		expect(result?.status).toBe("cancelled");
		expect(onWaitCancelled).toHaveBeenCalledWith("wait-cancel-1");
		expect(events).toEqual([{ reason: "wait-changed", waitId: "wait-cancel-1" }]);
		expect(await items.cancelWait("missing-wait")).toBeNull();
	});
});

function makePaths(dir: string, waitsFile: string) {
	return {
		agentDir: dir,
		dataDir: dir,
		handoffsDir: dir,
		runsFile: join(dir, "runs.json"),
		itemsFile: join(dir, "items.json"),
		waitsFile,
		userAgentsDir: join(dir, "agents"),
	} as ReturnType<PiBotsStoreLibrary["getPiBotsPaths"]>;
}

describe("ItemsService.updateWait & triggerWaitNow", () => {
	it("updates wait deadline atomically and triggers an armed wait immediately", async () => {
		const dir = mkdtempSync(join(tmpdir(), "drone-wait-mutate-"));
		const waitsFile = join(dir, "waits.json");
		const initial: PiBotsWaitRecord = {
			id: "wait-edit-1",
			botId: "literature",
			projectDir: "/tmp/proj",
			deadlineAt: "2026-12-06T01:00:00.000Z",
			prompt: "检索文献",
			once: true,
			status: "armed",
			createdAt: "2026-12-05T00:00:00.000Z",
		};
		writeFileSync(waitsFile, JSON.stringify({ v: 1, waits: { [initial.id]: initial } }), "utf8");
		try {
			const onWaitUpdated = vi.fn();
			const triggerWaitNow = vi.fn(async () => undefined);
			const items = new ItemsService({
				bots: makeBotsRuntime({ getPiBotsPaths: () => makePaths(dir, waitsFile) }, dir),
				sendAnswerCommand: async () => undefined,
				triggerWaitNow,
				onWaitUpdated,
			});
			const futureDeadline = new Date(Date.now() + 2 * 3600_000).toISOString();
			const updated = await items.updateWait({ id: "wait-edit-1", deadlineAt: futureDeadline });
			expect(updated?.deadlineAt).toBe(futureDeadline);
			expect(onWaitUpdated).toHaveBeenCalledWith("wait-edit-1");

			const fired = await items.triggerWaitNow("wait-edit-1");
			expect(fired?.status).toBe("fired");
			expect(fired?.firedReason).toBe("manual-trigger");
			expect(triggerWaitNow).toHaveBeenCalledWith(
				expect.objectContaining({ id: "wait-edit-1", status: "fired" }),
			);
			await expect(items.triggerWaitNow("wait-edit-1")).rejects.toThrow("wait-not-armed");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

function seedTwoArmedWaits(waitsFile: string, deadlineAt: string) {
	const make = (id: string, botId: string, prompt: string): PiBotsWaitRecord => ({
		id,
		botId,
		projectDir: "/tmp/proj",
		deadlineAt,
		prompt,
		once: true,
		status: "armed",
		createdAt: new Date().toISOString(),
	});
	const w1 = make("wait-race-1", "literature", "任务1");
	const w2 = make("wait-race-2", "analysis", "任务2");
	writeFileSync(waitsFile, JSON.stringify({ v: 1, waits: { [w1.id]: w1, [w2.id]: w2 } }), "utf8");
	return { w1, w2 };
}

describe("ItemsService wait bounds & concurrency guards", () => {
	it("rejects invalid/past/far-future deadlines and empty patches", async () => {
		const dir = mkdtempSync(join(tmpdir(), "drone-wait-bounds-"));
		const waitsFile = join(dir, "waits.json");
		const { w1 } = seedTwoArmedWaits(waitsFile, new Date(Date.now() + 2 * 3_600_000).toISOString());
		try {
			const items = new ItemsService({
				bots: makeBotsRuntime({ getPiBotsPaths: () => makePaths(dir, waitsFile) }, dir),
				sendAnswerCommand: async () => undefined,
				triggerWaitNow: async () => undefined,
			});
			await expect(items.updateWait({ id: w1.id, deadlineAt: "not-a-date" })).rejects.toThrow(
				"wait-deadline-invalid",
			);
			await expect(items.updateWait({ id: w1.id, deadlineAt: "1" })).rejects.toThrow("wait-deadline-invalid");
			await expect(
				items.updateWait({ id: w1.id, deadlineAt: new Date(Date.now() - 60_000).toISOString() }),
			).rejects.toThrow("wait-deadline-past");
			await expect(items.updateWait({ id: w1.id, deadlineAt: "9999-12-31T23:59:59.000Z" })).rejects.toThrow(
				"wait-deadline-too-far",
			);
			await expect(items.updateWait({ id: w1.id })).rejects.toThrow("wait-update-empty");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("deduplicates concurrent triggerWaitNow and serializes concurrent waits.json mutations", async () => {
		const dir = mkdtempSync(join(tmpdir(), "drone-wait-race-"));
		const waitsFile = join(dir, "waits.json");
		const futureB = new Date(Date.now() + 4 * 3_600_000).toISOString();
		const { w1, w2 } = seedTwoArmedWaits(waitsFile, new Date(Date.now() + 2 * 3_600_000).toISOString());
		try {
			const triggerWaitNow = vi.fn(async () => {
				await new Promise((r) => setTimeout(r, 20));
			});
			const items = new ItemsService({
				bots: makeBotsRuntime({ getPiBotsPaths: () => makePaths(dir, waitsFile) }, dir),
				sendAnswerCommand: async () => undefined,
				triggerWaitNow,
			});
			const [firstTrigger, secondTrigger, updatedW2] = await Promise.allSettled([
				items.triggerWaitNow(w1.id),
				items.triggerWaitNow(w1.id),
				items.updateWait({ id: w2.id, deadlineAt: futureB }),
			]);
			expect(firstTrigger.status).toBe("fulfilled");
			expect(secondTrigger.status).toBe("rejected");
			expect(updatedW2.status).toBe("fulfilled");
			expect(triggerWaitNow).toHaveBeenCalledTimes(1);
			const persisted = JSON.parse(readFileSync(waitsFile, "utf8")) as {
				waits: Record<string, PiBotsWaitRecord>;
			};
			expect(persisted.waits[w1.id]?.status).toBe("fired");
			expect(persisted.waits[w2.id]?.deadlineAt).toBe(futureB);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("parent model inheritance & ssh-activity event bus wiring", () => {
	it("inherits parent fallback model when no override/request model is specified", async () => {
		const parentModel = { id: "claude-sonnet-4-5", provider: "anthropic" } as never;
		const runtime = {
			getModel: () => undefined,
			getAvailable: async () => [],
		} as never;
		expect(await resolveModel(runtime, undefined, parentModel)).toBe(parentModel);
		expect(await resolveModel(runtime, "missing/model", parentModel)).toBe(parentModel);
	});

	it("forwards pi-lab-tools:ssh-activity/v1 events from the host event bus", () => {
		const seen: unknown[] = [];
		const bus = createHostEventBus(
			{
				runtime: { knowledge: {} } as never,
				getModelRuntime: async () => ({}) as never,
				getSubagentModel: async () => undefined,
				traces: {} as never,
				onEvent: () => undefined,
				setMcpStatus: () => undefined,
				onSshActivity: (ev) => seen.push(ev),
			},
			"/tmp/project",
		);
		const payload = { v: 1, host: "dell", status: "healthy" };
		bus.emit("pi-lab-tools:ssh-activity/v1", payload);
		expect(seen).toEqual([payload]);
	});
});

describe("counterexamples: waitId injection, resolveWaitCwd & multi-turn child errors", () => {
	it("rejects slash-command/argument injection in cancelWait before invoking sendWaitCommand", async () => {
		const sendWaitCommand = vi.fn(async () => undefined);
		const tamperedWait: PiBotsWaitRecord = {
			id: "wait-1\n/bot run evil",
			botId: "analysis",
			prompt: "x",
			once: true,
			status: "armed",
			createdAt: "2026-12-05T00:00:00Z",
		};
		const items = new ItemsService({
			bots: makeBotsRuntime({
				readWait: (id) => (id === "wait-tampered" ? tamperedWait : undefined),
			}),
			sendAnswerCommand: async () => undefined,
			sendWaitCommand,
		});
		for (const badId of ["wait-1\n/bot run evil", "wait-1 --all", "-flag", "../escape", "wait 1"]) {
			await expect(items.cancelWait(badId)).rejects.toThrow("wait-id-invalid");
		}
		await expect(items.cancelWait("wait-tampered")).rejects.toThrow("wait-id-invalid");
		expect(sendWaitCommand).not.toHaveBeenCalled();
	});

	it("falls back safely when wait.projectDir is missing, a file, relative, or contains NUL", () => {
		const dir = mkdtempSync(join(tmpdir(), "drone-wait-cwd-"));
		const specialDir = join(dir, "proj with spaces & $HOME");
		const filePath = join(dir, "not-a-dir.txt");
		try {
			writeFileSync(filePath, "hi");
			expect(resolveWaitCwd(dir, "/fallback")).toBe(dir);
			expect(resolveWaitCwd(join(dir, "missing"), "/fallback")).toBe("/fallback");
			expect(resolveWaitCwd(filePath, "/fallback")).toBe("/fallback");
			expect(resolveWaitCwd(".", "/fallback")).toBe("/fallback");
			expect(resolveWaitCwd(`${dir}\0extra`, "/fallback")).toBe("/fallback");
			expect(resolveWaitCwd(specialDir, "/fallback")).toBe("/fallback");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("tracks final assistant stopReason and errorMessage cleanly across multi-turn retries", () => {
		const tracker = createChildMessageTracker();
		// Turn 1: toolCall succeeds with text; Turn 2: final assistant errors
		tracker.onEvent({
			type: "message_end",
			message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Checking" }] },
		});
		tracker.onEvent({
			type: "message_end",
			message: { role: "assistant", stopReason: "error", errorMessage: "401 expired", content: [] },
		});
		expect(tracker.getLastStopReason()).toBe("error");
		expect(tracker.getLastErrorMessage()).toBe("401 expired");
		expect(tracker.getLastAssistantText()).toBe("Checking");

		// Turn 3: retry succeeds -> stale errorMessage must clear
		tracker.onEvent({
			type: "message_end",
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Recovered" }] },
		});
		expect(tracker.getLastStopReason()).toBe("stop");
		expect(tracker.getLastErrorMessage()).toBeUndefined();
		expect(tracker.getLastAssistantText()).toBe("Recovered");

		// New prompt turn resets prior stopReason/errorMessage
		tracker.onEvent({
			type: "message_end",
			message: { role: "assistant", stopReason: "error", errorMessage: "transient" },
		});
		tracker.resetTurn();
		expect(tracker.getLastStopReason()).toBeUndefined();
		expect(tracker.getLastErrorMessage()).toBeUndefined();
	});
});

function seedCloseItemFixture(dir: string) {
	const itemsFile = join(dir, "items.json");
	const waitsFile = join(dir, "waits.json");
	const none: string[] = [];
	const activeItem = {
		id: "item:close-1",
		projectId: "/tmp/proj",
		title: "等待 Slurm 比对完成",
		doneMeans: "导出差异基因表",
		status: "waiting" as const,
		waitingOn: "Slurm #102",
		asks: [],
		comments: [],
		linkedSessions: ["s-1"],
		linkedRuns: none,
		linkedHandoffs: none,
		linkedArtifacts: none,
		version: 2,
		createdAt: "2026-12-05T00:00:00Z",
		updatedAt: "2026-12-05T01:00:00Z",
	};
	const armedWait: PiBotsWaitRecord = {
		id: "wait-for-item",
		itemId: activeItem.id,
		botId: "analysis",
		prompt: "继续分析",
		once: true,
		status: "armed",
		createdAt: "2026-12-05T00:00:00Z",
	};
	const waits = {
		[armedWait.id]: armedWait,
		"wait-other": { ...armedWait, id: "wait-other", itemId: "item-other" },
	};
	writeFileSync(itemsFile, JSON.stringify({ v: 1, items: { [activeItem.id]: activeItem } }), "utf8");
	writeFileSync(waitsFile, JSON.stringify({ v: 1, waits }), "utf8");
	return { itemsFile, waitsFile, itemId: activeItem.id };
}

describe("ItemsService.closeItem", () => {
	it("cancels an active item and its armed waits, then removes the record when closed again", async () => {
		const dir = mkdtempSync(join(tmpdir(), "drone-item-close-"));
		const { itemsFile, waitsFile, itemId } = seedCloseItemFixture(dir);
		try {
			const onWaitCancelled = vi.fn();
			const events: unknown[] = [];
			const svc = new ItemsService({
				bots: makeBotsRuntime({ getPiBotsPaths: () => makePaths(dir, waitsFile) }, dir),
				sendAnswerCommand: async () => undefined,
				onWaitCancelled,
			});
			svc.onChanged((ev) => events.push(ev));
			const closed = await svc.closeItem(itemId);
			expect(closed).toMatchObject({ status: "cancelled", version: 3 });
			expect(closed?.waitingOn).toBeUndefined();
			expect(onWaitCancelled.mock.calls).toEqual([["wait-for-item"]]);
			const waitsAfter = JSON.parse(readFileSync(waitsFile, "utf8")).waits as Record<
				string,
				PiBotsWaitRecord
			>;
			expect(waitsAfter["wait-for-item"]?.status).toBe("cancelled");
			expect(waitsAfter["wait-other"]?.status).toBe("armed");
			expect(await svc.closeItem(itemId)).toBeNull();
			expect(JSON.parse(readFileSync(itemsFile, "utf8")).items[itemId]).toBeUndefined();
			expect(events).toEqual([
				{ reason: "closed", itemId },
				{ reason: "closed", itemId },
			]);
			expect(await svc.closeItem("item-missing")).toBeNull();
			await expect(svc.closeItem("../escape")).rejects.toThrow("item-id-invalid");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
