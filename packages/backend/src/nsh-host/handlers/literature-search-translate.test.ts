import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createNshRouter } from "../router";
import { privateState } from "../state";
import type { LiteratureRecord, NshHostContext } from "../types";

async function makeFixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "lit-p2-")));
	const agentDir = join(root, "agent");
	await mkdir(agentDir, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const translateMock = vi.fn(async (input: { text: string; targetLanguage?: string; mode: string }) => ({
		translation: `ZH:${input.text}`,
		terms: [{ term: "scRNA-seq", meaning: "单细胞转录组测序" }],
		modelUsed: "mock/model",
	}));
	const ctx: NshHostContext = {
		backend: { translateLiteratureSelection: translateMock },
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	};
	return { ctx, translateMock, router: createNshRouter(ctx) };
}

it("pins exact DOI match to the first position in literature.search for raw, doi:, and URL queries (P2-2)", async () => {
	const { ctx, router } = await makeFixture();
	const state = privateState<LiteratureRecord[]>(ctx, "literature", () => []);
	await state.update(() => [
		{
			id: "other-1",
			title: "Mentions 10.1038/s41586-020-2649-2 in abstract",
			authors: "Alice",
			journal: "CRAN",
			year: 2024,
			doi: "10.32614/cran.package.implicitexpansion",
			verification: "pending",
			abstractEn: "Uses 10.1038/s41586-020-2649-2 as reference.",
			abstractZh: "",
			previewKind: "html",
			previewPath: "",
		},
		{
			id: "numpy-exact",
			title: "Array programming with NumPy",
			authors: "Charles R. Harris",
			journal: "Nature",
			year: 2020,
			doi: "10.1038/S41586-020-2649-2",
			verification: "verified",
			abstractEn: "NumPy paper.",
			abstractZh: "",
			previewKind: "html",
			previewPath: "https://doi.org/10.1038/s41586-020-2649-2",
		},
	]);

	for (const query of [
		"10.1038/s41586-020-2649-2",
		"doi:10.1038/s41586-020-2649-2",
		"https://doi.org/10.1038/s41586-020-2649-2",
	]) {
		const hits = (await router.invoke("literature.search", [query])) as LiteratureRecord[];
		expect(hits.length).toBeGreaterThanOrEqual(1);
		expect(hits[0]?.id).toBe("numpy-exact");
	}
});

it("forwards sanitized optional custom terms in literature.translateSelection while preserving 2-arg calls (P2-3)", async () => {
	const { router, translateMock } = await makeFixture();

	// 2-argument backward compatibility
	await router.invoke("literature.translateSelection", ["Pseudo-bulk differential expression", "zh"]);
	expect(translateMock).toHaveBeenLastCalledWith({
		text: "Pseudo-bulk differential expression",
		targetLanguage: "zh",
		mode: "translate",
	});

	// Record<string, string> custom terms
	await router.invoke("literature.translateSelection", [
		"Mitochondrial membrane potential",
		"zh",
		{ terms: { "membrane potential\n": "膜电位\r\n", JC1: "JC-1 探针" } },
	]);
	const recCall = translateMock.mock.calls.at(-1)?.[0];
	expect(recCall?.text).toContain("Preferred terminology");
	expect(recCall?.text).toContain("- membrane potential => 膜电位");
	expect(recCall?.text).toContain("- JC1 => JC-1 探针");

	// Array<{ term, translation? }> custom terms
	await router.invoke("literature.translateSelection", [
		"Oxidative phosphorylation",
		"zh",
		{ terms: [{ term: "OXPHOS", translation: "氧化磷酸化" }, { term: "CCCP" }] },
	]);
	const arrCall = translateMock.mock.calls.at(-1)?.[0];
	expect(arrCall?.text).toContain("- OXPHOS => 氧化磷酸化");
	expect(arrCall?.text).toContain("- CCCP");

	// Invalid options rejected fail-closed
	await expect(
		router.invoke("literature.translateSelection", ["text", "zh", "bad-options"]),
	).rejects.toMatchObject({ code: "INVALID_ARGS" });
});
