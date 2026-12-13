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
	expect(first.sources).toHaveLength(5);
	expect(first.sources.map((s) => s.id)).toEqual(PRESET_SKILL_CATALOG_SOURCES.map((s) => s.id));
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
	expect(res.activeSource).toBe("anthropic-life-sciences");
	expect(res.warning).toBeNull();
	expect(res.items).toHaveLength(1);
	expect(res.items[0]).toMatchObject({
		slug: "protocol-review",
		sourceRepo: "anthropics/life-sciences",
		subdirPath: "plugins/clinical/skills/protocol-review",
		commitSha: "b".repeat(40),
		license: "Apache-2.0",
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
		"https://localhost/SKILL.md",
		"https://user:pass@github.com/a/b",
		"https://github.com/a/b/../../etc/passwd",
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
