import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { PiCoreLibraryLoader } from "../../extensions/pi-core-library";
import { createMemoryServicePort } from "../../services/memory-port";
import type { MemoryItem, NshHostContext } from "../types";
import { createMemoryHandlers } from "./memory";

it("propagates locked: true from demoted Core Profile and pi-core entries through memory.list", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "mem-locked-")));
	const agentDir = join(root, "agent");
	const projectA = join(root, "project-a");
	const globalMemDir = join(agentDir, "pi-core", "memory");
	await mkdir(globalMemDir, { recursive: true });
	await mkdir(projectA, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	const demotedFile = "user_demoted_cp_98a1a1cd.md";
	await writeFile(
		join(globalMemDir, demotedFile),
		"---\nname: 核心画像降级 · Never overwrite raw FASTQ\ntype: user\nlocked: true\n---\nNever overwrite raw FASTQ\n",
		"utf8",
	);

	const pkgRoot = join(agentDir, "ext-locked-stub", "@gyoungwe", "pi-core");
	await mkdir(pkgRoot, { recursive: true });
	await writeFile(
		join(pkgRoot, "package.json"),
		JSON.stringify({ name: "@gyoungwe/pi-core", version: "1.7.0", type: "module", main: "./index.mjs" }),
	);
	const stubCode = [
		"export const memoryHistory = () => ({ revisions: [] });",
		"export const listMemories = () => ({ entries: [",
		'  { file: "user_locked_direct.md", name: "Direct Locked", description: "", type: "user", body: "Pinned rule", author: "user", claim: "judgment", locked: true, externallyModified: false, hash: "h1" },',
		`  { file: ${JSON.stringify(demotedFile)}, name: "核心画像降级 · Never overwrite raw FASTQ", description: "", type: "user", body: "Never overwrite raw FASTQ", author: "user", claim: "judgment", externallyModified: false, hash: "h2" },`,
		'  { file: "user_unlocked.md", name: "Unlocked", description: "", type: "user", body: "Normal note", author: "user", claim: "judgment", locked: false, externallyModified: false, hash: "h3" },',
		"] });",
	].join("\n");
	await writeFile(join(pkgRoot, "index.mjs"), stubCode);

	const loader = new PiCoreLibraryLoader(() => ({
		name: "@gyoungwe/pi-core" as const,
		key: "pi-core",
		version: "1.7.0",
		root: pkgRoot,
		entries: [],
		skills: [],
	}));
	const ctx: NshHostContext = {
		backend: { memory: createMemoryServicePort(loader, { agentDir: () => agentDir }) },
		agentDir,
		defaultCwd: projectA,
		workspaceRoots: new Set([projectA]),
		emitEvent: () => undefined,
	};

	const handlers = createMemoryHandlers(ctx);
	const items = (await handlers["memory.list"]?.("global")) as MemoryItem[];
	expect(items.find((i) => i.id === "file:global:user_locked_direct.md")?.locked).toBe(true);
	expect(items.find((i) => i.id === `file:global:${demotedFile}`)?.locked).toBe(true);
	expect(items.find((i) => i.id === "file:global:user_unlocked.md")?.locked).toBeUndefined();
});
