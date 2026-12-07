import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: { isPackaged: false, relaunch: vi.fn(), exit: vi.fn() } }));

const {
	checkResearchSkillUpdates,
	configureResearchSkillUpdater,
	getResearchSkillStatus,
	onResearchSkillUpdateState,
	setResearchSkillReloadHandler,
	updateResearchSkills,
} = await import("./research-skill-updater");

const roots: string[] = [];
afterEach(() => {
	vi.unstubAllGlobals();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("reports initial uninstalled status without touching the network", () => {
	const root = mkdtempSync(join(tmpdir(), "research-skill-status-"));
	roots.push(root);
	configureResearchSkillUpdater({ agentDir: join(root, "agent"), userDataDir: join(root, "user") });
	const status = getResearchSkillStatus();
	expect(status.phase).toBe("idle");
	if (status.phase === "idle") {
		expect(status.packs.map((p) => p.id)).toEqual([
			"nature",
			"scientific",
			"anthropic-office",
			"openai-bio",
			"bioskills",
		]);
		expect(status.packs.every((p) => p.installedCommit === null && p.skillCount === 0)).toBe(true);
	}
});

it("checks the four active official sources and reports available when not yet installed", async () => {
	const root = mkdtempSync(join(tmpdir(), "research-skill-update-"));
	roots.push(root);
	configureResearchSkillUpdater({ agentDir: join(root, "agent"), userDataDir: join(root, "user") });
	const fetch = vi.fn(async (url: string) => ({
		ok: true,
		status: 200,
		json: async () => ({
			sha: url.includes("nature-skills") ? "1".repeat(40) : "2".repeat(40),
		}),
	}));
	vi.stubGlobal("fetch", fetch);
	const states: string[] = [];
	const unsub = onResearchSkillUpdateState((state) => states.push(state.phase));
	try {
		await checkResearchSkillUpdates();
		expect(states.at(-2)).toBe("checking");
		expect(states.at(-1)).toBe("available");
		expect(fetch).toHaveBeenCalledTimes(4);
	} finally {
		unsub();
	}
});

it("checks only the requested source when sourceId is provided", async () => {
	const root = mkdtempSync(join(tmpdir(), "research-skill-update-single-"));
	roots.push(root);
	configureResearchSkillUpdater({ agentDir: join(root, "agent"), userDataDir: join(root, "user") });
	const fetch = vi.fn(async (_url: string) => ({
		ok: true,
		status: 200,
		json: async () => ({ sha: "5".repeat(40) }),
	}));
	vi.stubGlobal("fetch", fetch);
	await checkResearchSkillUpdates("bioskills");
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(String(fetch.mock.calls[0]?.[0])).toContain("GPTomics/bioSkills");
});

it("falls back to the public commit feed when GitHub API rate limits the desktop", async () => {
	const root = mkdtempSync(join(tmpdir(), "research-skill-update-feed-"));
	roots.push(root);
	configureResearchSkillUpdater({ agentDir: join(root, "agent"), userDataDir: join(root, "user") });
	const fetch = vi.fn(async (url: string) => {
		if (url.includes("api.github.com")) return { ok: false, status: 403 };
		const sha = url.includes("nature-skills") ? "3".repeat(40) : "4".repeat(40);
		return {
			ok: true,
			status: 200,
			text: async () => `<entry><id>tag:github.com,2008:Grit::Commit/${sha}</id></entry>`,
		};
	});
	vi.stubGlobal("fetch", fetch);
	const states: string[] = [];
	const unsub = onResearchSkillUpdateState((state) => states.push(state.phase));
	try {
		await checkResearchSkillUpdates();
		expect(states.at(-1)).toBe("available");
		expect(fetch).toHaveBeenCalledTimes(8);
	} finally {
		unsub();
	}
});

function buildMiniTarGz(entries: readonly { name: string; content: string }[]): Buffer {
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

it("reloads idle sessions before emitting ready when updateResearchSkills installs a pack", async () => {
	const root = mkdtempSync(join(tmpdir(), "research-skill-reload-"));
	roots.push(root);
	const commit = "6".repeat(40);
	const archive = buildMiniTarGz([
		{ name: "bio/LICENSE", content: "MIT\n" },
		{
			name: "bio/phylogenetics/iqtree/SKILL.md",
			content: "---\nname: iqtree\ndescription: Tree\nlicense: MIT\n---\nOK\n",
		},
	]);
	const order: string[] = [];
	configureResearchSkillUpdater({ agentDir: join(root, "agent"), userDataDir: join(root, "user") });
	setResearchSkillReloadHandler(async () => {
		order.push("reload");
	});
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string) => {
			if (url.includes("api.github.com"))
				return new Response(JSON.stringify({ sha: commit }), { status: 200 });
			return new Response(new Uint8Array(archive), { status: 200 });
		}),
	);
	const unsub = onResearchSkillUpdateState((state) => {
		if (state.phase === "ready") order.push("ready");
	});
	try {
		await updateResearchSkills("bioskills");
		expect(order).toEqual(["reload", "ready"]);
	} finally {
		unsub();
		setResearchSkillReloadHandler(null);
	}
});
