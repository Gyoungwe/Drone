import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { attachMemoryConflictBridge, MEMORY_CONFLICT_CHANNEL } from "../../extensions/memory-host-bridges";
import type { NshHostContext } from "../types";
import { createMemoryLifecycleHandlers } from "./memory-lifecycle";
import { createMockPiCoreLib } from "./memory-lifecycle.test-utils";

const tempDirs: string[] = [];
function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-mem-s3-"));
	tempDirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createFixture(withPiCore = true) {
	const agentDir = makeTempDir();
	const projCwd = join(agentDir, "project-x");
	mkdirSync(projCwd, { recursive: true });
	const upserted: unknown[] = [];
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: projCwd,
		workspaceRoots: new Set([projCwd]),
		emitEvent: () => undefined,
	};
	const handlers = createMemoryLifecycleHandlers(ctx, {
		resolveMemoryCwd: async (_c, p) => String(p),
		decodeRefId: (id) => {
			const [, layer, file] = id.split(":");
			return (layer === "global" || layer === "project") && file ? { kind: "file", layer, file } : null;
		},
		encodeRefId: (ref) => (ref.kind === "file" ? `file:${ref.layer}:${ref.file}` : ""),
		upsert: async (_c, raw) => {
			upserted.push(raw);
			return {
				id: "file:project:feedback_plot.md",
				scope: "project",
				title: "Plot font",
				content: "Use Helvetica 9pt",
				updatedAt: Date.now(),
			};
		},
		loadPiCore: async () => (withPiCore ? createMockPiCoreLib(agentDir) : undefined),
	});
	return { agentDir, projCwd, upserted, handlers };
}

it("P0-3: fails closed with SERVICE_UNAVAILABLE when pi-core library is unavailable", async () => {
	const { handlers } = createFixture(false);
	await expect(handlers["memory.listCoreProfile"]?.({})).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
	});
	await expect(
		handlers["memory.upsertCoreProfile"]?.({ layer: "global", category: "style", text: "Arial 8pt" }),
	).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	await expect(
		handlers["memory.demoteCoreProfile"]?.({ id: "cp_12345678", scope: "global" }),
	).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	await expect(handlers["memory.toggleLock"]?.({ id: "cp_12345678", locked: true })).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
	});
	await expect(
		handlers["memory.toggleLock"]?.({ id: "file:global:feedback_a.md", locked: true }),
	).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	await expect(handlers["memory.listArchive"]?.({ scope: "global" })).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
	});
	await expect(handlers["memory.restoreArchive"]?.({ archiveId: "arc_1" })).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
	});
});

it("P1-2: allows benign technical rules mentioning token/secret/password while rejecting real credentials", async () => {
	const { handlers } = createFixture(true);
	for (const okText of [
		"Prompt cache max 180 tokens; rotate secret password every 90 days",
		"Token budget: 180 for recall context",
		"Basic plotting defaults with Primary key: gene_id and bypass=false",
		"Basic visualization defaults",
		"Basic bioinformatics workflow",
	]) {
		const benign = (await handlers["memory.upsertCoreProfile"]?.({
			layer: "global",
			category: "workflow",
			text: okText,
		})) as { id: string; text: string };
		expect(benign.text).toBe(okText);
	}

	for (const bad of [
		"Use key sk-proj-1234567890abcdefghijklmnop123456",
		"GitHub PAT ghp_1234567890abcdefghij1234567890abcdef",
		"Header Authorization: Bearer supersecretvalue1234567890",
		"Bearer sk-proj-1234567890abcdefghijklmnop123456",
		"Bearer opaque-prod-token-987654321",
		'bearer "quoted secret token"',
		"Basic dXNlcjpwYXNz",
		"Basic dXNlcjpwYXNzMTIzNA==",
		"X-Api-Key: my-live-key-12345",
		"OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop123456",
		"ANTHROPIC_API_KEY = 'sk-ant-1234567890abcdef'",
		"DB_PASSWORD=mysecretpassword",
		'{"client_secret": "topsecret123"}',
		"AWS_KEY=AKIA1234567890ABCDEF",
		"-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----",
		"API_KEY\n=\nsecret123",
		"Rule\uFEFFhidden",
		"Rule\u202Eevil",
		"Rule\u0000nul",
	]) {
		await expect(
			handlers["memory.upsertCoreProfile"]?.({ layer: "global", category: "workflow", text: bad }),
		).rejects.toMatchObject({ code: "INVALID_ARGS" });
	}
});

it("P1-2 ReDoS & P0-1 unsafe existingFile guard: linear-time secret check and traversal/Windows-reserved existingFile stripping", async () => {
	const { containsSecretOrUnsafeContent } = await import("../../extensions/ask-user-memory-proposal");
	const start = performance.now();
	expect(containsSecretOrUnsafeContent(`${"a_".repeat(4000)}end`)).toBe(false);
	expect(performance.now() - start).toBeLessThan(100);

	const { agentDir, projCwd, handlers } = createFixture(true);
	const listeners = new Set<(p: unknown) => void>();
	const bus = {
		on: (_ch: string, fn: (p: unknown) => void) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		emit: (p: unknown) => {
			for (const fn of listeners) fn(p);
		},
	};
	const off = attachMemoryConflictBridge(
		bus as never,
		{ isProjectTrusted: () => true } as never,
		{ agentDir },
		{ cwd: projCwd, projectTrusted: true },
	);
	try {
		for (const [idx, badFile] of ["../evil.md", "CON.md", "NUL.md", "bad\u202E.md", "a\u0000.md"].entries()) {
			bus.emit({
				v: 1,
				layer: "project",
				projectCwd: projCwd,
				reason: "touches_locked_rule",
				existingFile: badFile,
				existingText: "Existing rule",
				existingLocked: true,
				candidateText: `Candidate ${idx}`,
				candidateOrigin: "observation",
			});
		}
	} finally {
		off();
	}
	await vi.waitFor(async () => {
		const listed = (await handlers["memory.listConflicts"]?.({ projectCwd: projCwd })) as Array<{
			existingFile?: string;
		}>;
		expect(listed).toHaveLength(5);
		expect(listed.every((c) => c.existingFile === undefined)).toBe(true);
	});
});

function emitP01Conflicts(agentDir: string, projCwd: string, globalId: string, projId: string) {
	expect(MEMORY_CONFLICT_CHANNEL).toBe("drone:memory-conflict/v1");
	const listeners = new Set<(p: unknown) => void>();
	const bus = {
		on: (_ch: string, fn: (p: unknown) => void) => {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		emit: (p: unknown) => {
			for (const fn of listeners) fn(p);
		},
	};
	const off = attachMemoryConflictBridge(
		bus as never,
		{ isProjectTrusted: () => true } as never,
		{ agentDir },
		{ cwd: projCwd, projectTrusted: true },
	);
	try {
		bus.emit({
			layer: "core_profile",
			existingId: globalId,
			existingText: "默认使用 Okabe-Ito 配色",
			candidateText: "Missing version field",
		});
		bus.emit({
			v: 1,
			layer: "core_profile",
			reason: "touches_locked_rule",
			existingId: globalId,
			existingFile: "core-profile.md",
			existingText: "默认使用 Okabe-Ito 配色",
			existingLocked: true,
			candidateText: "改用 Viridis 色板",
			candidateOrigin: "observation",
			candidateMeta: { category: "style" },
		});
		bus.emit({
			v: 1,
			layer: "core_profile",
			projectCwd: projCwd,
			reason: "touches_locked_rule",
			existingId: projId,
			existingFile: "core-profile.md",
			existingText: "本项目使用 GRCh38",
			existingLocked: true,
			candidateText: "本项目改用 T2T-CHM13",
			candidateOrigin: "observation",
			candidateMeta: { category: "genome" },
		});
		bus.emit({
			v: 1,
			layer: "project",
			projectCwd: projCwd,
			reason: "touches_locked_rule",
			existingFile: "feedback_plot.md",
			existingText: "Use Arial 8pt",
			existingLocked: true,
			candidateText: "Use Helvetica 9pt",
			candidateOrigin: "observation",
			candidateMeta: { title: "Plot font", type: "feedback" },
		});
	} finally {
		off();
	}
}

it("P0-1: end-to-end auto_chat L3 conflict (global & project core_profile + Layer 1) overwrites target on adopt_new without duplicates", async () => {
	const { agentDir, projCwd, upserted, handlers } = createFixture(true);
	const globalCp = (await handlers["memory.upsertCoreProfile"]?.({
		layer: "global",
		category: "style",
		text: "默认使用 Okabe-Ito 配色",
		locked: true,
	})) as { id: string };
	const projCp = (await handlers["memory.upsertCoreProfile"]?.({
		layer: "project",
		projectCwd: projCwd,
		category: "genome",
		text: "本项目使用 GRCh38",
		locked: true,
	})) as { id: string };
	emitP01Conflicts(agentDir, projCwd, globalCp.id, projCp.id);

	let conflicts: Array<{ conflictId: string }> = [];
	await vi.waitFor(async () => {
		conflicts = (await handlers["memory.listConflicts"]?.({ projectCwd: projCwd })) as typeof conflicts;
		expect(conflicts).toHaveLength(3);
	});
	for (const c of conflicts) {
		await handlers["memory.resolveConflict"]?.({ conflictId: c.conflictId, decision: "adopt_new" });
	}
	const snap = (await handlers["memory.listCoreProfile"]?.({ projectCwd: projCwd })) as {
		global: Array<{ id: string; category: string; text: string; locked: boolean }>;
		project: Array<{ id: string; category: string; text: string; locked: boolean }>;
	};
	expect(snap.global).toEqual([
		expect.objectContaining({ id: globalCp.id, category: "style", text: "改用 Viridis 色板", locked: true }),
	]);
	expect(snap.project).toEqual([
		expect.objectContaining({
			id: projCp.id,
			category: "genome",
			text: "本项目改用 T2T-CHM13",
			locked: true,
		}),
	]);
	expect(upserted).toHaveLength(1);
	expect(upserted[0]).toMatchObject({
		id: "file:project:feedback_plot.md",
		scope: "project",
		projectCwd: realpathSync.native(projCwd),
	});
});

it("P0-1/P0-2 e2e: ask_user conflict against locked global core_profile overwrites target cp_* on adopt_new without creating Layer 1 duplicate", async () => {
	const { createAskUserAutoApplyDeps } = await import("../../services/ask-user-memory-bridge");
	const { routeAskUserMemoryProposal } = await import("../../services/memory-sync-bus");
	const { agentDir, projCwd, upserted, handlers } = createFixture(true);
	const mockLib = createMockPiCoreLib(agentDir);
	const created = (await handlers["memory.upsertCoreProfile"]?.({
		layer: "global",
		category: "bio",
		text: "RNA-seq 差异表达统一使用 DESeq2",
		locked: true,
	})) as { id: string };
	const autoApply = createAskUserAutoApplyDeps({
		agentDir,
		piCore: { lib: async () => mockLib as never },
	});
	const routed = await routeAskUserMemoryProposal(
		{
			traceId: "tr-ask-core-1",
			suggestedTitle: "差异表达工具",
			suggestedContent: "差异分析改用 edgeR 替代 DESeq2",
			sourceSessionId: "sess-ask-core",
			sourceProjectCwd: projCwd,
			suggestedType: "project",
			suggestedLayer: "project",
		},
		{ autoApply, emitProposal: vi.fn() },
	);
	expect(routed.route).toBe("conflict");
	expect(routed.conflictId).toBeTruthy();

	await handlers["memory.resolveConflict"]?.({ conflictId: routed.conflictId, decision: "adopt_new" });
	const snap = (await handlers["memory.listCoreProfile"]?.({ projectCwd: projCwd })) as {
		global: Array<{ id: string; category: string; text: string; locked: boolean }>;
		project: Array<{ id: string; category: string; text: string; locked: boolean }>;
	};
	expect(snap.global).toEqual([
		expect.objectContaining({
			id: created.id,
			category: "bio",
			text: "差异分析改用 edgeR 替代 DESeq2",
			locked: true,
		}),
	]);
	expect(snap.project).toEqual([]);
	expect(upserted).toHaveLength(0);
});
