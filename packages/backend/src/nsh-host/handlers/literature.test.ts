import { existsSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createNshRouter } from "../router";
import type { LiteratureRecord, NshHostContext } from "../types";
import { applyVerificationHit, withTimeout } from "./import-pdf";
import { managedPdfPath, pageCachePath, resolvePdfJsAssets } from "./literature-pdf";

function escapePdfText(text: string): string {
	return text.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
}

function serializePdfObjects(objects: readonly string[], infoId: number | null): Buffer {
	const chunks: string[] = ["%PDF-1.4\n"];
	const offsets: number[] = [0];
	let pos = Buffer.byteLength(chunks[0] ?? "", "utf8");
	for (const obj of objects) {
		offsets.push(pos);
		const block = `${obj}\n`;
		chunks.push(block);
		pos += Buffer.byteLength(block, "utf8");
	}
	const xrefPos = pos;
	const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
	for (let i = 1; i <= objects.length; i += 1) {
		xrefLines.push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
	}
	const infoTrailer = infoId ? ` /Info ${infoId} 0 R` : "";
	const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${infoTrailer} >>\nstartxref\n${xrefPos}\n%%EOF\n`;
	return Buffer.from([...chunks, ...xrefLines, trailer].join(""), "utf8");
}

function buildTestPdf(options: {
	pages: string[];
	title?: string;
	author?: string;
	includeInfo?: boolean;
	outline?: Array<{ title: string; pageIndex: number }>;
}): Buffer {
	const objects: string[] = [];
	const pageIds: number[] = [];
	const contentIds: number[] = [];
	let nextId = 4;
	for (let i = 0; i < options.pages.length; i += 1) {
		pageIds.push(nextId++);
		contentIds.push(nextId++);
	}
	const infoId = options.includeInfo !== false && (options.title || options.author) ? nextId++ : null;
	const outlineRootId = options.outline?.length ? nextId++ : null;
	const outlineIds = options.outline?.length ? options.outline.map(() => nextId++) : [];

	const catalogExtra = outlineRootId ? ` /Outlines ${outlineRootId} 0 R` : "";
	objects.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R${catalogExtra} >>\nendobj`);
	objects.push(
		`2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>\nendobj`,
	);
	objects.push("3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj");

	for (let i = 0; i < options.pages.length; i += 1) {
		const stream = `BT /F1 12 Tf 72 720 Td (${escapePdfText(options.pages[i] ?? "")}) Tj ET`;
		objects.push(
			`${pageIds[i]} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentIds[i]} 0 R >>\nendobj`,
		);
		objects.push(
			`${contentIds[i]} 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}\nendstream\nendobj`,
		);
	}
	if (infoId) {
		const parts = [
			...(options.title ? [`/Title (${escapePdfText(options.title)})`] : []),
			...(options.author ? [`/Author (${escapePdfText(options.author)})`] : []),
			"/CreationDate (D:20250115120000Z)",
		];
		objects.push(`${infoId} 0 obj\n<< ${parts.join(" ")} >>\nendobj`);
	}
	if (outlineRootId && options.outline?.length) {
		objects.push(
			`${outlineRootId} 0 obj\n<< /Type /Outlines /First ${outlineIds[0]} 0 R /Last ${outlineIds[outlineIds.length - 1]} 0 R /Count ${outlineIds.length} >>\nendobj`,
		);
		for (let i = 0; i < options.outline.length; i += 1) {
			const item = options.outline[i];
			const prev = i > 0 ? ` /Prev ${outlineIds[i - 1]} 0 R` : "";
			const next = i < outlineIds.length - 1 ? ` /Next ${outlineIds[i + 1]} 0 R` : "";
			const targetPageId = pageIds[item?.pageIndex ?? 0] ?? pageIds[0];
			objects.push(
				`${outlineIds[i]} 0 obj\n<< /Title (${escapePdfText(item?.title ?? "")}) /Parent ${outlineRootId} 0 R${prev}${next} /Dest [${targetPageId} 0 R /Fit] >>\nendobj`,
			);
		}
	}
	return serializePdfObjects(objects, infoId);
}

async function createFixture() {
	const root = await mkdtemp(join(tmpdir(), "lit-host-"));
	const agentDir = join(root, "agent");
	const docsDir = join(root, "docs");
	await mkdir(agentDir, { recursive: true });
	await mkdir(docsDir, { recursive: true });
	onTestFinished(() => rm(root, { recursive: true, force: true }));

	const translateMock = vi.fn(
		async (input: { title?: string; text: string; targetLanguage?: string; mode: string }) => ({
			translation:
				input.mode === "translate"
					? "单细胞 RNA 测序伪批量分析"
					: input.targetLanguage === "en"
						? "English bilingual summary of the paper."
						: "根据正文 [p.2] 的实验结果，该方法显著提升了信噪比。",
			terms: [{ term: "pseudo-bulk", meaning: "伪批量聚合分析" }],
			modelUsed: "mock/translator-1",
		}),
	);

	const ctx: NshHostContext = {
		backend: { translateLiteratureSelection: translateMock },
		agentDir,
		defaultCwd: root,
		workspaceRoots: new Set([root]),
		emitEvent: () => undefined,
	};
	return { root, agentDir, docsDir, ctx, translateMock, router: createNshRouter(ctx) };
}

async function importSamplePaper(
	docsDir: string,
	router: ReturnType<typeof createNshRouter>,
): Promise<LiteratureRecord> {
	const pdfPath = join(docsDir, "genomics.pdf");
	await writeFile(
		pdfPath,
		buildTestPdf({
			pages: [
				"Introduction. CRISPR screening in primary neurons.",
				"Methods. Differential expression used DESeq2 with 3 replicates per condition.",
			],
			title: "CRISPR Neuron Atlas",
			author: "Bob Chen",
		}),
	);
	const [rec] = (await router.invoke("literature.importPaths", [{ paths: [pdfPath] }])) as LiteratureRecord[];
	if (!rec) throw Error("Expected imported record");
	return rec;
}

it("resolves pdfjs-dist CJK cmaps and standard fonts assets", () => {
	const assets = resolvePdfJsAssets();
	expect(assets.cMapUrl).toBeTruthy();
	expect(assets.cMapPacked).toBe(true);
	expect(assets.standardFontDataUrl).toBeTruthy();
	expect(existsSync(assets.cMapUrl ?? "")).toBe(true);
	expect(existsSync(assets.standardFontDataUrl ?? "")).toBe(true);
});

it("imports local PDF with spaces/CJK filename, ~/ expansion, hardlink, managed copy, and survives source deletion", async () => {
	const { root, docsDir, ctx, router } = await createFixture();
	const pdfBytes = buildTestPdf({
		pages: [
			"Abstract. Single-cell spatial transcriptomics reveals gene expression across tissues.",
			"Methods. We applied DESeq2 and pseudo-bulk aggregation on 48 samples with BH FDR < 0.05.",
			"Results. Gene TOX and PDCD1 showed strong exhaustion signatures in tumor microenvironment.",
		],
		title: "Spatial Atlas of T Cell Exhaustion",
		author: "Yiyuan Li, Alice Zhang",
		outline: [
			{ title: "Abstract", pageIndex: 0 },
			{ title: "Methods", pageIndex: 1 },
			{ title: "Results", pageIndex: 2 },
		],
	});
	const fileName = "Manuscript_MER_中文嵌图版_yiyuan 润色.pdf";
	const sourceFile = join(docsDir, fileName);
	await writeFile(sourceFile, pdfBytes);
	const hardlinked = join(docsDir, "synced-copy.pdf");
	await link(sourceFile, hardlinked);

	vi.stubEnv("HOME", root);
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const [rec] = (await router.invoke("literature.importPaths", [
		{ paths: [`~/docs/${fileName}`], category: "Immunology" },
	])) as LiteratureRecord[];
	expect(rec).toMatchObject({
		title: "Spatial Atlas of T Cell Exhaustion",
		category: "Immunology",
		pageCount: 3,
		managedPath: managedPdfPath(ctx, rec?.sha256 ?? ""),
	});

	await rm(sourceFile);
	await rm(hardlinked);

	const outline = (await router.invoke("literature.outline", [rec?.id])) as Array<{
		title: string;
		page: number;
		level: number;
	}>;
	expect(outline).toEqual([
		{ title: "Abstract", page: 1, level: 1 },
		{ title: "Methods", page: 2, level: 1 },
		{ title: "Results", page: 3, level: 1 },
	]);

	const hits = (await router.invoke("literature.searchInPaper", [rec?.id, "pseudo-bulk"])) as Array<{
		page: number;
		snippet: string;
		matchCount: number;
	}>;
	expect(hits).toHaveLength(1);
	expect(hits[0]).toMatchObject({ page: 2, matchCount: 1 });
	expect(hits[0]?.snippet).toContain("pseudo-bulk");
	expect(existsSync(pageCachePath(ctx, rec?.sha256 ?? ""))).toBe(true);
});

it("handles missing info dict, malformed PDF fallback, distinct error codes, and security boundaries", async () => {
	const { agentDir, docsDir, router } = await createFixture();
	const noInfoPdf = join(docsDir, "NoMeta Paper.pdf");
	await writeFile(noInfoPdf, buildTestPdf({ pages: ["Hello world content"], includeInfo: false }));
	const imported = (await router.invoke("literature.importPaths", [
		{ paths: [noInfoPdf] },
	])) as LiteratureRecord[];
	expect(imported[0]?.title).toBe("NoMeta Paper");

	const brokenPdf = join(docsDir, "Broken_Scan.pdf");
	await writeFile(brokenPdf, Buffer.from("%PDF-1.4\n%%%broken-body%%%\n"));
	const degraded = (await router.invoke("literature.importPaths", [
		{ paths: [brokenPdf] },
	])) as LiteratureRecord[];
	expect(degraded[0]).toMatchObject({ title: "Broken_Scan", verification: "pending" });

	const fakePdf = join(docsDir, "not-a-pdf.pdf");
	await writeFile(fakePdf, "plain text content");
	await expect(router.invoke("literature.importPaths", [{ paths: [fakePdf] }])).rejects.toMatchObject({
		code: "PDF_PARSE_FAILED",
	});
	await expect(
		router.invoke("literature.importPaths", [{ paths: [join(docsDir, "missing.pdf")] }]),
	).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });

	const linkPath = join(docsDir, "sym.pdf");
	await symlink(noInfoPdf, linkPath);
	await expect(router.invoke("literature.importPaths", [{ paths: [linkPath] }])).rejects.toMatchObject({
		code: "INVALID_PATH",
	});

	const secretPdf = join(agentDir, "secret.pdf");
	await writeFile(secretPdf, buildTestPdf({ pages: ["secret"] }));
	await expect(router.invoke("literature.importPaths", [{ paths: [secretPdf] }])).rejects.toMatchObject({
		code: "PRIVATE_PATH",
	});

	if (process.getuid?.() !== 0) {
		const locked = join(docsDir, "locked.pdf");
		await writeFile(locked, buildTestPdf({ pages: ["locked"] }));
		await chmod(locked, 0o000);
		onTestFinished(() => chmod(locked, 0o600).catch(() => undefined));
		await expect(router.invoke("literature.importPaths", [{ paths: [locked] }])).rejects.toMatchObject({
			code: "PERMISSION_DENIED",
		});
	}

	const fallback = await withTimeout(
		new Promise<string[]>((resolve) => setTimeout(() => resolve(["late"]), 200)),
		10,
		[],
	);
	expect(fallback).toEqual([]);
});

it("powers full-text askAboutPaper with multi-turn history & page citations, plus translateSelection terms", async () => {
	const { docsDir, translateMock, router } = await createFixture();
	const rec = await importSamplePaper(docsDir, router);

	const translated = (await router.invoke("literature.translateSelection", ["pseudo-bulk DESeq2", "zh"])) as {
		translatedText: string;
		terms: Array<{ term: string; meaning: string }>;
		model: string;
	};
	expect(translated).toEqual({
		translated: "单细胞 RNA 测序伪批量分析",
		translatedText: "单细胞 RNA 测序伪批量分析",
		terms: [{ term: "pseudo-bulk", meaning: "伪批量聚合分析" }],
		model: "mock/translator-1",
	});

	const asked = (await router.invoke("literature.askAboutPaper", [
		rec.id,
		"使用了什么差异表达方法？",
		{
			page: 2,
			passage: "DESeq2 with 3 replicates",
			history: [
				{ role: "user", text: "这篇论文研究什么细胞？" },
				{ role: "assistant", text: "主要研究原代神经元。" },
			],
		},
	])) as { answer: string; citations: Array<{ page?: number; label: string; snippet?: string }> };
	const askCall = translateMock.mock.calls.at(-1)?.[0];
	expect(askCall?.text).toContain("[p.2]");
	expect(askCall?.text).toContain("DESeq2");
	expect(askCall?.text).toContain("主要研究原代神经元");
	expect(asked.citations[0]).toMatchObject({ page: 2, label: "p.2" });
	expect(asked.citations[0]?.snippet).toContain("DESeq2");
});

it("supports update, reverify applySuggested, generateSummary, and remove with managed file cleanup", async () => {
	const { agentDir, docsDir, ctx, router } = await createFixture();
	const rec = await importSamplePaper(docsDir, router);

	const summarized = (await router.invoke("literature.generateSummary", [rec.id])) as LiteratureRecord;
	expect(summarized.abstractEn).toContain("English bilingual summary");
	expect(summarized.abstractZh).toContain("信噪比");

	const updated = (await router.invoke("literature.update", [
		rec.id,
		{ category: "Neuroscience", lastPage: 2, verification: "verified", year: 2025 },
	])) as LiteratureRecord;
	expect(updated).toMatchObject({
		category: "Neuroscience",
		lastPage: 2,
		verification: "verified",
		year: 2025,
	});

	const conflicted = applyVerificationHit(
		updated,
		{ ...updated, title: "CRISPR Neuron Atlas (Verified)", journal: "Nature Neuroscience" },
		"genomics",
	);
	expect(conflicted.verification).toBe("conflict");
	await writeFile(join(agentDir, "drone", "nsh", "literature.json"), JSON.stringify([conflicted], null, 2));
	const resolved = (await router.invoke("literature.reverify", [
		rec.id,
		{ applySuggested: true },
	])) as LiteratureRecord;
	expect(resolved).toMatchObject({
		verification: "verified",
		title: "CRISPR Neuron Atlas (Verified)",
		journal: "Nature Neuroscience",
	});

	const cache = pageCachePath(ctx, rec.sha256 ?? "");
	expect(existsSync(rec.managedPath ?? "")).toBe(true);
	expect(existsSync(cache)).toBe(true);
	expect(await router.invoke("literature.remove", [rec.id])).toEqual({ removed: true, id: rec.id });
	expect(existsSync(rec.managedPath ?? "")).toBe(false);
	expect(existsSync(cache)).toBe(false);
});

it("saves and appends excerpts to bound Vault while rejecting unbound vaults and symlink escapes", async () => {
	const { root, docsDir, router } = await createFixture();
	const rec = await importSamplePaper(docsDir, router);

	await expect(
		router.invoke("literature.saveExcerptToVault", [rec.id, { quote: "DESeq2 with 3 replicates", page: 2 }]),
	).rejects.toMatchObject({ code: "VAULT_NOT_BOUND" });

	const vaultDir = join(root, "vault");
	await mkdir(vaultDir, { recursive: true });
	await router.invoke("knowledge.bindVault", [{ name: "Lab Notes", path: vaultDir }]);
	const saved = (await router.invoke("literature.saveExcerptToVault", [
		rec.id,
		{
			quote: "DESeq2 with 3 replicates",
			translation: "使用 3 次重复的 DESeq2 差异表达分析",
			qaSummary: "方法稳健。",
			page: 2,
			tags: ["crispr"],
		},
	])) as { path: string; title: string };
	expect(saved.path).toBe("Literature/CRISPR Neuron Atlas.md");
	const md1 = await readFile(join(vaultDir, saved.path), "utf8");
	expect(md1).toContain('title: "CRISPR Neuron Atlas"');
	expect(md1).toContain("## Excerpt (p.2)");
	expect(md1).toContain("## Translation");
	expect(md1).toContain("## Q&A Summary");

	await router.invoke("literature.saveExcerptToVault", [rec.id, { quote: "CRISPR screening", page: 1 }]);
	const md2 = await readFile(join(vaultDir, saved.path), "utf8");
	expect(md2).toContain("## Excerpt (p.1)");

	const outsideDir = await mkdtemp(join(tmpdir(), "lit-outside-"));
	onTestFinished(() => rm(outsideDir, { recursive: true, force: true }));
	const symVault = join(root, "sym-vault");
	await mkdir(symVault, { recursive: true });
	await symlink(outsideDir, join(symVault, "Literature"));
	await router.invoke("knowledge.bindVault", [{ name: "Sym", path: symVault }]);
	await expect(
		router.invoke("literature.saveExcerptToVault", [rec.id, { quote: "escape", page: 1 }]),
	).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
});
