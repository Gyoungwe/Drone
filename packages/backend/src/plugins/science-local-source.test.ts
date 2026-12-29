import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { materializeBuiltinPackFiles, projectManagedSkills } from "./science-fetch";
import { readLocalScienceSkill } from "./science-local-source";
import { getSciencePack } from "./science-packs";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function buildTarGz(files: Record<string, string>): Buffer {
	const chunks: Buffer[] = [];
	for (const [path, content] of Object.entries(files)) {
		const data = Buffer.from(content, "utf8");
		const header = Buffer.alloc(512, 0);
		header.write(path, 0, Math.min(path.length, 100), "utf8");
		header.write("0000644\0", 100, 8, "ascii");
		header.write("0000000\0", 108, 8, "ascii");
		header.write("0000000\0", 116, 8, "ascii");
		header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
		header.write("00000000000\0", 136, 12, "ascii");
		header.fill(0x20, 148, 156);
		header.write("0", 156, 1, "ascii");
		header.write("ustar\0", 257, 6, "ascii");
		header.write("00", 263, 2, "ascii");
		let sum = 0;
		for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
		header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
		chunks.push(header, data);
		const pad = (512 - (data.length % 512)) % 512;
		if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
	}
	chunks.push(Buffer.alloc(1024, 0));
	return gzipSync(Buffer.concat(chunks));
}

async function seedLocalSkill(
	pluginRoot: string,
	skillId: string,
	extraFiles: Record<string, string> = {},
): Promise<string> {
	const skillDir = join(pluginRoot, "skills", skillId);
	await mkdir(skillDir, { recursive: true });
	await writeFile(
		join(skillDir, "SKILL.md"),
		`---\nname: ${skillId}\n---\n# ${skillId} local-v1.1.0\n`,
		"utf8",
	);
	for (const [rel, content] of Object.entries(extraFiles)) {
		const target = join(skillDir, rel);
		await mkdir(join(target, ".."), { recursive: true });
		await writeFile(target, content, "utf8");
	}
	return skillDir;
}

it("reads clean local skills while skipping __pycache__, .pyc, .pyo, and .DS_Store", async () => {
	const pluginRoot = await makeTempDir("local-ag-clean-");
	await seedLocalSkill(pluginRoot, "citation_checker", {
		"scripts/text_utils.py": "print('ok')\n",
		"scripts/__pycache__/text_utils.cpython-312.pyc": "bytecode",
		"scripts/stale.pyc": "bytecode",
		"scripts/stale.pyo": "bytecode",
		".DS_Store": "junk",
	});

	const files = await readLocalScienceSkill("citation_checker", [pluginRoot]);
	expect(files).not.toBeNull();
	const paths = (files?.map((f) => f.relativePath) ?? []).sort();
	expect(paths).toEqual(["SKILL.md", "scripts/text_utils.py"]);
});

it("blocks isolated credentials skill and rejects path traversal, symlinks, and hardlinks", async () => {
	const root = await makeTempDir("local-ag-sec-");
	const pluginRoot = join(root, "scientific-literature");
	const outsideFile = join(root, "secret.txt");
	await writeFile(outsideFile, "TOP_SECRET", "utf8");

	await seedLocalSkill(pluginRoot, "credentials");
	for (const credVariant of ["credentials", "CREDENTIALS", "Credentials"]) {
		await expect(readLocalScienceSkill(credVariant, [pluginRoot])).resolves.toBeNull();
	}

	// Defense-in-depth: projectManagedSkills must refuse to write credentials even if componentOwners is tampered
	const projRoot = join(root, "projected-skills");
	const credContent = Buffer.from("# never write ~/.env\n", "utf8");
	const projected = await projectManagedSkills(
		projRoot,
		[
			{
				relativePath: "skills/credentials/SKILL.md",
				content: credContent,
				sizeBytes: credContent.byteLength,
				sha256: "0".repeat(64),
			},
			{
				relativePath: "skills/CREDENTIALS/SKILL.md",
				content: credContent,
				sizeBytes: credContent.byteLength,
				sha256: "0".repeat(64),
			},
		],
		{
			"skill:credentials": {
				key: "skill:credentials",
				kind: "skill",
				componentId: "credentials",
				owners: ["inst"],
				managedByDrone: true,
			},
			"skill:CREDENTIALS": {
				key: "skill:CREDENTIALS",
				kind: "skill",
				componentId: "CREDENTIALS",
				owners: ["inst"],
				managedByDrone: true,
			},
		},
	);
	expect(projected).toEqual([]);
	expect(existsSync(join(projRoot, "credentials"))).toBe(false);
	expect(existsSync(join(projRoot, "CREDENTIALS"))).toBe(false);

	for (const badId of ["../etc", "a/b", "..", "__proto__", "constructor", "foo\\bar"]) {
		await expect(readLocalScienceSkill(badId, [pluginRoot])).rejects.toMatchObject({ code: "INVALID_PATH" });
	}

	const symSkillDir = await seedLocalSkill(pluginRoot, "paper_finder");
	await symlink(outsideFile, join(symSkillDir, "leak.txt"));
	await expect(readLocalScienceSkill("paper_finder", [pluginRoot])).rejects.toMatchObject({
		code: "INVALID_PATH",
	});

	const outsideSkill = join(root, "outside-skill");
	await mkdir(outsideSkill, { recursive: true });
	await writeFile(join(outsideSkill, "SKILL.md"), "# outside\n", "utf8");
	await symlink(outsideSkill, join(pluginRoot, "skills", "map_uberon"));
	await expect(readLocalScienceSkill("map_uberon", [pluginRoot])).rejects.toMatchObject({
		code: "INVALID_PATH",
	});

	const hardSkillDir = await seedLocalSkill(pluginRoot, "paper_processing");
	await link(outsideFile, join(hardSkillDir, "hard.txt"));
	await expect(readLocalScienceSkill("paper_processing", [pluginRoot])).rejects.toMatchObject({
		code: "INVALID_PATH",
	});
});

it("combines upstream archive with local Antigravity plugin fallback for missing/upgraded skills", async () => {
	const agentDir = await makeTempDir("dual-source-agent-");
	const localLitRoot = await makeTempDir("dual-source-lit-");
	const litPack = getSciencePack("literature");
	if (!litPack) throw new Error("missing literature pack");

	const legacy5 = [
		"pubmed_database",
		"literature_search_europepmc",
		"literature_search_openalex",
		"literature_search_arxiv",
		"literature_search_biorxiv",
	];
	const archiveFiles: Record<string, string> = {};
	for (const id of legacy5) {
		archiveFiles[`science-skills-370f8f33/skills/${id}/SKILL.md`] =
			`---\nname: ${id}\n---\n# ${id} upstream\n`;
	}
	const archiveFetcher = vi.fn(async () => buildTarGz(archiveFiles));

	for (const id of [
		"citation_checker",
		"citation_check_viewer",
		"paper_finder",
		"paper_processing",
		"pubmed_database",
	]) {
		await seedLocalSkill(localLitRoot, id);
	}

	const result = await materializeBuiltinPackFiles(agentDir, litPack, {
		archiveFetcher,
		localPluginRoots: [localLitRoot],
		preferLocalUpgrade: true,
	});
	expect(archiveFetcher).toHaveBeenCalledTimes(1);
	expect(result.fromCache).toBe(false);

	const byPath = new Map(result.files.map((f) => [f.relativePath, f.content.toString("utf8")]));
	expect(byPath.get("skills/citation_checker/SKILL.md")).toContain("local-v1.1.0");
	expect(byPath.get("skills/paper_finder/SKILL.md")).toContain("local-v1.1.0");
	expect(byPath.get("skills/pubmed_database/SKILL.md")).toContain("local-v1.1.0");
	expect(byPath.get("skills/literature_search_arxiv/SKILL.md")).toContain("upstream");

	const cached = await materializeBuiltinPackFiles(agentDir, litPack, {
		archiveFetcher,
		localPluginRoots: [localLitRoot],
	});
	expect(cached.fromCache).toBe(true);
	expect(archiveFetcher).toHaveBeenCalledTimes(1);
});
