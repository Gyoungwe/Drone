import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { NshHostContext } from "../types";
import { createSkillCatalogBrowser, PRESET_SKILL_CATALOG_SOURCES } from "./skills-catalog";

async function makeCtx(onTestFinished: (fn: () => Promise<void> | void) => void) {
	const root = await mkdtemp(join(tmpdir(), "nsh-skill-src-"));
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
	return { ctx };
}

const publicDns = async () => ["93.184.216.34"];

it("parses gptomics-bioskills 2-level nested <category>/<slug>/SKILL.md trees and skips unsafe dirs", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	const fetchImpl = vi.fn(
		async () =>
			new Response(
				JSON.stringify({
					sha: "d".repeat(40),
					tree: [
						{ path: "rna-seq/deseq2-analysis/SKILL.md", type: "blob", mode: "100644" },
						{ path: "rna-seq/deseq2-analysis/scripts/run.R", type: "blob", mode: "100644" },
						{ path: "single-cell/scanpy-qc/SKILL.md", type: "blob", mode: "100644" },
						{ path: ".github/workflows/SKILL.md", type: "blob", mode: "100644" },
						{ path: "node_modules/bad-pkg/SKILL.md", type: "blob", mode: "100644" },
						{ path: "variant-calling/symlink-skill/SKILL.md", type: "blob", mode: "120000" },
					],
				}),
				{ status: 200 },
			),
	) as unknown as typeof fetch;

	const browse = createSkillCatalogBrowser(ctx, { fetchImpl, lookupImpl: publicDns });
	const res = await browse({ source: "gptomics-bioskills" });
	expect(res.activeSource).toBe("gptomics-bioskills");
	expect(res.warning).toBeNull();
	expect(res.items.map((i) => i.slug)).toEqual(["deseq2-analysis", "scanpy-qc"]);
	expect(res.items.find((i) => i.slug === "deseq2-analysis")).toMatchObject({
		subdirPath: "rna-seq/deseq2-analysis",
		hasScripts: true,
		tags: ["gptomics-bioskills", "rna-seq"],
		installSpec: `https://github.com/GPTomics/bioSkills/tree/${"d".repeat(40)}/rna-seq/deseq2-analysis`,
	});
	expect(res.items.find((i) => i.slug === "scanpy-qc")).toMatchObject({
		subdirPath: "single-cell/scanpy-qc",
		hasScripts: false,
	});
});

it("parses nvidia-bionemo rootPrefix skills and marketplace plugin dirs without inline skills[]", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	const fetchImpl = vi.fn(async (input: string | URL | Request) => {
		const url = String(input);
		if (url.includes("NVIDIA-BioNeMo/bionemo-agent-toolkit")) {
			return new Response(
				JSON.stringify({
					sha: "e".repeat(40),
					tree: [
						{ path: "verified-plugins/nvidia-bionemo/skills/esmfold/SKILL.md", type: "blob", mode: "100644" },
						{
							path: "verified-plugins/nvidia-bionemo/skills/diffdock/SKILL.md",
							type: "blob",
							mode: "100644",
						},
						{
							path: "verified-plugins/nvidia-bionemo/skills/diffdock/scripts/dock.py",
							type: "blob",
							mode: "100644",
						},
						{ path: "other-dir/ignored/SKILL.md", type: "blob", mode: "100644" },
					],
				}),
				{ status: 200 },
			);
		}
		if (url.includes("posit-dev/skills/main/.claude-plugin/marketplace.json")) {
			return new Response(
				JSON.stringify({
					plugins: [{ name: "posit-r", description: "Posit R plugin", source: "./verified-plugins/posit-r" }],
				}),
				{ status: 200 },
			);
		}
		if (url.includes("api.github.com/repos/posit-dev/skills/git/trees/HEAD")) {
			return new Response(
				JSON.stringify({
					sha: "f".repeat(40),
					tree: [{ path: "verified-plugins/posit-r/skills/ggplot2/SKILL.md", type: "blob", mode: "100644" }],
				}),
				{ status: 200 },
			);
		}
		return new Response("not found", { status: 404 });
	}) as unknown as typeof fetch;

	const browse = createSkillCatalogBrowser(ctx, { fetchImpl, lookupImpl: publicDns });
	const bio = await browse({ source: "nvidia-bionemo" });
	expect(bio.activeSource).toBe("nvidia-bionemo");
	expect(bio.items.map((i) => i.slug)).toEqual(["diffdock", "esmfold"]);
	expect(bio.items.find((i) => i.slug === "diffdock")).toMatchObject({
		subdirPath: "verified-plugins/nvidia-bionemo/skills/diffdock",
		hasScripts: true,
		installSpec: `https://github.com/NVIDIA-BioNeMo/bionemo-agent-toolkit/tree/${"e".repeat(40)}/verified-plugins/nvidia-bionemo/skills/diffdock`,
	});

	const mpFallback = await browse({ source: "posit-skills" });
	expect(mpFallback.items.map((i) => i.slug)).toEqual(["ggplot2"]);
	expect(mpFallback.items[0]?.subdirPath).toBe("verified-plugins/posit-r/skills/ggplot2");
});

it("provides offline curated seeds for all 7 primary sources and handles legacy pi-packages", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	const fetchImpl = vi.fn(async () => new Response("rate limit", { status: 403 })) as unknown as typeof fetch;
	const browse = createSkillCatalogBrowser(ctx, { fetchImpl, lookupImpl: publicDns });
	for (const source of PRESET_SKILL_CATALOG_SOURCES.filter((s) => s.tier === "primary")) {
		const res = await browse({ source: source.id });
		expect(res.items.length, `offline seeds missing for ${source.id}`).toBeGreaterThan(0);
		expect(res.warning).toContain("GitHub API 暂不可用或触发限流");
	}
	const legacyPi = await browse({ source: "pi-packages" });
	expect(legacyPi.items).toEqual([]);
	expect(legacyPi.warning).toContain("拓展");
});

it("disambiguates 1-level vs 2-level slug collisions and merges inline + fallbackPrefix marketplace plugins", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	const fetchImpl = vi.fn(async (input: string | URL | Request) => {
		const url = String(input);
		if (url.includes("GPTomics/bioSkills")) {
			return new Response(
				JSON.stringify({
					sha: "1".repeat(40),
					tree: [
						{ path: "rna-seq/shared/SKILL.md", type: "blob", mode: "100644" },
						{ path: "shared/SKILL.md", type: "blob", mode: "100644" },
					],
				}),
				{ status: 200 },
			);
		}
		if (url.includes("posit-dev/skills/main/.claude-plugin/marketplace.json")) {
			return new Response(
				JSON.stringify({
					plugins: [
						{ name: "inline-plug", source: "./p1", skills: ["./skills/s1"] },
						{ name: "scan-plug", source: "./p2" },
					],
				}),
				{ status: 200 },
			);
		}
		return new Response(
			JSON.stringify({
				sha: "2".repeat(40),
				tree: [{ path: "p2/skills/s2/SKILL.md", type: "blob", mode: "100644" }],
			}),
			{ status: 200 },
		);
	}) as unknown as typeof fetch;
	const browse = createSkillCatalogBrowser(ctx, { fetchImpl, lookupImpl: publicDns });
	const bio = await browse({ source: "gptomics-bioskills" });
	expect(bio.items.map((i) => i.slug).sort()).toEqual(["rna-seq-shared", "shared"]);
	const mp = await browse({ source: "posit-skills" });
	expect(mp.items.map((i) => i.slug).sort()).toEqual(["s1", "s2"]);
});

it("deduplicates colliding nested tree slugs and mixed marketplace items so every returned id is unique", async ({
	onTestFinished,
}) => {
	const { ctx } = await makeCtx(onTestFinished);
	const fetchImpl = vi.fn(async (input: string | URL | Request) => {
		const url = String(input);
		if (url.includes("GPTomics/bioSkills")) {
			return new Response(
				JSON.stringify({
					sha: "3".repeat(40),
					tree: [
						{ path: "shared/SKILL.md", type: "blob", mode: "100644" },
						{ path: "rna-seq-shared/SKILL.md", type: "blob", mode: "100644" },
						{ path: "rna-seq/shared/SKILL.md", type: "blob", mode: "100644" },
					],
				}),
				{ status: 200 },
			);
		}
		if (url.includes("posit-dev/skills/main/.claude-plugin/marketplace.json")) {
			return new Response(
				JSON.stringify({
					plugins: [
						{ name: "p1", source: "./p1", skills: ["./skills/dup", "./skills/dup"] },
						{ name: "p2", source: "./p2" },
						{ name: "p3", source: "./p3" },
					],
				}),
				{ status: 200 },
			);
		}
		return new Response(
			JSON.stringify({
				sha: "4".repeat(40),
				tree: [
					{ path: "p2/skills/dup/SKILL.md", type: "blob", mode: "100644" },
					{ path: "p3/skills/dup/SKILL.md", type: "blob", mode: "100644" },
					{ path: "p3/skills/unique-skill/SKILL.md", type: "blob", mode: "100644" },
				],
			}),
			{ status: 200 },
		);
	}) as unknown as typeof fetch;

	const browse = createSkillCatalogBrowser(ctx, { fetchImpl, lookupImpl: publicDns });
	const bio = await browse({ source: "gptomics-bioskills" });
	const bioIds = bio.items.map((i) => i.id);
	expect(new Set(bioIds).size).toBe(bioIds.length);
	expect(bio.items.map((i) => i.slug).sort()).toEqual(["rna-seq-shared", "rna-seq-shared-2", "shared"]);

	const mp = await browse({ source: "posit-skills" });
	const mpIds = mp.items.map((i) => i.id);
	expect(new Set(mpIds).size).toBe(mpIds.length);
	expect(mp.items.map((i) => i.slug).sort()).toEqual(["dup", "unique-skill"]);
});
