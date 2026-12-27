import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { appendMemoryActivity } from "../../services/memory-activity-log";
import type { DroneEvent, NshHostContext } from "../types";
import { createMemoryLifecycleHandlers } from "./memory-lifecycle";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-mem-ops-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeHandlers(ctx: NshHostContext) {
	return createMemoryLifecycleHandlers(ctx, {
		resolveMemoryCwd: async (_c, p) => String(p),
		decodeRefId: (id) => {
			const [, layer, f] = id.split(":");
			return (layer === "global" || layer === "project") && f ? { kind: "file", layer, file: f } : null;
		},
		encodeRefId: (ref) => (ref.kind === "file" ? `file:${ref.layer}:${ref.file}` : ""),
		upsert: async () => ({ id: "", scope: "global", title: "", content: "", updatedAt: 0 }),
		loadPiCore: async () => undefined,
	});
}

it("demotes Core Profile item to Layer 1 user_demoted_<id>.md and rejects invalid/missing IDs", async () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const globalDir = join(agentDir, "pi-core", "memory");
	mkdirSync(globalDir, { recursive: true });
	const events: DroneEvent[] = [];
	const handlers = makeHandlers({
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: (ev) => events.push(ev),
	});

	const created = (await handlers["memory.upsertCoreProfile"]?.({
		layer: "global",
		category: "workflow",
		text: "Use Salmon before DESeq2",
	})) as { id: string };
	expect(created.id).toMatch(/^cp_[0-9a-f]{8}$/);

	const demoted = (await handlers["memory.demoteCoreProfile"]?.({
		id: created.id,
		scope: "global",
	})) as { demoted: true; id: string; targetPath?: string };
	expect(demoted).toEqual({
		demoted: true,
		id: created.id,
		targetPath: `user_demoted_${created.id}.md`,
	});
	const demotedPath = join(globalDir, `user_demoted_${created.id}.md`);
	expect(existsSync(demotedPath)).toBe(true);
	expect(readFileSync(demotedPath, "utf8")).toContain("Use Salmon before DESeq2");

	const listed = (await handlers["memory.listCoreProfile"]?.({})) as { global: unknown[] };
	expect(listed.global).toHaveLength(0);
	expect(events.some((e) => e.type === "memory_ledger_changed")).toBe(true);

	await expect(
		handlers["memory.demoteCoreProfile"]?.({ id: "../escape", scope: "global" }),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
	await expect(
		handlers["memory.demoteCoreProfile"]?.({ id: created.id, scope: "global" }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("resolves act_* activityId in memory.toggleLock for Layer 1 & Core Profile and rejects unsafe/missing targets", async () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const globalDir = join(agentDir, "pi-core", "memory");
	const projA = join(root, "proj-a");
	const projB = join(root, "proj-b");
	mkdirSync(globalDir, { recursive: true });
	mkdirSync(join(projA, ".pi", "pi-core", "memory"), { recursive: true });
	mkdirSync(join(projB, ".pi", "pi-core", "memory"), { recursive: true });

	const layer1File = "feedback_plots.md";
	writeFileSync(join(globalDir, layer1File), "---\nname: Plot style\n---\nUse Warm Alabaster\n", "utf8");
	const actFile = await appendMemoryActivity(agentDir, {
		layer: "global",
		riskTier: "L1_AUTO",
		origin: "ask_user",
		action: "add",
		summary: "Plot style",
		affectedFiles: [layer1File],
		memoryDir: globalDir,
	});
	const actUnsafe = await appendMemoryActivity(agentDir, {
		layer: "global",
		riskTier: "L1_AUTO",
		origin: "ask_user",
		action: "add",
		summary: "Unsafe target",
		affectedFiles: ["../outside.md", "MEMORY.md"],
		memoryDir: globalDir,
	});
	const handlers = makeHandlers({
		backend: {},
		agentDir,
		defaultCwd: projA,
		workspaceRoots: new Set([projA, projB]),
		emitEvent: () => undefined,
	});

	const locked = await handlers["memory.toggleLock"]?.({ id: actFile.activityId, locked: true });
	expect(locked).toMatchObject({ id: actFile.activityId, locked: true });
	expect(readFileSync(join(globalDir, layer1File), "utf8")).toContain("locked: true");

	const unlocked = await handlers["memory.toggleLock"]?.({ id: actFile.activityId, locked: false });
	expect(unlocked).toMatchObject({ id: actFile.activityId, locked: false });
	expect(readFileSync(join(globalDir, layer1File), "utf8")).not.toContain("locked: true");

	const cp = (await handlers["memory.upsertCoreProfile"]?.({
		layer: "global",
		category: "style",
		text: "Keep tables concise",
	})) as { id: string };
	const acts = (await handlers["memory.listActivity"]?.({ limit: 10 })) as Array<{
		activityId: string;
		targetId?: string;
	}>;
	const cpAct = acts.find((a) => a.targetId === cp.id);
	expect(cpAct).toBeDefined();
	await handlers["memory.toggleLock"]?.({ id: cpAct?.activityId, locked: true });
	const snapshot = (await handlers["memory.listCoreProfile"]?.({})) as {
		global: Array<{ id: string; locked: boolean }>;
	};
	expect(snapshot.global.find((i) => i.id === cp.id)?.locked).toBe(true);

	await expect(
		handlers["memory.toggleLock"]?.({ id: "act_nonexistent", locked: true }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	await expect(
		handlers["memory.toggleLock"]?.({ id: actUnsafe.activityId, locked: true }),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
});
