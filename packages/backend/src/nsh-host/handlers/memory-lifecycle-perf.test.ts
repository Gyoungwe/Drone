import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { appendMemoryActivity } from "../../services/memory-activity-log";
import type { MemoryArchiveEntry, NshHostContext } from "../types";
import { createMemoryLifecycleHandlers } from "./memory-lifecycle";
import { createMockPiCoreLib } from "./memory-lifecycle.test-utils";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		readFileSync: vi.fn(actual.readFileSync),
	};
});

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-mem-perf-"));
	tempDirs.push(dir);
	return dir;
}

function tryFileSymlinkSync(target: string, linkPath: string): boolean {
	try {
		symlinkSync(target, linkPath);
		return true;
	} catch (err) {
		if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") return false;
		throw err;
	}
}

afterEach(() => {
	vi.mocked(readFileSync).mockClear();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createHandlers(agentDir: string, root: string, loadPiCore?: () => Promise<undefined>) {
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	};
	return createMemoryLifecycleHandlers(ctx, {
		resolveMemoryCwd: async (_c, p) => String(p),
		decodeRefId: (id) => {
			const [, layer, f] = id.split(":");
			return (layer === "global" || layer === "project") && f ? { kind: "file", layer, file: f } : null;
		},
		encodeRefId: (ref) => (ref.kind === "file" ? `file:${ref.layer}:${ref.file}` : ""),
		upsert: async () => ({ id: "", scope: "global", title: "", content: "", updatedAt: 0 }),
		loadPiCore: loadPiCore ?? (async () => createMockPiCoreLib(agentDir)),
	});
}

function readCallsFor(targetPath: string): number {
	return vi.mocked(readFileSync).mock.calls.filter((args) => String(args[0]) === targetPath).length;
}

it("caches Layer 1 and Core Profile lock state by (path, mtimeMs, size), invalidates on toggleLock, and fails closed on symlink", async () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const globalDir = join(agentDir, "pi-core", "memory");
	mkdirSync(globalDir, { recursive: true });

	const layer1File = "feedback_cache_hit.md";
	const layer1Path = join(globalDir, layer1File);
	const corePath = join(globalDir, "core-profile.md");
	writeFileSync(layer1Path, "---\nname: Plot font\ntype: feedback\n---\nUse Arial 8pt\n", "utf8");

	const handlers = createHandlers(agentDir, root);
	const cp = (await handlers["memory.upsertCoreProfile"]?.({
		layer: "global",
		category: "style",
		text: "Prefer Okabe-Ito palette",
	})) as { id: string };
	const actFile = await appendMemoryActivity(agentDir, {
		layer: "global",
		riskTier: "L1_AUTO",
		origin: "auto_chat",
		action: "add",
		summary: "Plot font",
		affectedFiles: [layer1File],
		memoryDir: globalDir,
	});

	vi.mocked(readFileSync).mockClear();
	const first = (await handlers["memory.listActivity"]?.({ limit: 10 })) as Array<{
		activityId: string;
		targetId?: string;
		locked?: boolean;
	}>;
	expect(first.find((r) => r.activityId === actFile.activityId)?.locked).toBe(false);
	expect(first.find((r) => r.targetId === cp.id)?.locked).toBe(false);
	expect(readCallsFor(layer1Path)).toBe(1);
	expect(readCallsFor(corePath)).toBe(1);

	// Second call with unchanged (mtimeMs, size): 0 readFileSync on Layer 1 & core-profile.md
	vi.mocked(readFileSync).mockClear();
	const second = (await handlers["memory.listActivity"]?.({ limit: 10 })) as Array<{
		activityId: string;
		targetId?: string;
		locked?: boolean;
	}>;
	expect(second.find((r) => r.activityId === actFile.activityId)?.locked).toBe(false);
	expect(second.find((r) => r.targetId === cp.id)?.locked).toBe(false);
	expect(readCallsFor(layer1Path)).toBe(0);
	expect(readCallsFor(corePath)).toBe(0);

	// toggleLock invalidates cache immediately: latest locked state is visible with zero stale cache
	await handlers["memory.toggleLock"]?.({ id: actFile.activityId, locked: true });
	await handlers["memory.toggleLock"]?.({ id: cp.id, locked: true });
	vi.mocked(readFileSync).mockClear();
	const afterLock = (await handlers["memory.listActivity"]?.({ limit: 10 })) as Array<{
		activityId: string;
		targetId?: string;
		locked?: boolean;
	}>;
	expect(afterLock.find((r) => r.activityId === actFile.activityId)?.locked).toBe(true);
	expect(afterLock.find((r) => r.targetId === cp.id)?.locked).toBe(true);
	expect(readCallsFor(layer1Path)).toBe(1);
	expect(readCallsFor(corePath)).toBe(1);

	// Replacing target with symlink fails closed with 0 readFileSync
	const outside = join(root, "outside.md");
	writeFileSync(outside, "---\nlocked: true\n---\nSecret\n", "utf8");
	unlinkSync(layer1Path);
	if (tryFileSymlinkSync(outside, layer1Path)) {
		vi.mocked(readFileSync).mockClear();
		const afterSymlink = (await handlers["memory.listActivity"]?.({ limit: 10 })) as Array<{
			activityId: string;
			locked?: boolean;
		}>;
		expect(afterSymlink.find((r) => r.activityId === actFile.activityId)?.locked).toBeUndefined();
		expect(readCallsFor(layer1Path)).toBe(0);
	}
});

it("strips YAML frontmatter into a clean archive excerpt while restoreArchive preserves exact original bytes", async () => {
	const root = makeTempDir();
	const agentDir = join(root, "agent");
	const globalDir = join(agentDir, "pi-core", "memory");
	mkdirSync(globalDir, { recursive: true });

	const rawContent =
		'---\nname: "DESeq2 收缩规范"\ndescription: RNA-seq LFC shrinkage rule\ntype: feedback\nlocked: true\n---\n\nAlways use apeglm shrinkage for LFC.\n';
	const archiveRow = {
		v: 1 as const,
		archiveId: "arc_fm_clean_1",
		originalFile: "feedback_deseq2.md",
		originalContent: rawContent,
		replacedAt: "2026-12-27T12:00:00.000Z",
		reason: "superseded",
	};
	writeFileSync(join(globalDir, ".archive.jsonl"), `${JSON.stringify(archiveRow)}\n`, "utf8");

	const handlers = createHandlers(agentDir, root);
	const listed = (await handlers["memory.listArchive"]?.({ scope: "global" })) as MemoryArchiveEntry[];
	expect(listed).toHaveLength(1);
	const entry = listed[0];
	expect(entry?.excerpt).toBe("DESeq2 收缩规范 — Always use apeglm shrinkage for LFC.");
	expect(entry?.excerpt).not.toContain("---");
	expect(entry?.excerpt).not.toContain("description:");
	expect(entry?.excerpt).not.toContain("type:");

	// Restored file bytes on disk must match original frontmatter + body 100% losslessly
	await handlers["memory.restoreArchive"]?.({ archiveId: "arc_fm_clean_1" });
	expect(readFileSync(join(globalDir, "feedback_deseq2.md"), "utf8")).toBe(rawContent);

	// Also verify pi-core listArchiveEntries path produces clean excerpt
	const piCoreHandlers = createMemoryLifecycleHandlers(
		{
			backend: {},
			agentDir,
			defaultCwd: root,
			workspaceRoots: new Set([root]),
			emitEvent: () => undefined,
		},
		{
			resolveMemoryCwd: async (_c, p) => String(p),
			decodeRefId: () => null,
			encodeRefId: () => "",
			upsert: async () => ({ id: "", scope: "global", title: "", content: "", updatedAt: 0 }),
			loadPiCore: async () => ({
				listArchiveEntries: () => [archiveRow],
			}),
		},
	);
	const piCoreListed = (await piCoreHandlers["memory.listArchive"]?.({
		scope: "global",
	})) as MemoryArchiveEntry[];
	expect(piCoreListed[0]?.excerpt).toBe("DESeq2 收缩规范 — Always use apeglm shrinkage for LFC.");
});
