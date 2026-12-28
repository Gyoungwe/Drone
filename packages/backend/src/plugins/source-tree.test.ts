import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PluginRegistryStore } from "./registry";
import {
	assertSafeTreeRelativePath,
	copyStaticSnapshot,
	readPluginSkillDoc,
	readSafeSourceTree,
	validateSourceTreeEntries,
} from "./source-tree";

describe("source-tree security guardrails", () => {
	it("rejects path traversal, absolute paths, drive letters, backslashes, and prototype keys", () => {
		for (const bad of [
			"../secret.txt",
			"skills/../../etc/passwd",
			"/etc/passwd",
			"C:/Windows/System32",
			"skills\\foo\\SKILL.md",
			"skills/\0evil/SKILL.md",
			"__proto__/pollute.json",
			"skills/constructor/SKILL.md",
			"skills/prototype/SKILL.md",
			"%2e%2e/secret.txt",
			"skills/%2e%2e/etc/passwd",
			"skills/foo%2fbar/SKILL.md",
			"skills/foo%5cbar/SKILL.md",
			"skills/foo%00bar/SKILL.md",
			"%252e%252e/secret.txt",
		]) {
			expect(() => assertSafeTreeRelativePath(bad), `expected ${bad} to be rejected`).toThrow();
		}
	});

	it("rejects case-insensitive collisions and zip-bomb size/count limits", () => {
		expect(() =>
			validateSourceTreeEntries([
				{ relativePath: "skills/demo/SKILL.md", content: Buffer.from("a") },
				{ relativePath: "skills/demo/skill.md", content: Buffer.from("b") },
			]),
		).toThrow(/CASE_COLLISION|collision/iu);

		expect(() =>
			validateSourceTreeEntries([{ relativePath: "big.bin", content: Buffer.alloc(1024, 0x61) }], {
				maxFileBytes: 512,
			}),
		).toThrow(/exceeds max size/iu);

		expect(() =>
			validateSourceTreeEntries(
				[
					{ relativePath: "a.txt", content: Buffer.alloc(400, 0x61) },
					{ relativePath: "b.txt", content: Buffer.alloc(400, 0x61) },
				],
				{ maxTotalBytes: 600 },
			),
		).toThrow(/exceeds limit/iu);

		expect(() =>
			validateSourceTreeEntries(
				[
					{ relativePath: "a.txt", content: Buffer.from("1") },
					{ relativePath: "b.txt", content: Buffer.from("2") },
					{ relativePath: "c.txt", content: Buffer.from("3") },
				],
				{ maxFiles: 2 },
			),
		).toThrow(/file count exceeds/iu);
	});

	it("refuses symlinks in local plugin directory and copies static snapshots as 0600 files", async ({
		onTestFinished,
	}) => {
		const root = await mkdtemp(join(tmpdir(), "drone-src-tree-"));
		onTestFinished(() => rm(root, { recursive: true, force: true }));

		const goodDir = join(root, "good");
		await mkdir(join(goodDir, "skills", "demo"), { recursive: true });
		await writeFile(join(goodDir, "plugin.json"), JSON.stringify({ name: "demo" }));
		await writeFile(join(goodDir, "skills", "demo", "SKILL.md"), "# Demo\n");

		const files = await readSafeSourceTree(goodDir);
		expect(files.map((f) => f.relativePath)).toEqual(["plugin.json", "skills/demo/SKILL.md"]);

		const dest = join(root, "snapshot");
		await copyStaticSnapshot(files, dest);
		const copied = await readFile(join(dest, "skills", "demo", "SKILL.md"), "utf8");
		expect(copied).toBe("# Demo\n");
		const st = await stat(join(dest, "plugin.json"));
		expect(st.mode & 0o111).toBe(0);

		const symDir = join(root, "sym");
		await mkdir(symDir, { recursive: true });
		await symlink(join(goodDir, "plugin.json"), join(symDir, "plugin.json"));
		await expect(readSafeSourceTree(symDir)).rejects.toMatchObject({ code: "INVALID_PATH" });
	});
});

it("refuses hardlinks in local plugin directory", async ({ onTestFinished }) => {
	const root = await mkdtemp(join(tmpdir(), "drone-src-hardlink-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const outside = join(root, "outside.json");
	await writeFile(outside, JSON.stringify({ name: "outside" }));
	const hardDir = join(root, "hard");
	await mkdir(hardDir, { recursive: true });
	await link(outside, join(hardDir, "plugin.json"));
	await expect(readSafeSourceTree(hardDir)).rejects.toMatchObject({ code: "INVALID_PATH" });
});

function makeTestPluginRecord(installId: string, skillId: string) {
	return {
		installId,
		pluginKey: "local:/demo#demo",
		sourceKey: "local:/demo",
		sourceKind: "local_dir" as const,
		revision: "rev-1",
		activeRevision: "rev-1",
		scope: "global" as const,
		enabled: true,
		disabledProjects: [],
		disabledSkillIds: [],
		installedAt: new Date(0).toISOString(),
		updatedAt: new Date(0).toISOString(),
		manifest: {
			format: "antigravity" as const,
			sourceKind: "local_dir" as const,
			sourceKey: "local:/demo",
			pluginKey: "local:/demo#demo",
			name: "demo",
			displayName: ["demo", "demo"] as const,
			category: ["test", "test"] as const,
			description: ["test", "test"] as const,
			version: "1.0.0",
			license: "MIT",
			prompts: [],
			commands: [],
			skills: [{ id: skillId, name: skillId, relativePath: `skills/${skillId}`, hasScripts: false }],
			providers: [],
			mcpServers: [],
			sidecars: [],
			domains: [],
			executableFiles: [],
			writePermissions: [],
			risks: [],
		},
	};
}

it("blocks ancestor symlink escape in readPluginSkillDoc", async ({ onTestFinished }) => {
	const root = await mkdtemp(join(tmpdir(), "drone-skill-doc-escape-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const outsideDir = join(root, "outside");
	await mkdir(outsideDir, { recursive: true });
	await writeFile(join(outsideDir, "SKILL.md"), "SECRET OUTSIDE CONTENT\n", "utf8");

	const store = new PluginRegistryStore(join(root, "agent"));
	const revSkillsDir = join(store.rootDir, "inst-1", "revisions", "rev-1", "skills");
	await mkdir(revSkillsDir, { recursive: true });
	await symlink(outsideDir, join(revSkillsDir, "evil_skill"));
	store.writeLocked({ plugins: [makeTestPluginRecord("inst-1", "evil_skill")], componentOwners: {} });

	expect(() => readPluginSkillDoc(store, "local:/demo#demo", "evil_skill")).toThrow(/escapes/iu);
});
