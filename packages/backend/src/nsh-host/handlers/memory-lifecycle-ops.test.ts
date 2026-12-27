import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { appendMemoryActivity } from "../../services/memory-activity-log";
import type { DroneEvent, NshHostContext } from "../types";
import { createMemoryLifecycleHandlers } from "./memory-lifecycle";
import { createMockPiCoreLib } from "./memory-lifecycle.test-utils";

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
		loadPiCore: async () => createMockPiCoreLib(ctx.agentDir),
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

it("does not overwrite existing locked user_demoted_<id>.md and allocates a unique Layer 1 filename", async () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const globalDir = join(agentDir, "pi-core", "memory");
	mkdirSync(globalDir, { recursive: true });
	const handlers = makeHandlers({
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	});
	const created = (await handlers["memory.upsertCoreProfile"]?.({
		layer: "global",
		category: "workflow",
		text: "Prefer strict reproducibility",
	})) as { id: string };
	const existingLocked = `user_demoted_${created.id}.md`;
	const existingBody = "---\nname: user\nlocked: true\n---\nPre-existing locked note\n";
	writeFileSync(join(globalDir, existingLocked), existingBody, "utf8");

	const demoted = (await handlers["memory.demoteCoreProfile"]?.({
		id: created.id,
		scope: "global",
	})) as { demoted: true; id: string; targetPath?: string };
	expect(demoted.targetPath).toBe(`user_demoted_${created.id}_2.md`);
	expect(readFileSync(join(globalDir, existingLocked), "utf8")).toBe(existingBody);
	expect(readFileSync(join(globalDir, demoted.targetPath ?? ""), "utf8")).toContain(
		"Prefer strict reproducibility",
	);
});

it("keeps core-profile.md item intact when Layer 1 demote write hits a symlink", async () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const globalDir = join(agentDir, "pi-core", "memory");
	const outside = join(root, "outside.md");
	mkdirSync(globalDir, { recursive: true });
	writeFileSync(outside, "do not touch", "utf8");
	const handlers = makeHandlers({
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	});
	const created = (await handlers["memory.upsertCoreProfile"]?.({
		layer: "global",
		category: "workflow",
		text: "Must survive symlink write failure",
	})) as { id: string };
	symlinkSync(outside, join(globalDir, `user_demoted_${created.id}.md`));

	await expect(
		handlers["memory.demoteCoreProfile"]?.({ id: created.id, scope: "global" }),
	).rejects.toMatchObject({ code: "SYMLINK_REFUSED" });
	const listed = (await handlers["memory.listCoreProfile"]?.({})) as { global: Array<{ id: string }> };
	expect(listed.global.map((i) => i.id)).toContain(created.id);
	expect(readFileSync(outside, "utf8")).toBe("do not touch");
});

it("keeps global act_* strictly scoped to global even when projectCwd is passed, and rejects cross-project act_*", async () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const globalDir = join(agentDir, "pi-core", "memory");
	const projA = join(root, "proj-a");
	const projB = join(root, "proj-b");
	mkdirSync(globalDir, { recursive: true });
	mkdirSync(join(projA, ".pi", "pi-core", "memory"), { recursive: true });
	mkdirSync(join(projB, ".pi", "pi-core", "memory"), { recursive: true });
	const handlers = makeHandlers({
		backend: {},
		agentDir,
		defaultCwd: projA,
		workspaceRoots: new Set([projA, projB]),
		emitEvent: () => undefined,
	});
	const globalCp = (await handlers["memory.upsertCoreProfile"]?.({
		layer: "global",
		category: "style",
		text: "Global iron rule",
	})) as { id: string };
	// Seed same ID in projA core-profile.md to verify zero cross-layer misbinding!
	writeFileSync(
		join(projA, ".pi", "pi-core", "memory", "core-profile.md"),
		`---\nv: 1\nkind: core-profile\nmaxItems: 10\n---\n- [id:${globalCp.id}] [locked:false] [cat:style] [src:user_manual] [at:2026-12-27] Project A rule\n`,
		"utf8",
	);
	const acts = (await handlers["memory.listActivity"]?.({ limit: 10 })) as Array<{
		activityId: string;
		targetId?: string;
	}>;
	const globalAct = acts.find((a) => a.targetId === globalCp.id);
	expect(globalAct).toBeDefined();

	await handlers["memory.toggleLock"]?.({ id: globalAct?.activityId, locked: true, projectCwd: projA });
	const snap = (await handlers["memory.listCoreProfile"]?.({ projectCwd: projA })) as {
		global: Array<{ id: string; locked: boolean }>;
		project: Array<{ id: string; locked: boolean }>;
	};
	expect(snap.global.find((i) => i.id === globalCp.id)?.locked).toBe(true);
	expect(snap.project.find((i) => i.id === globalCp.id)?.locked).toBe(false);

	// Project B activity must fail-closed when projectCwd is omitted or mismatches
	const projBAct = await appendMemoryActivity(agentDir, {
		layer: "project",
		projectCwd: projB,
		riskTier: "L1_AUTO",
		origin: "ask_user",
		action: "add",
		summary: "Proj B rule",
		affectedFiles: ["proj_b.md"],
		memoryDir: join(projB, ".pi", "pi-core", "memory"),
	});
	await expect(
		handlers["memory.toggleLock"]?.({ id: projBAct.activityId, locked: true }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	await expect(
		handlers["memory.toggleLock"]?.({ id: projBAct.activityId, locked: true, projectCwd: projA }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("preserves locked: true in Layer 1 frontmatter when demoting a locked Core Profile item", async () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const globalDir = join(agentDir, "pi-core", "memory");
	mkdirSync(globalDir, { recursive: true });
	const handlers = makeHandlers({
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	});
	const created = (await handlers["memory.upsertCoreProfile"]?.({
		layer: "global",
		category: "safety",
		text: "Never overwrite raw sequencing FASTQ",
		locked: true,
	})) as { id: string };

	const demoted = (await handlers["memory.demoteCoreProfile"]?.({
		id: created.id,
		scope: "global",
	})) as { demoted: true; id: string; targetPath?: string };
	expect(demoted.targetPath).toBe(`user_demoted_${created.id}.md`);
	const content = readFileSync(join(globalDir, demoted.targetPath ?? ""), "utf8");
	expect(content).toContain("locked: true");
	expect(content).toContain('name: "Core profile (safety)"');
	expect(content).toContain("Never overwrite raw sequencing FASTQ");
});

it("reflects live locked state in memory.listActivity after toggleLock(true) and toggleLock(false)", async () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const globalDir = join(agentDir, "pi-core", "memory");
	mkdirSync(globalDir, { recursive: true });
	const layer1File = "user_deseq2_shrinkage.md";
	writeFileSync(
		join(globalDir, layer1File),
		"---\nname: DESeq2 Shrinkage\ntype: user\n---\nUse apeglm shrinkage\n",
		"utf8",
	);
	const act = await appendMemoryActivity(agentDir, {
		layer: "global",
		riskTier: "L1_AUTO",
		origin: "auto_chat",
		action: "add",
		summary: "DESeq2 shrinkage preference",
		affectedFiles: [layer1File],
		memoryDir: globalDir,
	});
	const handlers = makeHandlers({
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	});

	const before = (await handlers["memory.listActivity"]?.({ limit: 10 })) as Array<{
		activityId: string;
		locked?: boolean;
	}>;
	expect(before.find((a) => a.activityId === act.activityId)?.locked).toBe(false);

	await handlers["memory.toggleLock"]?.({ id: act.activityId, locked: true });
	const afterLock = (await handlers["memory.listActivity"]?.({ limit: 10 })) as Array<{
		activityId: string;
		locked?: boolean;
	}>;
	expect(afterLock.find((a) => a.activityId === act.activityId)?.locked).toBe(true);

	await handlers["memory.toggleLock"]?.({ id: act.activityId, locked: false });
	const afterUnlock = (await handlers["memory.listActivity"]?.({ limit: 10 })) as Array<{
		activityId: string;
		locked?: boolean;
	}>;
	expect(afterUnlock.find((a) => a.activityId === act.activityId)?.locked).toBe(false);
});
