import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
	extractAllowedPack,
	getOfficialResearchSkillSource,
	scanArchiveSkills,
} from "../src/research-skills/index.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

function buildTarGz(entries: readonly { name: string; content?: string }[]): Buffer {
	const blocks: Buffer[] = [];
	for (const entry of entries) {
		const data = Buffer.from(entry.content ?? "", "utf8");
		const header = Buffer.alloc(512, 0);
		header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name)), "utf8");
		header.write("0000644\0", 100, 8, "ascii");
		header.write("0000000\0", 108, 8, "ascii");
		header.write("0000000\0", 116, 8, "ascii");
		header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
		header.write("00000000000\0", 136, 12, "ascii");
		header.fill(0x20, 148, 156);
		header[156] = 48;
		header.write("ustar\0", 257, 6, "ascii");
		header.write("00", 263, 2, "ascii");
		let checksum = 0;
		for (let i = 0; i < 512; i++) checksum += header[i] ?? 0;
		header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
		blocks.push(header);
		if (data.length > 0) {
			blocks.push(data);
			const pad = (512 - (data.length % 512)) % 512;
			if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
		}
	}
	blocks.push(Buffer.alloc(1024, 0));
	return gzipSync(Buffer.concat(blocks));
}

describe("multi-level bio pack discovery and extraction", () => {
	it("supports multi-level paths for openai-bio while excluding proprietary plugins", async () => {
		const openaiBio = getOfficialResearchSkillSource("openai-bio");
		const dir = makeTempDir("tar-bio-");
		const openaiArchive = join(dir, "openai.tar.gz");
		writeFileSync(
			openaiArchive,
			buildTarGz([
				{ name: "plugins/plugins/ngs-analysis/.codex-plugin/plugin.json", content: '{"license":"MIT"}\n' },
				{ name: "plugins/plugins/boltz-api-cli/LICENSE", content: "MIT\n" },
				{
					name: "plugins/plugins/ngs-analysis/skills/ngs-fastq-qc/SKILL.md",
					content: "---\nname: ngs-fastq-qc\ndescription: FASTQ QC\n---\nOK\n",
				},
				{
					name: "plugins/plugins/boltz-api-cli/skills/boltz-protein-design/SKILL.md",
					content: "---\nname: boltz-protein-design\ndescription: Boltz\n---\nOK\n",
				},
				{
					name: "plugins/plugins/life-science-research/skills/proprietary-bio/SKILL.md",
					content: "---\nname: proprietary-bio\ndescription: Proprietary\n---\nNO\n",
				},
			]),
		);
		const openaiScan = await scanArchiveSkills(openaiArchive, openaiBio);
		expect(openaiScan.allowed.map((s) => s.name)).toEqual(["boltz-protein-design", "ngs-fastq-qc"]);
		const openaiHashes = await extractAllowedPack(
			openaiArchive,
			openaiBio,
			openaiScan.allowed,
			join(dir, "openai-stage"),
		);
		expect(openaiHashes["plugins/ngs-analysis/.codex-plugin/plugin.json"]).toBeDefined();
		expect(openaiHashes["plugins/boltz-api-cli/LICENSE"]).toBeDefined();
		expect(openaiHashes["plugins/life-science-research/skills/proprietary-bio/SKILL.md"]).toBeUndefined();
	});

	it("supports category/skill paths for bioskills and ignores unlisted categories", async () => {
		const bioSkills = getOfficialResearchSkillSource("bioskills");
		const dir = makeTempDir("tar-bioskills-");
		const bioArchive = join(dir, "bioskills.tar.gz");
		writeFileSync(
			bioArchive,
			buildTarGz([
				{ name: "bio/LICENSE", content: "MIT\n" },
				{
					name: "bio/comparative-genomics/ortholog-inference/SKILL.md",
					content: "---\nname: ortholog-inference\ndescription: Orthologs\n---\nOK\n",
				},
				{
					name: "bio/unlisted-category/ignored-skill/SKILL.md",
					content: "---\nname: ignored-skill\ndescription: Ignored\n---\nNO\n",
				},
			]),
		);
		const bioScan = await scanArchiveSkills(bioArchive, bioSkills);
		expect(bioScan.allowed.map((s) => s.name)).toEqual(["ortholog-inference"]);
		const bioHashes = await extractAllowedPack(
			bioArchive,
			bioSkills,
			bioScan.allowed,
			join(dir, "bio-stage"),
		);
		expect(Object.keys(bioHashes).sort()).toEqual([
			"LICENSE",
			"comparative-genomics/ortholog-inference/SKILL.md",
		]);
	});
});
