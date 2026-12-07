import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import {
	createResearchSkillUpdater,
	type FetchLike,
	readInstalledResearchSkills,
} from "../src/research-skills/index.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "harness-research-targeting-"));
	roots.push(dir);
	return dir;
}

function buildTarGz(entries: readonly { name: string; content: string }[]): Buffer {
	const blocks: Buffer[] = [];
	for (const entry of entries) {
		const data = Buffer.from(entry.content, "utf8");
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

function tarResponse(buffer: Buffer): Response {
	return new Response(new Uint8Array(buffer), {
		status: 200,
		headers: { "content-length": String(buffer.length) },
	});
}

it("checks and installs only bioskills when updatePacks(['bioskills']) is called, never requesting anthropic-office", async () => {
	const agentDir = makeTempDir();
	const bioCommit = "c".repeat(40);
	const bioArchive = buildTarGz([
		{ name: "bio/LICENSE", content: "MIT\n" },
		{
			name: "bio/phylogenetics/iqtree/SKILL.md",
			content: "---\nname: iqtree\ndescription: Phylogenetic tree inference\nlicense: MIT\n---\nOK\n",
		},
	]);
	const requestedUrls: string[] = [];
	const events: { phase: string; activePackId?: string }[] = [];
	const fetchImpl: FetchLike = async (url) => {
		requestedUrls.push(url);
		if (url.includes("api.github.com/repos/GPTomics/bioSkills")) {
			return new Response(JSON.stringify({ sha: bioCommit }), { status: 200 });
		}
		if (url.includes(`codeload.github.com/GPTomics/bioSkills/tar.gz/${bioCommit}`)) {
			return tarResponse(bioArchive);
		}
		throw new Error(`Unexpected request: ${url}`);
	};
	const updater = createResearchSkillUpdater({
		agentDir,
		fetchImpl,
		onEvent: (event) => {
			events.push({
				phase: event.phase,
				...("activePackId" in event && event.activePackId ? { activePackId: event.activePackId } : {}),
			});
		},
	});
	const result = await updater.updatePacks(["bioskills"]);
	expect(result.phase).toBe("ready");
	expect(requestedUrls.every((url) => url.includes("GPTomics/bioSkills"))).toBe(true);
	expect(requestedUrls.some((url) => url.includes("anthropics/skills"))).toBe(false);
	expect(readInstalledResearchSkills(agentDir).bioskills?.commit).toBe(bioCommit);
	expect(readInstalledResearchSkills(agentDir).bioskills?.skillCount).toBe(1);
	expect(events.some((e) => e.phase === "checking" && e.activePackId === "bioskills")).toBe(true);
	expect(events.some((e) => e.phase === "downloading" && e.activePackId === "bioskills")).toBe(true);
});

it("skips anthropic-office during no-arg updatePacks() and installs all 4 active packs", async () => {
	const agentDir = makeTempDir();
	const commit = "1".repeat(40);
	const natureArchive = buildTarGz([
		{ name: "nat/LICENSE", content: "Apache-2.0\n" },
		{
			name: "nat/skills/nature-reader/SKILL.md",
			content: "---\nname: nature-reader\ndescription: Read papers\n---\nOK\n",
		},
	]);
	const sciArchive = buildTarGz([
		{ name: "sci/LICENSE.md", content: "MIT\n" },
		{
			name: "sci/skills/scanpy/SKILL.md",
			content: "---\nname: scanpy\ndescription: Single-cell\nlicense: MIT\n---\nOK\n",
		},
	]);
	const openaiArchive = buildTarGz([
		{ name: "oai/plugins/ngs-analysis/.codex-plugin/plugin.json", content: '{"license":"MIT"}\n' },
		{ name: "oai/plugins/boltz-api-cli/LICENSE", content: "MIT\n" },
		{
			name: "oai/plugins/boltz-api-cli/skills/boltz/SKILL.md",
			content: "---\nname: boltz\ndescription: Structure prediction\nlicense: MIT\n---\nOK\n",
		},
	]);
	const bioArchive = buildTarGz([
		{ name: "bio/LICENSE", content: "MIT\n" },
		{
			name: "bio/phylogenetics/iqtree/SKILL.md",
			content: "---\nname: iqtree\ndescription: Tree\nlicense: MIT\n---\nOK\n",
		},
	]);
	const requestedUrls: string[] = [];
	const fetchImpl: FetchLike = async (url) => {
		requestedUrls.push(url);
		if (url.includes("api.github.com/repos/")) {
			return new Response(JSON.stringify({ sha: commit }), { status: 200 });
		}
		if (url.includes("nature-skills")) return tarResponse(natureArchive);
		if (url.includes("scientific-agent-skills")) return tarResponse(sciArchive);
		if (url.includes("openai/plugins")) return tarResponse(openaiArchive);
		if (url.includes("GPTomics/bioSkills")) return tarResponse(bioArchive);
		throw new Error(`Unexpected request: ${url}`);
	};
	const updater = createResearchSkillUpdater({ agentDir, fetchImpl });
	const result = await updater.updatePacks();
	expect(result.phase).toBe("ready");
	expect(requestedUrls.some((url) => url.includes("anthropics/skills"))).toBe(false);
	const pins = readInstalledResearchSkills(agentDir);
	expect(Object.keys(pins).sort()).toEqual(["bioskills", "nature", "openai-bio", "scientific"]);
});

it("serializes concurrent updatePacks calls without clobbering manifest.json and invokes onPacksChanged before ready", async () => {
	const agentDir = makeTempDir();
	const bioCommit = "a".repeat(40);
	const natureCommit = "b".repeat(40);
	const bioArchive = buildTarGz([
		{ name: "bio/LICENSE", content: "MIT\n" },
		{
			name: "bio/phylogenetics/iqtree/SKILL.md",
			content: "---\nname: iqtree\ndescription: Tree\nlicense: MIT\n---\nOK\n",
		},
	]);
	const natureArchive = buildTarGz([
		{ name: "nat/LICENSE", content: "Apache-2.0\n" },
		{
			name: "nat/skills/nature-reader/SKILL.md",
			content: "---\nname: nature-reader\ndescription: Reader\n---\nOK\n",
		},
	]);
	const order: string[] = [];
	const fetchImpl: FetchLike = async (url) => {
		await new Promise((resolve) => setTimeout(resolve, url.includes("bioSkills") ? 20 : 5));
		if (url.includes("api.github.com/repos/GPTomics/bioSkills")) {
			return new Response(JSON.stringify({ sha: bioCommit }), { status: 200 });
		}
		if (url.includes("api.github.com/repos/Yuan1z0825/nature-skills")) {
			return new Response(JSON.stringify({ sha: natureCommit }), { status: 200 });
		}
		if (url.includes("bioSkills")) return tarResponse(bioArchive);
		if (url.includes("nature-skills")) return tarResponse(natureArchive);
		throw new Error(`Unexpected URL: ${url}`);
	};
	const updater = createResearchSkillUpdater({
		agentDir,
		fetchImpl,
		onPacksChanged: async () => {
			order.push("reloaded");
		},
		onEvent: (event) => {
			if (event.phase === "ready") order.push("ready");
		},
	});

	const [first, second] = await Promise.all([
		updater.updatePacks(["bioskills"]),
		updater.updatePacks(["nature"]),
	]);
	expect(first.phase).toBe("ready");
	expect(second.phase).toBe("ready");
	const pins = readInstalledResearchSkills(agentDir);
	expect(pins.bioskills?.commit).toBe(bioCommit);
	expect(pins.nature?.commit).toBe(natureCommit);
	expect(order).toEqual(["reloaded", "ready", "reloaded", "ready"]);
});

it("emits error with activePackId on HTTP 500 without rolling back previously installed packs", async () => {
	const agentDir = makeTempDir();
	const bioCommit = "d".repeat(40);
	const bioArchive = buildTarGz([
		{ name: "bio/LICENSE", content: "MIT\n" },
		{
			name: "bio/phylogenetics/iqtree/SKILL.md",
			content: "---\nname: iqtree\ndescription: Tree\nlicense: MIT\n---\nOK\n",
		},
	]);
	const fetchImpl: FetchLike = async (url) => {
		if (url.includes("GPTomics/bioSkills")) {
			if (url.includes("api.github.com"))
				return new Response(JSON.stringify({ sha: bioCommit }), { status: 200 });
			return tarResponse(bioArchive);
		}
		return new Response("upstream failure", { status: 500 });
	};
	const updater = createResearchSkillUpdater({ agentDir, fetchImpl });
	expect((await updater.updatePacks(["bioskills"])).phase).toBe("ready");

	const failed = await updater.updatePacks(["nature"]);
	expect(failed.phase).toBe("error");
	if (failed.phase === "error") {
		expect(failed.activePackId).toBe("nature");
		expect(failed.message).toContain("500");
	}
	expect(readInstalledResearchSkills(agentDir).bioskills?.commit).toBe(bioCommit);
});
