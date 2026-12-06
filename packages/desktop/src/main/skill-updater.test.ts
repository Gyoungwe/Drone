import { execFile as execFileCallback } from "node:child_process";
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
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseGitHubSkillRepoUrl, updateInstalledSkill } from "./skill-updater";

function buildRawTarGz(
	entries: Array<{ name: string; typeFlag: string; body?: string; linkName?: string }>,
): Buffer {
	const blocks: Buffer[] = [];
	for (const entry of entries) {
		const body = Buffer.from(entry.body ?? "", "utf8");
		const header = Buffer.alloc(512, 0);
		header.write(entry.name, 0, 100, "utf8");
		header.write("0000644\0", 100, 8, "ascii");
		header.write("0000000\0", 108, 8, "ascii");
		header.write("0000000\0", 116, 8, "ascii");
		header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
		header.write("00000000000\0", 136, 12, "ascii");
		header.fill(0x20, 148, 156);
		header.write(entry.typeFlag, 156, 1, "ascii");
		if (entry.linkName) header.write(entry.linkName, 157, 100, "utf8");
		header.write("ustar\0", 257, 6, "ascii");
		header.write("00", 263, 2, "ascii");
		let sum = 0;
		for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0;
		header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
		blocks.push(header);
		if (body.length > 0) {
			blocks.push(body);
			const pad = (512 - (body.length % 512)) % 512;
			if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
		}
	}
	blocks.push(Buffer.alloc(1024, 0));
	return gzipSync(Buffer.concat(blocks));
}

const execFile = promisify(execFileCallback);
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

async function createTarGz(sourceRoot: string, topFolder: string): Promise<Buffer> {
	const outPath = join(makeTempDir("drone-tar-out-"), "archive.tar.gz");
	await execFile("tar", ["-czf", outPath, "-C", sourceRoot, topFolder]);
	return readFileSync(outPath);
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("parseGitHubSkillRepoUrl", () => {
	it("parses plain GitHub repo URLs and /tree/<ref>/<subpath> URLs", () => {
		expect(parseGitHubSkillRepoUrl("https://github.com/tt-a1i/archify")).toEqual({
			owner: "tt-a1i",
			repo: "archify",
			ref: "HEAD",
			repository: "https://github.com/tt-a1i/archify",
		});
		expect(
			parseGitHubSkillRepoUrl("https://github.com/lingzhi227/agent-research-skills/tree/main/skills/archify"),
		).toEqual({
			owner: "lingzhi227",
			repo: "agent-research-skills",
			ref: "main",
			subpath: "skills/archify",
			repository: "https://github.com/lingzhi227/agent-research-skills",
		});
	});

	it("rejects non-GitHub hosts, control chars, credentials, and traversal subpaths", () => {
		expect(() => parseGitHubSkillRepoUrl("http://github.com/a/b")).toThrow(/https:\/\/github\.com/);
		expect(() => parseGitHubSkillRepoUrl("https://gitlab.com/a/b")).toThrow(/https:\/\/github\.com/);
		expect(() => parseGitHubSkillRepoUrl("https://github.com/a/b\r\n")).toThrow(/Invalid GitHub/);
		expect(() => parseGitHubSkillRepoUrl("https://user:pass@github.com/a/b")).toThrow(/credentials/);
		expect(() => parseGitHubSkillRepoUrl("https://github.com/a/b/tree/HEAD/%2e%2e/secret")).toThrow(
			/subpath is invalid/,
		);
	});
});

describe("updateInstalledSkill", () => {
	it("downloads a GitHub archive, atomically replaces the skill dir, and updates .skill-lock.json", async () => {
		const homeDir = makeTempDir("drone-skill-upd-home-");
		const skillDir = join(homeDir, ".agents", "skills", "archify");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "# Old Archify\n");
		writeFileSync(join(skillDir, "obsolete.txt"), "remove me");
		const lockPath = join(homeDir, ".agents", ".skill-lock.json");
		writeFileSync(
			lockPath,
			JSON.stringify({
				skills: {
					archify: {
						source: "tt-a1i/archify",
						skillPath: "skills/archify/SKILL.md",
						updatedAt: "2025-01-01T00:00:00.000Z",
					},
				},
			}),
		);

		const archiveSrc = makeTempDir("drone-archive-src-");
		const repoTop = join(archiveSrc, "archify-deadbeef");
		mkdirSync(join(repoTop, "skills", "archify", "refs"), { recursive: true });
		writeFileSync(join(repoTop, "README.md"), "# Repo readme\n");
		writeFileSync(join(repoTop, "LICENSE"), "MIT\n");
		writeFileSync(join(repoTop, "skills", "archify", "SKILL.md"), "# New Archify v2\n");
		writeFileSync(join(repoTop, "skills", "archify", "refs", "notes..v2.md"), "Guide");
		writeFileSync(join(repoTop, "skills", "archify", ".hidden"), "skip");
		const tarBuffer = await createTarGz(archiveSrc, "archify-deadbeef");

		const fetchImpl = vi.fn(async () => new Response(new Uint8Array(tarBuffer), { status: 200 }));
		const result = await updateInstalledSkill(
			{
				name: "archify",
				skillPath: join(skillDir, "SKILL.md"),
				repoUrl: "https://github.com/tt-a1i/archify",
			},
			{ homeDir, fetchImpl },
		);

		expect(result).toEqual({
			name: "archify",
			repository: "https://github.com/tt-a1i/archify",
			updatedFiles: 2,
		});
		expect(fetchImpl).toHaveBeenCalledWith(
			"https://codeload.github.com/tt-a1i/archify/tar.gz/HEAD",
			expect.objectContaining({ redirect: "manual" }),
		);
		expect(readFileSync(join(skillDir, "SKILL.md"), "utf8")).toBe("# New Archify v2\n");
		expect(readFileSync(join(skillDir, "refs", "notes..v2.md"), "utf8")).toBe("Guide");
		expect(() => readFileSync(join(skillDir, "obsolete.txt"))).toThrow();
		expect(() => readFileSync(join(skillDir, ".hidden"))).toThrow();
		const updatedLock = JSON.parse(readFileSync(lockPath, "utf8")) as {
			skills: { archify: { updatedAt: string } };
		};
		expect(updatedLock.skills.archify.updatedAt).not.toBe("2025-01-01T00:00:00.000Z");
	});
});

describe("updateInstalledSkill safety guards", () => {
	it("refuses to overwrite skills outside allowed directories or symlinked to a local git repo", async () => {
		const homeDir = makeTempDir("drone-skill-upd-home-");
		const outsideDir = join(homeDir, "workspace", "my-skill");
		mkdirSync(outsideDir, { recursive: true });
		writeFileSync(join(outsideDir, "SKILL.md"), "# Outside");

		await expect(
			updateInstalledSkill(
				{
					name: "my-skill",
					skillPath: join(outsideDir, "SKILL.md"),
					repoUrl: "https://github.com/org/repo",
				},
				{ homeDir },
			),
		).rejects.toThrow(/outside allowed/);

		// Symlink from ~/.pi/agent/skills/<dir> to a local git checkout
		const gitRepo = join(homeDir, "dev", "Drone");
		mkdirSync(join(gitRepo, ".git"), { recursive: true });
		mkdirSync(join(gitRepo, "skills", "drone-maintenance"), { recursive: true });
		writeFileSync(join(gitRepo, "skills", "drone-maintenance", "SKILL.md"), "# Local");
		const piSkills = join(homeDir, ".pi", "agent", "skills");
		mkdirSync(piSkills, { recursive: true });
		const linkPath = join(piSkills, "drone-maintenance");
		symlinkSync(join(gitRepo, "skills", "drone-maintenance"), linkPath);

		await expect(
			updateInstalledSkill(
				{
					name: "drone-maintenance",
					skillPath: join(linkPath, "SKILL.md"),
					repoUrl: "https://github.com/Gyoungwe/Drone",
				},
				{ homeDir },
			),
		).rejects.toThrow(/本地 Git 工作区/);
	});

	it("rejects archives containing symlinks or exceeding the 30MB size limit", async () => {
		const homeDir = makeTempDir("drone-skill-upd-home-");
		const skillDir = join(homeDir, ".agents", "skills", "bad-skill");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "# Safe");

		const archiveSrc = makeTempDir("drone-archive-bad-");
		const repoTop = join(archiveSrc, "bad-123");
		mkdirSync(join(repoTop, "skills", "bad-skill"), { recursive: true });
		writeFileSync(join(repoTop, "skills", "bad-skill", "SKILL.md"), "# Bad");
		symlinkSync("/etc/passwd", join(repoTop, "skills", "bad-skill", "leak"));
		const tarBuffer = await createTarGz(archiveSrc, "bad-123");

		await expect(
			updateInstalledSkill(
				{
					name: "bad-skill",
					skillPath: join(skillDir, "SKILL.md"),
					repoUrl: "https://github.com/org/bad",
				},
				{ homeDir, fetchImpl: vi.fn(async () => new Response(new Uint8Array(tarBuffer), { status: 200 })) },
			),
		).rejects.toThrow(/symbolic links/);

		await expect(
			updateInstalledSkill(
				{
					name: "bad-skill",
					skillPath: join(skillDir, "SKILL.md"),
					repoUrl: "https://github.com/org/bad",
				},
				{
					homeDir,
					fetchImpl: vi.fn(
						async () =>
							new Response("ok", {
								status: 200,
								headers: { "content-length": String(31 * 1024 * 1024) },
							}),
					),
				},
			),
		).rejects.toThrow(/30MB/);
		// Original file stays untouched
		expect(readFileSync(join(skillDir, "SKILL.md"), "utf8")).toBe("# Safe");
	});
});

describe("updateInstalledSkill tar-slip and redirect guards", () => {
	it("blocks symlink-escape writes, hardlinks, traversal entries, and untrusted archive redirects before touching disk", async () => {
		const homeDir = makeTempDir("drone-skill-upd-home-");
		const victimDir = makeTempDir("drone-skill-victim-");
		const skillDir = join(homeDir, ".agents", "skills", "bad-skill");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "# Safe");

		const symlinkEscapeTar = buildRawTarGz([
			{ name: "repo-1/escape", typeFlag: "2", linkName: victimDir },
			{ name: "repo-1/escape/pwned.txt", typeFlag: "0", body: "PWNED" },
		]);
		await expect(
			updateInstalledSkill(
				{ name: "bad-skill", skillPath: join(skillDir, "SKILL.md"), repoUrl: "https://github.com/org/bad" },
				{
					homeDir,
					fetchImpl: vi.fn(async () => new Response(new Uint8Array(symlinkEscapeTar), { status: 200 })),
				},
			),
		).rejects.toThrow(/symbolic links/);
		expect(existsSync(join(victimDir, "pwned.txt"))).toBe(false);

		const hardlinkTar = buildRawTarGz([
			{ name: "repo-1/skills/bad-skill/SKILL.md", typeFlag: "1", linkName: "/etc/passwd" },
		]);
		await expect(
			updateInstalledSkill(
				{ name: "bad-skill", skillPath: join(skillDir, "SKILL.md"), repoUrl: "https://github.com/org/bad" },
				{
					homeDir,
					fetchImpl: vi.fn(async () => new Response(new Uint8Array(hardlinkTar), { status: 200 })),
				},
			),
		).rejects.toThrow(/symbolic links|hardlinks/);

		const traversalTar = buildRawTarGz([{ name: "../escape.txt", typeFlag: "0", body: "bad" }]);
		await expect(
			updateInstalledSkill(
				{ name: "bad-skill", skillPath: join(skillDir, "SKILL.md"), repoUrl: "https://github.com/org/bad" },
				{
					homeDir,
					fetchImpl: vi.fn(async () => new Response(new Uint8Array(traversalTar), { status: 200 })),
				},
			),
		).rejects.toThrow(/unsafe (?:entry|archive) path/i);

		await expect(
			updateInstalledSkill(
				{ name: "bad-skill", skillPath: join(skillDir, "SKILL.md"), repoUrl: "https://github.com/org/bad" },
				{
					homeDir,
					fetchImpl: vi.fn(
						async () =>
							new Response(null, { status: 302, headers: { Location: "https://evil.example/bad.tar.gz" } }),
					),
				},
			),
		).rejects.toThrow(/untrusted host/);

		expect(() => parseGitHubSkillRepoUrl("https://github.com/org/bad?foo=bar")).toThrow(/query/);
	});
});

describe("updateInstalledSkill root layout and archive DoS guards", () => {
	it("supports root-level SKILL.md repos and rejects top-level symlinks, PAX linkpath, and dir bombs", async () => {
		const homeDir = makeTempDir("drone-skill-upd-home-");
		const skillDir = join(homeDir, ".agents", "skills", "solo-skill");
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(join(skillDir, "SKILL.md"), "# Old Solo");

		const runSolo = (tar: Buffer) =>
			updateInstalledSkill(
				{ name: "solo-skill", skillPath: join(skillDir, "SKILL.md"), repoUrl: "https://github.com/org/solo" },
				{ homeDir, fetchImpl: vi.fn(async () => new Response(new Uint8Array(tar), { status: 200 })) },
			);

		const soloTar = buildRawTarGz([
			{ name: "solo-main/", typeFlag: "5" },
			{ name: "solo-main/SKILL.md", typeFlag: "0", body: "# New Solo" },
		]);
		expect((await runSolo(soloTar)).updatedFiles).toBe(1);
		expect(readFileSync(join(skillDir, "SKILL.md"), "utf8")).toBe("# New Solo");

		const rootSymlinkTar = buildRawTarGz([{ name: "evil", typeFlag: "2", linkName: "/etc/passwd" }]);
		await expect(runSolo(rootSymlinkTar)).rejects.toThrow(/symbolic links/);

		const paxLinkTar = buildRawTarGz([
			{ name: "solo-main/pax", typeFlag: "x", body: "21 linkpath=/etc/passwd\n" },
			{ name: "solo-main/SKILL.md", typeFlag: "0", body: "# Bad" },
		]);
		await expect(runSolo(paxLinkTar)).rejects.toThrow(/symbolic links|hardlinks/);

		const dirBombTar = buildRawTarGz(
			Array.from({ length: 2002 }, (_, i) => ({ name: `solo-main/d${i}/`, typeFlag: "5" })),
		);
		await expect(runSolo(dirBombTar)).rejects.toThrow(/entry limit/i);
	});
});
