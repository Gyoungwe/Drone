import { existsSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createNshRouter } from "../router";
import type { LiteratureRecord, NshHostContext } from "../types";
import { applyVerificationHit, withTimeout } from "./import-pdf";
import { managedPdfPath, pageCachePath, resolvePdfJsAssets, toPdfFactoryDirUrl } from "./literature-pdf";
import { buildAskContext } from "./literature-text";
import { sanitizeFileSlug, toPosixPath } from "./literature-vault";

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
	const xref = [
		`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`,
		...offsets.slice(1).map((off) => `${String(off).padStart(10, "0")} 00000 n \n`),
	];
	const infoRef = infoId ? ` /Info ${infoId} 0 R` : "";
	const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${infoRef} >>\nstartxref\n${pos}\n%%EOF\n`;
	return Buffer.from([...chunks, ...xref, trailer].join(""), "utf8");
}

function buildTestPdf(options: {
	pages: string[];
	title?: string;
	author?: string;
	includeInfo?: boolean;
	outline?: Array<{ title: string; pageIndex: number }>;
}): Buffer {
	const pageIds = options.pages.map((_, i) => 4 + i * 2);
	const contentIds = options.pages.map((_, i) => 5 + i * 2);
	let nextId = 4 + options.pages.length * 2;
	const infoId = options.includeInfo !== false && (options.title || options.author) ? nextId++ : null;
	const outlineRootId = options.outline?.length ? nextId++ : null;
	const outlineIds = options.outline?.length ? options.outline.map(() => nextId++) : [];
	const objects: string[] = [
		`1 0 obj\n<< /Type /Catalog /Pages 2 0 R${outlineRootId ? ` /Outlines ${outlineRootId} 0 R` : ""} >>\nendobj`,
		`2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>\nendobj`,
		"3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj",
	];
	for (let i = 0; i < options.pages.length; i += 1) {
		const stream = `BT /F1 12 Tf 72 720 Td (${escapePdfText(options.pages[i] ?? "")}) Tj ET`;
		objects.push(
			`${pageIds[i]} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentIds[i]} 0 R >>\nendobj`,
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
			`${outlineRootId} 0 obj\n<< /Type /Outlines /First ${outlineIds[0]} 0 R /Last ${outlineIds.at(-1)} 0 R /Count ${outlineIds.length} >>\nendobj`,
		);
		for (let i = 0; i < options.outline.length; i += 1) {
			const item = options.outline[i];
			const prev = i > 0 ? ` /Prev ${outlineIds[i - 1]} 0 R` : "";
			const next = i < outlineIds.length - 1 ? ` /Next ${outlineIds[i + 1]} 0 R` : "";
			objects.push(
				`${outlineIds[i]} 0 obj\n<< /Title (${escapePdfText(item?.title ?? "")}) /Parent ${outlineRootId} 0 R${prev}${next} /Dest [${pageIds[item?.pageIndex ?? 0] ?? pageIds[0]} 0 R /Fit] >>\nendobj`,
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

it("resolves pdfjs-dist CJK cmaps and standard fonts assets with POSIX trailing slashes", () => {
	const assets = resolvePdfJsAssets();
	expect(assets).toMatchObject({ cMapPacked: true });
	expect(assets.cMapUrl?.endsWith("/")).toBe(true);
	expect(assets.standardFontDataUrl?.endsWith("/")).toBe(true);
	expect(existsSync(assets.cMapUrl ?? "") && existsSync(assets.standardFontDataUrl ?? "")).toBe(true);
	expect(toPdfFactoryDirUrl("C:\\repo\\pdfjs-dist\\cmaps")).toBe("C:/repo/pdfjs-dist/cmaps/");
	expect(toPdfFactoryDirUrl("C:\\repo\\standard_fonts\\")).toBe("C:/repo/standard_fonts/");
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
	await Promise.all([rm(sourceFile), rm(hardlinked)]);
	expect(await router.invoke("literature.outline", [rec?.id])).toEqual([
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
	const invokeImport = (p: string) => router.invoke("literature.importPaths", [{ paths: [p] }]);
	const noInfoPdf = join(docsDir, "NoMeta Paper.pdf");
	await writeFile(noInfoPdf, buildTestPdf({ pages: ["Hello world content"], includeInfo: false }));
	expect(((await invokeImport(noInfoPdf)) as LiteratureRecord[])[0]?.title).toBe("NoMeta Paper");

	const brokenPdf = join(docsDir, "Broken_Scan.pdf");
	await writeFile(brokenPdf, Buffer.from("%PDF-1.4\n%%%broken-body%%%\n"));
	const degraded = (await invokeImport(brokenPdf)) as LiteratureRecord[];
	expect(degraded[0]).toMatchObject({ title: "Broken_Scan", verification: "pending" });

	const fakePdf = join(docsDir, "not-a-pdf.pdf");
	await writeFile(fakePdf, "plain text content");
	await expect(invokeImport(fakePdf)).rejects.toMatchObject({ code: "PDF_PARSE_FAILED" });
	await expect(invokeImport(join(docsDir, "missing.pdf"))).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });

	const linkPath = join(docsDir, "sym.pdf");
	await symlink(noInfoPdf, linkPath);
	await expect(invokeImport(linkPath)).rejects.toMatchObject({ code: "INVALID_PATH" });

	const secretPdf = join(agentDir, "secret.pdf");
	await writeFile(secretPdf, buildTestPdf({ pages: ["secret"] }));
	await expect(invokeImport(secretPdf)).rejects.toMatchObject({ code: "PRIVATE_PATH" });
	await expect(invokeImport(join(agentDir, "does-not-exist.pdf"))).rejects.toMatchObject({
		code: "PRIVATE_PATH",
	});

	expect(await router.invoke("literature.outline", [degraded[0]?.id])).toEqual([]);
	expect(await router.invoke("literature.searchInPaper", [degraded[0]?.id, "Broken_Scan"])).toMatchObject([
		{ page: 1, matchCount: 1 },
	]);
	await expect(router.invoke("literature.previewUrl", [degraded[0]?.id, 1])).rejects.toMatchObject({
		code: "PDF_PARSE_FAILED",
	});

	if (process.getuid?.() !== 0) {
		const locked = join(docsDir, "locked.pdf");
		await writeFile(locked, buildTestPdf({ pages: ["locked"] }));
		await chmod(locked, 0o000);
		onTestFinished(() => chmod(locked, 0o600).catch(() => undefined));
		await expect(invokeImport(locked)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
	}
	const timedOut = await withTimeout(
		new Promise<string[]>((resolve) => setTimeout(() => resolve(["late"]), 200)),
		10,
		[],
	);
	expect(timedOut).toEqual([]);
});

it("powers full-text askAboutPaper with multi-turn history & page citations, plus translateSelection terms", async () => {
	const { docsDir, translateMock, router } = await createFixture();
	const rec = await importSamplePaper(docsDir, router);

	expect(await router.invoke("literature.translateSelection", ["pseudo-bulk DESeq2", "zh"])).toEqual({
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
	])) as { citations: Array<{ page?: number; label: string; snippet?: string }> };
	const askText = translateMock.mock.calls.at(-1)?.[0]?.text ?? "";
	expect(askText).toContain("[p.2]");
	expect(askText).toContain("DESeq2");
	expect(askText).toContain("主要研究原代神经元");
	expect(asked.citations[0]).toMatchObject({ page: 2, label: "p.2" });
	expect(asked.citations[0]?.snippet).toContain("DESeq2");
});

it("supports update, reverify applySuggested, generateSummary, and remove with managed file cleanup", async () => {
	const { agentDir, docsDir, ctx, router } = await createFixture();
	const rec = await importSamplePaper(docsDir, router);
	const summarized = (await router.invoke("literature.generateSummary", [rec.id])) as LiteratureRecord;
	expect(summarized.abstractEn).toContain("English bilingual summary");
	expect(summarized.abstractZh).toContain("信噪比");

	const patch = { category: "Neuroscience", lastPage: 2, verification: "verified", year: 2025 } as const;
	const updated = (await router.invoke("literature.update", [rec.id, patch])) as LiteratureRecord;
	expect(updated).toMatchObject(patch);

	const conflicted = applyVerificationHit(
		updated,
		{ ...updated, title: "CRISPR Neuron Atlas (Verified)", journal: "Nature Neuroscience" },
		"genomics",
	);
	expect(conflicted.verification).toBe("conflict");
	await writeFile(join(agentDir, "drone", "nsh", "literature.json"), JSON.stringify([conflicted], null, 2));
	expect(await router.invoke("literature.reverify", [rec.id, { applySuggested: true }])).toMatchObject({
		verification: "verified",
		title: "CRISPR Neuron Atlas (Verified)",
		journal: "Nature Neuroscience",
	});

	const cache = pageCachePath(ctx, rec.sha256 ?? "");
	expect(existsSync(rec.managedPath ?? "") && existsSync(cache)).toBe(true);
	expect(await router.invoke("literature.remove", [rec.id])).toEqual({ removed: true, id: rec.id });
	expect(existsSync(rec.managedPath ?? "") || existsSync(cache)).toBe(false);
});

it("saves and appends excerpts to bound Vault while rejecting unbound vaults and symlink escapes", async () => {
	const { root, docsDir, router } = await createFixture();
	const rec = await importSamplePaper(docsDir, router);
	const save = (payload: Record<string, unknown>) =>
		router.invoke("literature.saveExcerptToVault", [rec.id, payload]);

	await expect(save({ quote: "DESeq2 with 3 replicates", page: 2 })).rejects.toMatchObject({
		code: "VAULT_NOT_BOUND",
	});
	const vaultDir = join(root, "vault");
	await mkdir(vaultDir, { recursive: true });
	await router.invoke("knowledge.bindVault", [{ name: "Lab Notes", path: vaultDir }]);
	const saved = (await save({
		quote: "DESeq2 with 3 replicates",
		translation: "使用 3 次重复的 DESeq2 差异表达分析",
		qaSummary: "方法稳健。",
		page: 2,
		tags: ["crispr"],
	})) as { path: string; title: string };
	expect(saved.path).toBe("Literature/CRISPR Neuron Atlas.md");
	const md1 = await readFile(join(vaultDir, saved.path), "utf8");
	for (const snippet of [
		'title: "CRISPR Neuron Atlas"',
		"## Excerpt (p.2)",
		"## Translation",
		"## Q&A Summary",
	])
		expect(md1).toContain(snippet);

	await save({ quote: "CRISPR screening", page: 1 });
	expect(await readFile(join(vaultDir, saved.path), "utf8")).toContain("## Excerpt (p.1)");

	const outsideDir = await mkdtemp(join(tmpdir(), "lit-outside-"));
	onTestFinished(() => rm(outsideDir, { recursive: true, force: true }));
	const symVault = join(root, "sym-vault");
	await mkdir(symVault, { recursive: true });
	await symlink(outsideDir, join(symVault, "Literature"));
	await router.invoke("knowledge.bindVault", [{ name: "Sym", path: symVault }]);
	await expect(save({ quote: "escape", page: 1 })).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });

	const internalVault = join(root, "internal-sym-vault");
	await mkdir(join(internalVault, "Literature"), { recursive: true });
	const protectedNote = join(internalVault, "Important.md");
	await writeFile(protectedNote, "# Protected\n", "utf8");
	await symlink(protectedNote, join(internalVault, "Literature", "CRISPR Neuron Atlas.md"));
	await router.invoke("knowledge.bindVault", [{ name: "InternalSym", path: internalVault }]);
	await expect(save({ quote: "overwrite", page: 1 })).rejects.toMatchObject({ code: "INVALID_PATH" });
	expect(await readFile(protectedNote, "utf8")).toBe("# Protected\n");

	expect(sanitizeFileSlug("CON")).toBe("note-CON");
	expect(sanitizeFileSlug("..paper..")).toBe("paper");
	expect(toPosixPath("Literature\\CRISPR Neuron Atlas.md")).toBe("Literature/CRISPR Neuron Atlas.md");
	await router.invoke("knowledge.bindVault", [{ name: "Lab Notes", path: vaultDir }]);
	expect(await save({ title: "Clean Heading\n## Injected", quote: "Safe quote", page: 1 })).toEqual({
		title: "Clean Heading ## Injected",
		path: "Literature/Clean Heading ## Injected.md",
	});
});

it("preserves user question in long multi-turn ask contexts and guards ref-counted managed cleanup", async () => {
	const { agentDir, docsDir, ctx, router } = await createFixture();
	const rec = await importSamplePaper(docsDir, router);
	const longHistory = Array.from({ length: 12 }, (_, idx) => ({
		role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
		text: `Turn ${idx}: ${"x".repeat(220)}`,
	}));
	const question = "What exact sample size and FDR threshold were reported?";
	const built = await buildAskContext(ctx, { ...rec, abstractEn: "A".repeat(700) }, question, {
		page: 2,
		passage: "P".repeat(600),
		history: longHistory,
	});
	expect(built.prompt.length).toBeLessThanOrEqual(3950);
	expect(built.prompt).toContain(`Question: ${question}`);

	const listPath = join(agentDir, "drone", "nsh", "literature.json");
	const dup: LiteratureRecord = { ...rec, id: "dup-id", sha256: (rec.sha256 ?? "").toUpperCase() };
	await writeFile(listPath, JSON.stringify([rec, dup], null, 2));
	await router.invoke("literature.remove", [dup.id]);
	expect(existsSync(rec.managedPath ?? "")).toBe(true);
	await router.invoke("literature.remove", [rec.id]);
	expect(existsSync(rec.managedPath ?? "")).toBe(false);
});
