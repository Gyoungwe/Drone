import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { NshHostContext } from "../types";
import { createSkillCatalogBrowser, PRESET_SKILL_CATALOG_SOURCES } from "./skills-catalog";
import { assertSafeHttpsUrl, fetchSafeHttpsBuffer } from "./skills-fetch";

async function makeCtx(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "nsh-skill-cat-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	await mkdir(agentDir, { recursive: true });
	await mkdir(cwd, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const ctx: NshHostContext = {
		backend: {},
		agentDir,
		defaultCwd: cwd,
		workspaceRoots: new Set([cwd]),
		emitEvent: () => undefined,
	};
	return { root, agentDir, cwd, ctx };
}

const publicDns = async () => ["93.184.216.34"];

it("browses k-dense-scientific tree, caches for 5m, hydrates installed scope, and filters queries", async ({
	onTestFinished,
}) => {
	const { agentDir, cwd, ctx } = await makeCtx(onTestFinished);
	await mkdir(join(agentDir, "skills", "bulk-rnaseq"), { recursive: true });
	await writeFile(join(agentDir, "skills", "bulk-rnaseq", "SKILL.md"), "# Bulk RNA-seq");
	await mkdir(join(cwd, ".pi", "skills", "rdkit-chem"), { recursive: true });
	await writeFile(join(cwd, ".pi", "skills", "rdkit-chem", "SKILL.md"), "# RDKit");

	const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
		const headers = init?.headers as Record<string, string>;
		expect(headers["User-Agent"]).toBe("Drone-NSH");
		return new Response(
			JSON.stringify({
				sha: "a".repeat(40),
				tree: [
					{ path: "skills/bulk-rnaseq/SKILL.md", type: "blob", mode: "100644" },
					{ path: "skills/bulk-rnaseq/scripts/run.py", type: "blob", mode: "100644" },
					{ path: "skills/rdkit-chem/SKILL.md", type: "blob", mode: "100644" },
					{ path: "skills/symlink-evil/SKILL.md", type: "blob", mode: "120000" },
				],
			}),
			{ status: 200 },
		);
	}) as unknown as typeof fetch;

	const browse = createSkillCatalogBrowser(ctx, { fetchImpl, lookupImpl: publicDns });
	const first = await browse();
	expect(first.sources).toHaveLength(8);
	expect(first.sources.map((s) => s.id)).toEqual(PRESET_SKILL_CATALOG_SOURCES.map((s) => s.id));
	const primarySources = first.sources.filter((s) => s.tier === "primary");
	const fallbackSources = first.sources.filter((s) => s.tier === "fallback");
	expect(primarySources.map((s) => s.id)).toEqual([
		"k-dense-scientific",
		"deepmind-science-skills",
		"gptomics-bioskills",
		"nvidia-bionemo",
		"posit-skills",
		"ai-research-skills",
		"k-dense-writer",
	]);
	expect(fallbackSources.map((s) => s.id)).toEqual(["skills-sh"]);
	for (const s of primarySources) {
		expect(["MIT", "Apache-2.0"]).toContain(s.license);
		expect(s.direction.length).toBeGreaterThan(0);
	}
	expect(first.sources.find((s) => s.id === "gptomics-bioskills")?.archived).toBe(true);
	expect(first.sources.find((s) => s.id === "nvidia-bionemo")?.rootPrefix).toBe(
		"verified-plugins/nvidia-bionemo/skills/",
	);
	expect(first.activeSource).toBe("k-dense-scientific");
	expect(first.cached).toBe(false);
	expect(first.warning).toBeNull();
	expect(first.items.map((i) => i.slug)).toEqual(["bulk-rnaseq", "rdkit-chem"]);
	expect(first.items.find((i) => i.slug === "bulk-rnaseq")).toMatchObject({
		hasScripts: true,
		installed: true,
		installedScope: "global",
		commitSha: "a".repeat(40),
		installSpec: "K-Dense-AI/scientific-agent-skills@bulk-rnaseq",
	});
	expect(first.items.find((i) => i.slug === "rdkit-chem")).toMatchObject({
		hasScripts: false,
		installed: true,
		installedScope: "project",
	});

	// Second call hits 5-minute TTL cache and filters query
	const second = await browse({ query: "rdkit" });
	expect(second.cached).toBe(true);
	expect(second.items.map((i) => i.slug)).toEqual(["rdkit-chem"]);
	expect(fetchImpl).toHaveBeenCalledTimes(1);

	// refresh: true bypasses cache
	const refreshed = await browse({ refresh: true });
	expect(refreshed.cached).toBe(false);
	expect(fetchImpl).toHaveBeenCalledTimes(2);
});

it("parses anthropic-life-sciences marketplace.json read-only and blocks prototype pollution", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	const manifest = JSON.stringify({
		name: "life-sciences",
		plugins: [
			{
				name: "clinical-trials",
				description: "Clinical trial protocol design",
				category: "clinical",
				license: "Apache-2.0",
				source: {
					source: "git-subdir",
					url: "https://github.com/anthropics/life-sciences",
					path: "plugins/clinical",
					ref: "main",
					sha: "b".repeat(40),
				},
				skills: ["./skills/protocol-review"],
				__proto__: { polluted: true },
			},
		],
	});
	const fetchImpl = vi.fn(async () => new Response(manifest, { status: 200 })) as unknown as typeof fetch;
	const browse = createSkillCatalogBrowser(ctx, { fetchImpl, lookupImpl: publicDns });
	const res = await browse({ source: "anthropic-life-sciences" });
	expect(res.activeSource).toBe("anthropics/life-sciences");
	expect(res.sources).toHaveLength(8);
	expect(res.warning).toBeNull();
	expect(res.items).toHaveLength(1);
	expect(res.items[0]).toMatchObject({
		slug: "protocol-review",
		sourceRepo: "anthropics/life-sciences",
		subdirPath: "plugins/clinical/skills/protocol-review",
		commitSha: "b".repeat(40),
		license: "Apache-2.0",
		installSpec: `https://github.com/anthropics/life-sciences/tree/${"b".repeat(40)}/plugins/clinical/skills/protocol-review`,
	});
	expect(({} as Record<string, unknown>).polluted).toBeUndefined();
});

it("falls back gracefully with Chinese warning when GitHub API fails or rate-limits", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	const fetchImpl = vi.fn(async () => new Response("rate limit", { status: 403 })) as unknown as typeof fetch;
	const browse = createSkillCatalogBrowser(ctx, { fetchImpl, lookupImpl: publicDns });
	const res = await browse({ source: "k-dense-scientific" });
	expect(res.warning).toContain("GitHub API 暂不可用或触发限流");
	expect(res.items.length).toBeGreaterThan(0);
	expect(res.items.some((i) => i.slug === "bulk-rnaseq")).toBe(true);
});

it("enforces SSRF protection, DNS rebinding checks, and 2 MiB response limits", async () => {
	for (const bad of [
		"http://github.com/a/b",
		"https://127.0.0.1/SKILL.md",
		"https://169.254.169.254/latest/meta-data",
		"https://10.0.0.1/SKILL.md",
		"https://[::1]/SKILL.md",
		"https://[64:ff9b::127.0.0.1]/SKILL.md",
		"https://metadata.goog/computeMetadata/v1",
		"https://instance-data/latest/meta-data",
		"https://localhost/SKILL.md",
		"https://user:pass@github.com/a/b",
		"https://github.com/a/b/../../etc/passwd",
		"https://github.com/a/b/..%2f..%2fetc/passwd",
		"https://github.com:443/a/b/..%2fetc/passwd",
	]) {
		expect(() => assertSafeHttpsUrl(bad)).toThrow();
	}

	// DNS resolving to private/metadata IP is blocked
	await expect(
		fetchSafeHttpsBuffer("https://evil.example.com/SKILL.md", {
			lookupImpl: async () => ["169.254.169.254"],
			fetchImpl: vi.fn() as unknown as typeof fetch,
		}),
	).rejects.toMatchObject({ code: "SSRF_BLOCKED" });

	// Oversized (> 2 MiB) response is rejected
	const bigPayload = Buffer.alloc(2 * 1024 * 1024 + 16, 0x61);
	await expect(
		fetchSafeHttpsBuffer("https://raw.githubusercontent.com/org/repo/main/SKILL.md", {
			lookupImpl: publicDns,
			fetchImpl: vi.fn(async () => new Response(bigPayload, { status: 200 })) as unknown as typeof fetch,
		}),
	).rejects.toMatchObject({ code: "RESPONSE_TOO_LARGE" });
});

it("sends GITHUB_TOKEN strictly to api.github.com:443 without leaking across redirects or errors", async () => {
	const prevToken = process.env.GITHUB_TOKEN;
	process.env.GITHUB_TOKEN = "ghp_secretToken1234567890";
	try {
		const seenHeaders: Array<{ url: string; auth?: string }> = [];
		const portFetch = vi.fn(async (u: string | URL | Request, init?: RequestInit) => {
			seenHeaders.push({ url: String(u), auth: (init?.headers as Record<string, string>)?.Authorization });
			throw new Error("boom ghp_secretToken1234567890");
		}) as unknown as typeof fetch;
		await expect(
			fetchSafeHttpsBuffer("https://api.github.com:8443/repos/a/b", {
				lookupImpl: publicDns,
				fetchImpl: portFetch,
			}),
		).rejects.toSatisfy((err: Error) => !err.message.includes("ghp_secretToken1234567890"));
		expect(seenHeaders[0]?.auth).toBeUndefined();

		const authAudit: Array<{ url: string; auth?: string }> = [];
		const multiFetch = vi.fn(async (u: string | URL | Request, init?: RequestInit) => {
			const href = String(u);
			authAudit.push({ url: href, auth: (init?.headers as Record<string, string>)?.Authorization });
			if (href.startsWith("https://api.github.com/redirect")) {
				return new Response(null, { status: 302, headers: { location: "https://evil.example/leak" } });
			}
			if (href.startsWith("https://evil.example/bounce")) {
				return new Response(null, { status: 302, headers: { location: "https://api.github.com/repos/a/b" } });
			}
			return new Response("ok", { status: 200 });
		}) as unknown as typeof fetch;
		await fetchSafeHttpsBuffer("https://raw.githubusercontent.com/a/b/main/SKILL.md", {
			lookupImpl: publicDns,
			fetchImpl: multiFetch,
		});
		await fetchSafeHttpsBuffer("https://api.github.com/redirect", {
			lookupImpl: publicDns,
			fetchImpl: multiFetch,
		});
		await fetchSafeHttpsBuffer("https://evil.example/bounce", {
			lookupImpl: publicDns,
			fetchImpl: multiFetch,
		});
		expect(authAudit).toEqual([
			{ url: "https://raw.githubusercontent.com/a/b/main/SKILL.md", auth: undefined },
			{ url: "https://api.github.com/redirect", auth: "Bearer ghp_secretToken1234567890" },
			{ url: "https://evil.example/leak", auth: undefined },
			{ url: "https://evil.example/bounce", auth: undefined },
			{ url: "https://api.github.com/repos/a/b", auth: undefined },
		]);
	} finally {
		if (prevToken === undefined) delete process.env.GITHUB_TOKEN;
		else process.env.GITHUB_TOKEN = prevToken;
	}
});

it("surfaces truncation warning on GitHub tree truncated=true", async ({ onTestFinished }) => {
	const { ctx } = await makeCtx(onTestFinished);
	const fetchImpl = vi.fn(
		async () =>
			new Response(
				JSON.stringify({
					sha: "c".repeat(40),
					truncated: true,
					tree: [{ path: "skills/partial-skill/SKILL.md", type: "blob", mode: "100644" }],
				}),
				{ status: 200 },
			),
	) as unknown as typeof fetch;
	const browse = createSkillCatalogBrowser(ctx, { fetchImpl, lookupImpl: publicDns });
	const res = await browse({ source: "k-dense-scientific" });
	expect(res.items.map((i) => i.slug)).toEqual(["partial-skill"]);
	expect(res.warning).toContain("truncated");
});

it("queries skills.sh public search API (never v1) and skips *.mcp.claude.com in anthropic-knowledge-work", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	const fetchImpl = vi.fn(async (input: string | URL | Request) => {
		const url = String(input);
		expect(url).not.toContain("/api/v1/skills/search");
		if (url.startsWith("https://skills.sh/api/search")) {
			return new Response(
				JSON.stringify({
					skills: [{ source: "posit-dev/skills", skillId: "ggplot2", name: "ggplot2", installs: 420 }],
				}),
				{ status: 200 },
			);
		}
		if (url.includes("anthropics/knowledge-work-plugins")) {
			return new Response(
				JSON.stringify({
					plugins: [
						{
							name: "bio-research",
							description: "Bio research skills",
							source: "./bio-research",
							skills: ["./skills/scvi-tools", "https://bio.mcp.claude.com/mcp"],
						},
						{
							name: "hosted-mcp",
							description: "Hosted Claude MCP",
							source: { url: "https://hosted.mcp.claude.com/mcp" },
							skills: ["./skills/should-skip"],
						},
					],
				}),
				{ status: 200 },
			);
		}
		return new Response("not found", { status: 404 });
	}) as unknown as typeof fetch;

	const browse = createSkillCatalogBrowser(ctx, { fetchImpl, lookupImpl: publicDns });
	const sh = await browse({ source: "skills-sh", query: "ggplot2" });
	expect(sh.items).toHaveLength(1);
	expect(sh.items[0]).toMatchObject({
		slug: "ggplot2",
		sourceRepo: "posit-dev/skills",
		installs: 420,
		installSpec: "posit-dev/skills@ggplot2",
	});

	const kw = await browse({ source: "anthropic-knowledge-work" });
	expect(kw.activeSource).toBe("anthropics/knowledge-work-plugins");
	expect(kw.sources).toHaveLength(8);
	expect(kw.items.map((i) => i.slug)).toEqual(["scvi-tools"]);
});
