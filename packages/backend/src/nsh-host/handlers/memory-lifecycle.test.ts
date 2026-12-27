import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { addMemoryConflict } from "../../services/memory-conflicts-store";
import { MemorySyncBus } from "../../services/memory-sync-bus";
import type { DroneEvent, NshHostContext } from "../types";
import { createMemoryLifecycleHandlers } from "./memory-lifecycle";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-mem-rpc-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createFixture() {
	const agentDir = makeTempDir();
	const projCwd = join(agentDir, "project-x");
	mkdirSync(projCwd, { recursive: true });
	const events: DroneEvent[] = [];
	const upserted: unknown[] = [];
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: projCwd,
		workspaceRoots: new Set([projCwd]),
		emitEvent: (ev) => events.push(ev),
	};
	const handlers = createMemoryLifecycleHandlers(ctx, {
		resolveMemoryCwd: async (_c, p) => String(p),
		decodeRefId: (id) => {
			const [, layer, file] = id.split(":");
			if ((layer === "global" || layer === "project") && file) return { kind: "file", layer, file };
			return null;
		},
		encodeRefId: (ref) =>
			ref.kind === "file" ? `file:${ref.layer}:${ref.file}` : `obs:${ref.layer}:${ref.id}`,
		upsert: async (_c, raw) => {
			upserted.push(raw);
			return {
				id: "file:global:feedback_x.md",
				scope: "global",
				title: "X",
				content: "Y",
				updatedAt: Date.now(),
			};
		},
		syncBus: new MemorySyncBus((ev) => events.push(ev)),
		loadPiCore: async () => undefined,
	});
	return { agentDir, projCwd, events, upserted, handlers };
}

it("supports Core Profile upsert, list, lock, Layer 1 lock, and activity log", async () => {
	const { agentDir, projCwd, events, handlers } = createFixture();
	const created = (await handlers["memory.upsertCoreProfile"]?.({
		layer: "global",
		category: "compute",
		text: "Default HPC is 10.2.151.153",
	})) as { id: string; locked: boolean };
	expect(created.id).toMatch(/^cp_[0-9a-f]{8}$/);
	expect(created.locked).toBe(false);

	const snap = (await handlers["memory.listCoreProfile"]?.({ projectCwd: projCwd })) as {
		global: unknown[];
		maxTotal: number;
	};
	expect(snap.global).toHaveLength(1);
	expect(snap.maxTotal).toBe(30);

	const locked = (await handlers["memory.toggleLock"]?.({ id: created.id, locked: true })) as {
		locked: boolean;
	};
	expect(locked.locked).toBe(true);

	const globalMemDir = join(agentDir, "pi-core", "memory");
	mkdirSync(globalMemDir, { recursive: true });
	writeFileSync(
		join(globalMemDir, "feedback_plot.md"),
		"---\nname: Plot\ntype: feedback\n---\nArial 8pt\n",
		"utf8",
	);
	await handlers["memory.toggleLock"]?.({ id: "file:global:feedback_plot.md", locked: true });
	expect(readFileSync(join(globalMemDir, "feedback_plot.md"), "utf8")).toContain("locked: true");

	const activities = (await handlers["memory.listActivity"]?.({})) as Array<{ activityId: string }>;
	expect(activities.length).toBeGreaterThanOrEqual(1);
	expect(events.some((ev) => ev.type === "memory_ledger_changed")).toBe(true);
});

it("supports Archive restore, Conflict resolution, and Policy get/set", async () => {
	const { agentDir, upserted, handlers } = createFixture();
	const globalMemDir = join(agentDir, "pi-core", "memory");
	mkdirSync(globalMemDir, { recursive: true });
	writeFileSync(
		join(globalMemDir, ".archive.jsonl"),
		`${JSON.stringify({
			v: 1,
			archiveId: "arc_restore_1",
			originalFile: "user_restored.md",
			originalContent: "---\nname: Restored\n---\nKeep me\n",
			replacedAt: new Date().toISOString(),
			reason: "superseded",
		})}\n`,
		"utf8",
	);
	const archive = (await handlers["memory.listArchive"]?.({ scope: "global" })) as Array<{
		archiveId: string;
	}>;
	expect(archive).toHaveLength(1);
	const restored = (await handlers["memory.restoreArchive"]?.({ archiveId: "arc_restore_1" })) as {
		id: string;
	};
	expect(restored.id).toBe("file:global:user_restored.md");
	expect(existsSync(join(globalMemDir, "user_restored.md"))).toBe(true);

	const conflict = await addMemoryConflict(agentDir, {
		layer: "global",
		reason: "touches_locked_rule",
		existingFile: "feedback_plot.md",
		existingText: "Arial 8pt",
		existingLocked: true,
		candidateText: "Helvetica 9pt",
		candidateOrigin: "ask_user",
	});
	const conflicts = (await handlers["memory.listConflicts"]?.({})) as Array<{ conflictId: string }>;
	expect(conflicts).toHaveLength(1);
	await handlers["memory.resolveConflict"]?.({ conflictId: conflict.conflictId, decision: "adopt_new" });
	expect(upserted).toHaveLength(1);

	expect(await handlers["memory.getPolicy"]?.()).toEqual({ mode: "auto_reversible" });
	expect(await handlers["memory.setPolicy"]?.({ mode: "strict_approval" })).toEqual({
		mode: "strict_approval",
	});
});
