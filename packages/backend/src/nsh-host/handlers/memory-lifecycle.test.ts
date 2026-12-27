import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { addMemoryConflict } from "../../services/memory-conflicts-store";
import { MemorySyncBus } from "../../services/memory-sync-bus";
import { buildMemoryVectorKey, MemoryVectorCache } from "../../services/memory-vector-cache";
import type { DroneEvent, NshHostContext } from "../types";
import { createMemoryLifecycleHandlers } from "./memory-lifecycle";
import { createMockPiCoreLib } from "./memory-lifecycle.test-utils";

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
		loadPiCore: async () => createMockPiCoreLib(agentDir),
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

it("refreshes MemoryVectorCache asynchronously on archive restore and invalidates on undo without blocking", async () => {
	const agentDir = makeTempDir();
	const projCwd = join(agentDir, "project-v");
	mkdirSync(projCwd, { recursive: true });
	const cache = new MemoryVectorCache(agentDir);
	const vec = new Float32Array(384).fill(0.25);
	const embedTexts = vi.fn(async () => ({ vectors: [vec], dimension: 384, model: "test-384" }));
	const ctx: NshHostContext = {
		backend: {
			localEmbed: {
				createRecallEmbedder: () => ({ dimension: 384, embedTexts }),
			} as unknown as NshHostContext["backend"]["localEmbed"],
		},
		agentDir,
		defaultCwd: projCwd,
		workspaceRoots: new Set([projCwd]),
		emitEvent: () => undefined,
	};
	const handlers = createMemoryLifecycleHandlers(ctx, {
		resolveMemoryCwd: async (_c, p) => String(p),
		decodeRefId: () => null,
		encodeRefId: (ref) => (ref.kind === "file" ? `file:${ref.layer}:${ref.file}` : ""),
		upsert: async () => ({ id: "", scope: "global", title: "", content: "", updatedAt: 0 }),
		vectorCache: cache,
		loadPiCore: async () => createMockPiCoreLib(agentDir),
	});
	try {
		const globalMemDir = join(agentDir, "pi-core", "memory");
		mkdirSync(globalMemDir, { recursive: true });
		writeFileSync(
			join(globalMemDir, ".archive.jsonl"),
			`${JSON.stringify({
				v: 1,
				archiveId: "arc_vec_1",
				originalFile: "user_vec.md",
				originalContent: "---\nname: Vec\n---\nVectorized memory\n",
				replacedAt: new Date().toISOString(),
				reason: "superseded",
			})}\n`,
			"utf8",
		);
		await handlers["memory.restoreArchive"]?.({ archiveId: "arc_vec_1" });
		await vi.waitFor(() => {
			expect(cache.get(buildMemoryVectorKey("global", "", "user_vec.md"))).toBeDefined();
		});
		expect(embedTexts).toHaveBeenCalledTimes(1);
	} finally {
		cache.close();
	}
});

it("scopes project undoActivity sync & vector invalidation strictly to projectCwd and rejects invalid lock/upsert inputs", async () => {
	const agentDir = makeTempDir();
	const projA = join(agentDir, "proj-a");
	const projAMem = join(projA, ".pi", "pi-core", "memory");
	mkdirSync(projAMem, { recursive: true });
	const events: DroneEvent[] = [];
	const cache = new MemoryVectorCache(agentDir);
	const { appendMemoryActivity } = await import("../../services/memory-activity-log");
	const { hashMemoryProjectPath } = await import("../../services/memory-vector-cache");
	try {
		const file = "project_rule.md";
		writeFileSync(join(projAMem, file), "---\nname: Rule\n---\nUse GRCh38\n", "utf8");
		const pHash = hashMemoryProjectPath(projA);
		cache.upsert({
			entryKey: buildMemoryVectorKey("project", pHash, file),
			layer: "project",
			projectHash: pHash,
			file,
			contentHash: "h1",
			fingerprint: "fp1",
			vector: new Float32Array(384).fill(0.5),
		});
		const act = await appendMemoryActivity(agentDir, {
			layer: "project",
			projectCwd: projA,
			riskTier: "L1_AUTO",
			origin: "ask_user",
			action: "add",
			summary: "Project rule",
			affectedFiles: [file],
			memoryDir: projAMem,
		});
		const ctx: NshHostContext = {
			backend: {},
			agentDir,
			defaultCwd: projA,
			workspaceRoots: new Set([projA]),
			emitEvent: (ev) => events.push(ev),
		};
		const handlers = createMemoryLifecycleHandlers(ctx, {
			resolveMemoryCwd: async (_c, p) => String(p),
			decodeRefId: (id) => {
				const [, layer, f] = id.split(":");
				return (layer === "global" || layer === "project") && f ? { kind: "file", layer, file: f } : null;
			},
			encodeRefId: (ref) => (ref.kind === "file" ? `file:${ref.layer}:${ref.file}` : ""),
			upsert: async () => ({ id: "", scope: "global", title: "", content: "", updatedAt: 0 }),
			vectorCache: cache,
			loadPiCore: async () => undefined,
		});

		await handlers["memory.undoActivity"]?.({ activityId: act.activityId });
		expect(existsSync(join(projAMem, file))).toBe(false);
		expect(cache.get(buildMemoryVectorKey("project", pHash, file))).toBeUndefined();
		const syncEv = events.find((e) => e.type === "memory_ledger_changed");
		expect(syncEv).toMatchObject({ type: "memory_ledger_changed", scope: "project", projectCwd: projA });

		await expect(
			handlers["memory.toggleLock"]?.({ id: "file:global:core-profile.md", locked: true }),
		).rejects.toMatchObject({ code: "INVALID_ARGS" });
		await expect(
			handlers["memory.toggleLock"]?.({ id: "file:global:feedback.md", locked: "yes" }),
		).rejects.toMatchObject({ code: "INVALID_ARGS" });
		await expect(
			handlers["memory.upsertCoreProfile"]?.({ layer: "bad", category: "style", text: "Hello" }),
		).rejects.toMatchObject({ code: "INVALID_ARGS" });
	} finally {
		cache.close();
	}
});

function seedArchiveFixture() {
	const agentDir = makeTempDir();
	const projA = join(agentDir, "proj-a");
	const globalMemDir = join(agentDir, "pi-core", "memory");
	const projAMemDir = join(projA, ".pi", "pi-core", "memory");
	mkdirSync(globalMemDir, { recursive: true });
	mkdirSync(projAMemDir, { recursive: true });
	const writeRow = (dir: string, archiveId: string, originalFile: string, replacedAt: string) =>
		writeFileSync(
			join(dir, ".archive.jsonl"),
			`${JSON.stringify({ v: 1, archiveId, originalFile, originalContent: "---\nname: Archived\ntype: user\n---\nBody\n", replacedAt, reason: "superseded" })}\n`,
			"utf8",
		);
	writeRow(globalMemDir, "arc_global_only", "user_global_archived.md", "2026-12-27T10:00:00.000Z");
	writeRow(projAMemDir, "arc_proj_only", "proj_a_archived.md", "2026-12-27T11:00:00.000Z");
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: projA,
		workspaceRoots: new Set([projA]),
		emitEvent: () => undefined,
	};
	const handlers = createMemoryLifecycleHandlers(ctx, {
		resolveMemoryCwd: async (_c, p) => String(p),
		decodeRefId: () => null,
		encodeRefId: (ref) => (ref.kind === "file" ? `file:${ref.layer}:${ref.file}` : ""),
		upsert: async () => ({ id: "", scope: "global", title: "", content: "", updatedAt: 0 }),
		loadPiCore: async () => createMockPiCoreLib(agentDir),
	});
	return { projA, globalMemDir, projAMemDir, handlers };
}

it("keeps listArchive and restoreArchive strictly scoped between global (undefined projectCwd) and project layers", async () => {
	const { projA, globalMemDir, projAMemDir, handlers } = seedArchiveFixture();
	const listed = (await handlers["memory.listArchive"]?.({ projectCwd: projA })) as Array<{
		archiveId: string;
		layer: string;
		projectCwd?: string;
	}>;
	const globalRow = listed.find((r) => r.archiveId === "arc_global_only");
	expect(globalRow).toMatchObject({ archiveId: "arc_global_only", layer: "global" });
	expect(globalRow?.projectCwd).toBeUndefined();
	expect(listed.find((r) => r.archiveId === "arc_proj_only")).toMatchObject({
		archiveId: "arc_proj_only",
		layer: "project",
		projectCwd: projA,
	});

	await expect(
		handlers["memory.restoreArchive"]?.({ archiveId: "arc_global_only", projectCwd: projA }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });

	const restoredGlobal = (await handlers["memory.restoreArchive"]?.({
		archiveId: "arc_global_only",
	})) as { id: string; scope: string; projectCwd?: string };
	expect(restoredGlobal).toMatchObject({ id: "file:global:user_global_archived.md", scope: "global" });
	expect(restoredGlobal.projectCwd).toBeUndefined();
	expect(existsSync(join(globalMemDir, "user_global_archived.md"))).toBe(true);
	expect(existsSync(join(projAMemDir, "user_global_archived.md"))).toBe(false);

	const restoredProj = (await handlers["memory.restoreArchive"]?.({
		archiveId: "arc_proj_only",
		projectCwd: projA,
	})) as { id: string; scope: string; projectCwd?: string };
	expect(restoredProj).toMatchObject({
		id: "file:project:proj_a_archived.md",
		scope: "project",
		projectCwd: projA,
	});
	expect(existsSync(join(projAMemDir, "proj_a_archived.md"))).toBe(true);
});

it("P2-B: rejects silent overwrite of locked Core Profile items with LOCKED_ITEM until unlocked or confirmed", async () => {
	const { agentDir, handlers } = createFixture();
	const up = (p: Record<string, unknown>) =>
		handlers["memory.upsertCoreProfile"]?.(p) as Promise<{ id: string; locked: boolean; text: string }>;
	const created = await up({ layer: "global", category: "style", text: "使用 Okabe-Ito 配色", locked: true });
	const corePath = join(agentDir, "pi-core", "memory", "core-profile.md");
	const bytesBefore = readFileSync(corePath);
	await expect(
		up({ id: created.id, layer: "global", category: "style", text: "改用彩虹色" }),
	).rejects.toMatchObject({
		code: "LOCKED_ITEM",
	});
	expect(readFileSync(corePath).equals(bytesBefore)).toBe(true);
	const confirmed = await up({
		id: created.id,
		layer: "global",
		category: "style",
		text: "使用 Okabe-Ito 色盲友好配色",
		confirmLockedOverwrite: true,
	});
	expect(confirmed).toMatchObject({ id: created.id, text: "使用 Okabe-Ito 色盲友好配色", locked: true });
	await handlers["memory.toggleLock"]?.({ id: created.id, locked: false });
	expect(
		await up({ id: created.id, layer: "global", category: "style", text: "解锁后允许改写" }),
	).toMatchObject({
		text: "解锁后允许改写",
		locked: false,
	});
});

it("R2-NEW-P0: supports CJK Layer 1 filenames in toggleLock (file ref & act_*) and undoActivity", async () => {
	const { agentDir, handlers } = createFixture();
	const { appendMemoryActivity } = await import("../../services/memory-activity-log");
	const memDir = join(agentDir, "pi-core", "memory");
	const file = "feedback_昆虫线粒体过滤新规则.md";
	mkdirSync(memDir, { recursive: true });
	writeFileSync(
		join(memDir, file),
		"---\nname: 昆虫线粒体过滤新规则\ntype: feedback\n---\n阈值 < 5%\n",
		"utf8",
	);
	const act = await appendMemoryActivity(agentDir, {
		layer: "global",
		riskTier: "L1_AUTO",
		origin: "auto_chat",
		action: "add",
		summary: "新增中文规则",
		targetId: `file:global:${file}`,
		affectedFiles: [file],
		memoryDir: memDir,
	});
	await handlers["memory.toggleLock"]?.({ id: `file:global:${file}`, locked: true });
	expect(readFileSync(join(memDir, file), "utf8")).toContain("locked: true");
	await handlers["memory.toggleLock"]?.({ id: act.activityId, locked: false });
	expect(readFileSync(join(memDir, file), "utf8")).not.toContain("locked: true");
	expect(await handlers["memory.undoActivity"]?.({ activityId: act.activityId })).toMatchObject({
		undone: true,
		removedFiles: [file],
	});
	expect(existsSync(join(memDir, file))).toBe(false);
});
