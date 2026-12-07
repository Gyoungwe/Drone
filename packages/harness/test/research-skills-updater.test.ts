import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
	createResearchSkillUpdater,
	type FetchLike,
	isPermissiveLicense,
	PERMISSIVE_LICENSES,
	readInstalledResearchSkills,
	researchSkillActiveDir,
} from "../src/research-skills/index.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTempDir(prefix = "harness-research-skills-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

interface TarEntrySpec {
	name: string;
	content?: string;
	typeFlag?: number;
}

function buildTarGz(entries: readonly TarEntrySpec[]): Buffer {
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
		header[156] = entry.typeFlag ?? 48;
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

function tarResponse(buffer: Buffer): Response {
	return new Response(new Uint8Array(buffer), {
		status: 200,
		headers: { "content-length": String(buffer.length) },
	});
}

const NATURE_V1 = "1".repeat(40);
const NATURE_V2 = "2".repeat(40);
const SCI_V1 = "a".repeat(40);

function makeFixtureArchives() {
	const natureV1 = buildTarGz([
		{ name: "repo-v1/LICENSE", content: "Apache 2.0\n" },
		{
			name: "repo-v1/skills/nature-reader/SKILL.md",
			content: "---\nname: nature-reader\ndescription: Read papers v1\n---\nV1\n",
		},
		{ name: "repo-v1/skills/nature-reader/references/guide.md", content: "Reference guide\n" },
	]);
	const natureV2 = buildTarGz([
		{ name: "repo-v2/LICENSE", content: "Apache 2.0\n" },
		{
			name: "repo-v2/skills/nature-reader/SKILL.md",
			content: "---\nname: nature-reader\ndescription: Read papers v2\n---\nV2\n",
		},
		{
			name: "repo-v2/skills/nature-brand-new/SKILL.md",
			content:
				"---\nname: nature-brand-new\ndescription: Newly added upstream skill\nlicense: MIT\n---\nNew\n",
		},
	]);
	const sciV1 = buildTarGz([
		{ name: "sci-v1/LICENSE.md", content: "MIT\n" },
		{
			name: "sci-v1/skills/scanpy/SKILL.md",
			content:
				"---\nname: scanpy\ndescription: Single-cell analysis\nlicense: BSD-3-Clause license\n---\nOK\n",
		},
		{
			name: "sci-v1/skills/proprietary-tool/SKILL.md",
			content: "---\nname: proprietary-tool\ndescription: Restricted\nlicense: Proprietary\n---\nNO\n",
		},
		{
			name: "sci-v1/skills/gpl-tool/SKILL.md",
			content: "---\nname: gpl-tool\ndescription: GPL\nlicense: GPL-3.0\n---\nNO\n",
		},
	]);
	const badSymlinkSci = buildTarGz([
		{ name: "sci/LICENSE.md", content: "MIT\n" },
		{
			name: "sci/skills/scanpy/SKILL.md",
			content: "---\nname: scanpy\ndescription: Bad sci\n---\nOK\n",
		},
		{ name: "sci/skills/scanpy/evil-link", typeFlag: 50 },
	]);
	return { natureV1, natureV2, sciV1, badSymlinkSci };
}

describe("research-skills license allowlist", () => {
	it("enforces the exact 14 permissive license wordings and rejects unknown/restricted ones", () => {
		expect(PERMISSIVE_LICENSES).toHaveLength(14);
		expect(isPermissiveLicense("MIT")).toBe(true);
		expect(isPermissiveLicense("Apache-2.0")).toBe(true);
		expect(isPermissiveLicense("BSD-3-Clause license")).toBe(true);
		expect(isPermissiveLicense("Proprietary")).toBe(false);
		expect(isPermissiveLicense("GPL-3.0")).toBe(false);
		expect(isPermissiveLicense("CC BY-NC-SA 4.0")).toBe(false);
		expect(isPermissiveLicense("Unknown")).toBe(false);
	});
});

describe("createResearchSkillUpdater check and install", () => {
	it("falls back to Atom feed when GitHub API returns 403/429", async () => {
		const agentDir = makeTempDir();
		const calls: string[] = [];
		const fetchImpl: FetchLike = async (url) => {
			calls.push(url);
			if (url.includes("api.github.com")) return new Response("rate limited", { status: 403 });
			const sha = url.includes("nature-skills") ? NATURE_V1 : SCI_V1;
			return new Response(`<entry><id>tag:github.com,2008:Grit::Commit/${sha}</id></entry>`, { status: 200 });
		};
		const updater = createResearchSkillUpdater({
			agentDir,
			fetchImpl,
			now: () => "2026-12-04T00:00:00.000Z",
		});
		const event = await updater.checkUpdates();
		expect(event.phase).toBe("available");
		expect(calls).toHaveLength(8);
		expect(calls.some((url) => url.includes("anthropics/skills"))).toBe(false);
		expect(calls[1]).toContain("commits/main.atom");
	});

	it("filters live by license, installs into Pi native skills dir, and avoids duplicates on update", async () => {
		const agentDir = makeTempDir();
		const personalDir = join(agentDir, "skills", "my-personal");
		mkdirSync(personalDir, { recursive: true });
		writeFileSync(
			join(personalDir, "SKILL.md"),
			"---\nname: my-personal\ndescription: Personal user skill\n---\nBody\n",
		);
		const archives = makeFixtureArchives();
		let currentNatureCommit = NATURE_V1;
		const fetchImpl: FetchLike = async (url) => {
			if (url.includes("api.github.com/repos/Yuan1z0825/nature-skills")) {
				return new Response(JSON.stringify({ sha: currentNatureCommit }), { status: 200 });
			}
			if (url.includes("api.github.com/repos/K-Dense-AI/scientific-agent-skills")) {
				return new Response(JSON.stringify({ sha: SCI_V1 }), { status: 200 });
			}
			if (url.includes("api.github.com/repos/")) {
				return new Response(JSON.stringify({ sha: SCI_V1 }), { status: 200 });
			}
			if (url.includes(`tar.gz/${NATURE_V1}`)) return tarResponse(archives.natureV1);
			if (url.includes(`tar.gz/${NATURE_V2}`)) return tarResponse(archives.natureV2);
			return tarResponse(archives.sciV1);
		};
		const updater = createResearchSkillUpdater({
			agentDir,
			fetchImpl,
			now: () => "2026-12-04T00:00:00.000Z",
		});
		expect((await updater.updatePacks(["nature", "scientific"])).phase).toBe("ready");
		expect(readInstalledResearchSkills(agentDir).nature?.commit).toBe(NATURE_V1);
		expect(existsSync(join(researchSkillActiveDir(agentDir, "scientific"), "skills/proprietary-tool"))).toBe(
			false,
		);
		const discovered1 = loadSkillsFromDir({ dir: join(agentDir, "skills"), source: "user" });
		expect(discovered1.skills.map((s) => s.name).sort()).toEqual(["my-personal", "nature-reader", "scanpy"]);

		currentNatureCommit = NATURE_V2;
		expect((await updater.checkUpdates()).phase).toBe("available");
		expect((await updater.updatePacks(["nature", "scientific"])).phase).toBe("ready");
		const discovered2 = loadSkillsFromDir({ dir: join(agentDir, "skills"), source: "user" });
		expect(discovered2.skills.map((s) => s.name).sort()).toEqual([
			"my-personal",
			"nature-brand-new",
			"nature-reader",
			"scanpy",
		]);
		expect(discovered2.skills.find((s) => s.name === "nature-reader")?.description).toBe("Read papers v2");
		expect(readFileSync(join(personalDir, "SKILL.md"), "utf8")).toContain("Personal user skill");
	});
});

describe("createResearchSkillUpdater safety and rollback", () => {
	it("refuses symlink entries and rolls back previous pack on failure", async () => {
		const agentDir = makeTempDir();
		const archives = makeFixtureArchives();
		let failSci = false;
		const fetchImpl: FetchLike = async (url) => {
			if (url.includes("api.github.com/repos/Yuan1z0825/nature-skills")) {
				return new Response(JSON.stringify({ sha: failSci ? NATURE_V2 : NATURE_V1 }), { status: 200 });
			}
			if (url.includes("api.github.com/repos/K-Dense-AI/scientific-agent-skills")) {
				return new Response(JSON.stringify({ sha: failSci ? "b".repeat(40) : SCI_V1 }), { status: 200 });
			}
			if (url.includes("api.github.com/repos/")) {
				return new Response(JSON.stringify({ sha: SCI_V1 }), { status: 200 });
			}
			return tarResponse(
				url.includes("nature-skills") ? archives.natureV1 : failSci ? archives.badSymlinkSci : archives.sciV1,
			);
		};
		const updater = createResearchSkillUpdater({ agentDir, fetchImpl });
		expect((await updater.updatePacks(["nature", "scientific"])).phase).toBe("ready");

		failSci = true;
		await updater.checkUpdates();
		const failed = await updater.updatePacks(["nature", "scientific"]);
		expect(failed.phase).toBe("error");
		if (failed.phase === "error") expect(failed.message).toContain("non-regular file refused");
		const afterRollback = readInstalledResearchSkills(agentDir);
		expect(afterRollback.nature?.commit).toBe(NATURE_V2);
		expect(afterRollback.scientific?.commit).toBe(SCI_V1);
	});
});

async function extractSciTestArchive(buf: Buffer) {
	const { extractAllowedPack, getOfficialResearchSkillSource, scanArchiveSkills } = await import(
		"../src/research-skills/index.ts"
	);
	const sci = getOfficialResearchSkillSource("scientific");
	const dir = makeTempDir("tar-sec-");
	const archivePath = join(dir, "test.tar.gz");
	writeFileSync(archivePath, buf);
	const scan = await scanArchiveSkills(archivePath, sci);
	return extractAllowedPack(archivePath, sci, scan.allowed, join(dir, "stage"));
}

describe("tar-extract traversal, link, and duplicate counterexamples", () => {
	it("rejects PAX/GNU path traversal, hard links, and case-insensitive duplicates", async () => {
		const utf8Rec = "comment=中文测试\n";
		const utf8Prefix = `${Buffer.byteLength(utf8Rec) + String(Buffer.byteLength(utf8Rec) + 3).length + 1} ${utf8Rec}`;
		const pathRec = "path=pkg/../../.ssh/id_rsa\n";
		const pathPrefix = `${Buffer.byteLength(pathRec) + String(Buffer.byteLength(pathRec) + 3).length + 1} ${pathRec}`;
		await expect(
			extractSciTestArchive(
				buildTarGz([
					{ name: "pax", typeFlag: 120, content: `${utf8Prefix}${pathPrefix}` },
					{ name: "pkg/placeholder", content: "secret" },
				]),
			),
		).rejects.toThrow(/Unsafe archive path/);

		await expect(
			extractSciTestArchive(
				buildTarGz([
					{ name: "././@LongLink", typeFlag: 76, content: "pkg/../../escape.txt\0" },
					{ name: "pkg/placeholder", content: "x" },
				]),
			),
		).rejects.toThrow(/Unsafe archive path/);

		await expect(
			extractSciTestArchive(
				buildTarGz([
					{ name: "sci/LICENSE.md", content: "MIT\n" },
					{ name: "sci/skills/scanpy/SKILL.md", content: "---\nname: scanpy\n---\nOK\n" },
					{ name: "sci/skills/scanpy/hl", typeFlag: 49 },
				]),
			),
		).rejects.toThrow(/non-regular file refused/);

		await expect(
			extractSciTestArchive(
				buildTarGz([
					{ name: "sci/LICENSE.md", content: "MIT\n" },
					{ name: "sci/skills/scanpy/SKILL.md", content: "---\nname: scanpy\n---\nOK\n" },
					{ name: "sci/skills/scanpy/Notes.md", content: "a" },
					{ name: "sci/skills/scanpy/notes.md", content: "b" },
				]),
			),
		).rejects.toThrow(/duplicate archive path/);
	});
});

describe("tar-extract hidden-path, malformed-header, and license counterexamples", () => {
	it("rejects hidden dot-paths, malformed headers, and multiline/empty licenses", async () => {
		const { resolveSkillLicense, scanArchiveSkills, getOfficialResearchSkillSource } = await import(
			"../src/research-skills/index.ts"
		);
		expect(resolveSkillLicense("---\nname: x\nlicense: |\n  Proprietary\n---\n", "MIT")).toBe("");
		expect(resolveSkillLicense('---\nname: x\nlicense: ""\n---\n', "MIT")).toBe("");
		expect(resolveSkillLicense("---\nname: x\nlicense: MIT # not actually MIT\n---\n", "MIT")).toBe(
			"MIT # not actually MIT",
		);
		expect(isPermissiveLicense(resolveSkillLicense("---\nname: x\nlicense: \"MIT'\n---\n", "MIT"))).toBe(
			false,
		);
		expect(resolveSkillLicense("---\r\nname: x\r\nlicense: MIT\r\n---\r\n", "Apache-2.0")).toBe("MIT");

		// Missing archive file must propagate ENOENT via promise rejection, not uncaught stream error.
		await expect(
			scanArchiveSkills(
				join(makeTempDir(), "does-not-exist.tar.gz"),
				getOfficialResearchSkillSource("scientific"),
			),
		).rejects.toThrow(/ENOENT/);

		await expect(
			extractSciTestArchive(
				buildTarGz([
					{ name: "sci/.github/workflows/ci.yml", content: "name: ci\n" },
					{ name: "sci/LICENSE.md", content: "MIT\n" },
					{ name: "sci/skills/.hidden/SKILL.md", content: "---\nname: hidden\n---\nNO\n" },
				]),
			),
		).rejects.toThrow(/hidden skill path refused/);

		await expect(
			extractSciTestArchive(
				buildTarGz([
					{ name: "sci/.gitignore", content: "node_modules\n" },
					{ name: "sci/LICENSE.md", content: "MIT\n" },
					{ name: "sci/skills/scanpy/SKILL.md", content: "---\nname: scanpy\n---\nOK\n" },
					{ name: "sci/skills/scanpy/.env", content: "SECRET=1\n" },
				]),
			),
		).rejects.toThrow(/hidden archive path refused/);

		const corruptHeader = Buffer.alloc(1024, 0);
		corruptHeader.write("sci/LICENSE.md", 0, "utf8");
		corruptHeader.write("0000000\0", 148, 8, "ascii");
		await expect(extractSciTestArchive(gzipSync(corruptHeader))).rejects.toThrow(/Malformed tar header/);
	});

	it("skips harmless VCS dotfiles under skill folders while still refusing hidden dirs", async () => {
		const hashes = await extractSciTestArchive(
			buildTarGz([
				{ name: "sci/LICENSE.md", content: "MIT\n" },
				{ name: "sci/skills/scanpy/SKILL.md", content: "---\nname: scanpy\n---\nOK\n" },
				{ name: "sci/skills/scanpy/.gitattributes", content: "* text=auto\n" },
				{ name: "sci/skills/scanpy/.gitignore", content: "*.tmp\n" },
				{ name: "sci/skills/scanpy/.DS_Store", content: "junk\n" },
				{ name: "sci/skills/scanpy/.editorconfig", content: "root = true\n" },
			]),
		);
		expect(Object.keys(hashes).sort()).toEqual(["LICENSE.md", "skills/scanpy/SKILL.md"]);

		await expect(
			extractSciTestArchive(
				buildTarGz([
					{ name: "sci/LICENSE.md", content: "MIT\n" },
					{ name: "sci/skills/scanpy/SKILL.md", content: "---\nname: scanpy\n---\nOK\n" },
					{ name: "sci/skills/scanpy/.git/.gitignore", content: "x\n" },
				]),
			),
		).rejects.toThrow(/hidden archive path refused/);

		await expect(
			extractSciTestArchive(
				buildTarGz([
					{ name: "sci/LICENSE.md", content: "MIT\n" },
					{ name: "sci/skills/scanpy/SKILL.md", content: "---\nname: scanpy\n---\nOK\n" },
					{ name: "sci/skills/scanpy/.gitignore", typeFlag: 50 },
				]),
			),
		).rejects.toThrow(/non-regular file refused/);
	});
});
