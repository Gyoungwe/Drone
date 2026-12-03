import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { PiCoreLibraryLoader } from "../src/extensions/pi-core-library";
import { MemoryStore } from "../src/memory/store";
import { memoryDir, writeMemory } from "../src/project/project-memory";
import { canonicalProjectId } from "../src/project-id";
import { createMemoryServicePort } from "../src/services/memory-port";

// T756 review: promoting an observation from the memory page writes a pi-core file entry (as the
// user), not the retired `.pi/memory` folder pi-core stops reading after its migration.

const STAGED_PI_CORE = resolve(
	import.meta.dirname,
	"../../desktop/extension-packages/node_modules/@gyoungwe/pi-core",
);

const cleanups = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
});

it("promotes an observation into pi-core's project layer as the user and drops the observation", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "drone-promote-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(cwd, { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	const store = new MemoryStore(join(agentDir, "memory", "memory.db"));
	cleanups.push(async () => {
		store.close();
		await rm(root, { recursive: true, force: true });
	});
	const piCore = new PiCoreLibraryLoader(() => ({ key: "pi-core", root: STAGED_PI_CORE }));
	const port = createMemoryServicePort(store, piCore);
	const projectId = canonicalProjectId(cwd);
	store.add({
		projectId,
		sessionId: "s1",
		sourceKey: "c1",
		kind: "command",
		title: "Rscript deseq2.R",
		body: "样本数不足",
	});
	const [hit] = store.list(projectId);
	// A project with a 0.x entry: pi-core's first read copies `.pi/memory` once and never reads it again.
	writeMemory(cwd, { name: "旧条目", description: "旧条目", type: "project", body: "0.x" });
	const lib = await piCore.lib();
	expect(lib.listMemories({ layer: "project", projectPath: cwd }).entries.map((entry) => entry.name)).toEqual(
		["旧条目"],
	);
	const legacy = readdirSync(memoryDir(cwd)).sort();

	await port.promote(cwd, hit.id);

	const entries = lib
		.listMemories({ layer: "project", projectPath: cwd })
		.entries.filter((entry) => entry.name !== "旧条目");
	expect(entries).toHaveLength(1);
	expect(entries[0]).toMatchObject({ type: "project", description: "Rscript deseq2.R", author: "user" });
	expect(entries[0].body).toContain("样本数不足");
	expect(readdirSync(memoryDir(cwd)).sort()).toEqual(legacy);
	expect(store.list(projectId)).toEqual([]);
	// The memory page lists it as a file entry the user wrote.
	const page = await port.entries(cwd);
	expect(page.project?.find((entry) => entry.title === entries[0].name)).toMatchObject({
		kind: "file",
		author: "user",
	});
}, 30_000);
