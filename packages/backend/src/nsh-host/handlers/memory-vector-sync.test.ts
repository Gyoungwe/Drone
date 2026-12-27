import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { HarnessHost } from "../../extensions/harness-host";
import { createMemoryVectorLookup } from "../../extensions/memory-host-bridges";
import { MemorySyncBus } from "../../services/memory-sync-bus";
import {
	buildMemoryVectorKey,
	hashMemoryProjectPath,
	MEMORY_VECTORS_DB_FILENAME,
	MemoryVectorCache,
} from "../../services/memory-vector-cache";
import type { MemoryItem, NshHostContext, RpcHandler } from "../types";
import { createMemoryHandlers } from "./memory";

interface FakeEntry {
	ref: { kind: "file"; layer: "project" | "global"; file: string };
	layer: "project" | "global";
	title: string;
	body: string;
	updatedAt: number;
}

function createFakeMemoryPort() {
	const projectStore = new Map<string, FakeEntry>();
	let seq = 0;
	return {
		entries: async () => ({ project: [...projectStore.values()], global: [] }),
		create: async (_cwd: string, input: { layer: "project" | "global"; title: string; body: string }) => {
			seq += 1;
			const ref = { kind: "file" as const, layer: input.layer, file: `m-${seq}.md` };
			projectStore.set(ref.file, {
				ref,
				layer: input.layer,
				title: input.title,
				body: input.body,
				updatedAt: Date.now(),
			});
			return { ref };
		},
		edit: async () => undefined,
		delete: async (_cwd: string, ref: { file: string }) => {
			projectStore.delete(ref.file);
			return { removed: true };
		},
	};
}

function invoke(handlers: Record<string, RpcHandler>, name: string, ...args: unknown[]) {
	const fn = handlers[name];
	if (!fn) throw new Error(`Missing handler: ${name}`);
	return fn(...args);
}

it("P3-B & P1-B: memory.upsert/remove refresh & invalidate memory-vectors.sqlite and broadcast via memorySyncBus", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "mem-vec-sync-")));
	const [agentDir, projectA] = [join(root, "agent"), join(root, "project-a")];
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(projectA, { recursive: true })]);
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	const vec = new Float32Array(384).fill(0.125);
	const embedTexts = vi.fn(async () => ({ vectors: [vec], dimension: 384, model: "test-384" }));
	const syncBus = new MemorySyncBus();
	const syncedEvents: unknown[] = [];
	const off = syncBus.attachSession("sess-a", projectA, { emit: (_t, p) => syncedEvents.push(p) });
	const cleanups: Array<() => void> = [];
	const ctx: NshHostContext = {
		onClose: (cb) => cleanups.push(cb),
		memorySyncBus: syncBus,
		backend: {
			memory: createFakeMemoryPort() as unknown as NonNullable<NshHostContext["backend"]["memory"]>,
			localEmbed: {
				createRecallEmbedder: () => ({ dimension: 384, embedTexts }),
			} as unknown as NshHostContext["backend"]["localEmbed"],
		},
		agentDir,
		defaultCwd: projectA,
		workspaceRoots: new Set([projectA]),
		emitEvent: () => undefined,
	};
	const handlers = createMemoryHandlers(ctx);
	const readerCache = new MemoryVectorCache(agentDir);
	try {
		const saved = (await invoke(handlers, "memory.upsert", {
			scope: "project",
			projectCwd: projectA,
			title: "Project A HPC node",
			content: "Submit GPU jobs to 10.2.151.153",
		})) as MemoryItem;
		const file = saved.id.split(":").slice(2).join(":");
		const key = buildMemoryVectorKey("project", hashMemoryProjectPath(projectA), file);
		await vi.waitFor(() => expect(readerCache.get(key)?.dimension).toBe(384));
		expect(embedTexts).toHaveBeenCalledTimes(1);
		expect(syncedEvents[0]).toMatchObject({ scope: "project", projectCwd: projectA, kind: "add" });

		const hits = createMemoryVectorLookup(() => readerCache)([
			{ id: saved.id, layer: "project", file, projectPath: projectA },
		]);
		expect(hits.get(`project:${file}`)?.length).toBe(384);

		await invoke(handlers, "memory.remove", saved.id, projectA);
		expect(readerCache.get(key)).toBeUndefined();
		expect(syncedEvents[1]).toMatchObject({ scope: "project", projectCwd: projectA, kind: "undo" });
	} finally {
		off();
		readerCache.close();
		for (const cb of cleanups) cb();
	}
});

it("keeps memory-vectors.sqlite strictly lazy on createMemoryHandlers and read-only HarnessHost lookup", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "mem-vec-lazy-")));
	const [agentDir, proj] = [join(root, "agent"), join(root, "proj")];
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(proj, { recursive: true })]);
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	const dbPath = join(agentDir, "drone", MEMORY_VECTORS_DB_FILENAME);
	createMemoryHandlers({
		backend: {
			memory: createFakeMemoryPort() as unknown as NonNullable<NshHostContext["backend"]["memory"]>,
		},
		agentDir,
		defaultCwd: proj,
		workspaceRoots: new Set([proj]),
		emitEvent: () => undefined,
	});
	expect(existsSync(dbPath)).toBe(false);

	const host = new HarnessHost({ roots: () => [], agentDir: () => agentDir, keyProtector: () => undefined });
	const hits = host.deps().memoryVectorLookup?.([{ id: "m1", layer: "global", file: "missing.md" }]);
	expect(hits?.size).toBe(0);
	expect(existsSync(dbPath)).toBe(false);
	host.disposeMemoryVectorCache();
});
