import { existsSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createNshRouter } from "../router";
import type { LiteratureRecord, NshHostContext } from "../types";
import {
	applyVerificationHit,
	assertNotProtectedSystemPath,
	expandHomePath,
	withTimeout,
} from "./import-pdf";
import {
	literatureFilesDir,
	managedPdfPath,
	pageCachePath,
	removeManagedFiles,
	resolvePdfJsAssets,
	toPdfFactoryDirUrl,
} from "./literature-pdf";
import { buildAskContext } from "./literature-text";
import { sanitizeFileSlug, toPosixPath } from "./literature-vault";

const esc = (s: string) => s.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");

function buildTestPdf(opts: {
	pages: string[];
	title?: string;
	author?: string;
	includeInfo?: boolean;
	outline?: Array<{ title: string; pageIndex: number }>;
}): Buffer {
	const [pIds, cIds] = [opts.pages.map((_, i) => 4 + i * 2), opts.pages.map((_, i) => 5 + i * 2)];
	let nextId = 4 + opts.pages.length * 2;
	const infoId = opts.includeInfo !== false && (opts.title || opts.author) ? nextId++ : null;
	const outRoot = opts.outline?.length ? nextId++ : null;
	const outIds = opts.outline?.length ? opts.outline.map(() => nextId++) : [];
	const objs: string[] = [
		`1 0 obj\n<< /Type /Catalog /Pages 2 0 R${outRoot ? ` /Outlines ${outRoot} 0 R` : ""} >>\nendobj`,
		`2 0 obj\n<< /Type /Pages /Kids [${pIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pIds.length} >>\nendobj`,
		"3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj",
	];
	opts.pages.forEach((p, i) => {
		const s = `BT /F1 12 Tf 72 720 Td (${esc(p)}) Tj ET`;
		objs.push(
			`${pIds[i]} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${cIds[i]} 0 R >>\nendobj`,
			`${cIds[i]} 0 obj\n<< /Length ${Buffer.byteLength(s, "utf8")} >>\nstream\n${s}\nendstream\nendobj`,
		);
	});
	if (infoId)
		objs.push(
			`${infoId} 0 obj\n<< ${[opts.title ? `/Title (${esc(opts.title)})` : "", opts.author ? `/Author (${esc(opts.author)})` : "", "/CreationDate (D:20250115120000Z)"].filter(Boolean).join(" ")} >>\nendobj`,
		);
	if (outRoot && opts.outline?.length) {
		objs.push(
			`${outRoot} 0 obj\n<< /Type /Outlines /First ${outIds[0]} 0 R /Last ${outIds.at(-1)} 0 R /Count ${outIds.length} >>\nendobj`,
			...opts.outline.map(
				(item, i) =>
					`${outIds[i]} 0 obj\n<< /Title (${esc(item.title)}) /Parent ${outRoot} 0 R${i > 0 ? ` /Prev ${outIds[i - 1]} 0 R` : ""}${i < outIds.length - 1 ? ` /Next ${outIds[i + 1]} 0 R` : ""} /Dest [${pIds[item.pageIndex] ?? pIds[0]} 0 R /Fit] >>\nendobj`,
			),
		);
	}
	let pos = 9;
	const offs = objs.map((obj) => {
		const cur = pos;
		pos += Buffer.byteLength(obj, "utf8") + 1;
		return `${String(cur).padStart(10, "0")} 00000 n \n`;
	});
	return Buffer.from(
		`%PDF-1.4\n${objs.join("\n")}\nxref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R${infoId ? ` /Info ${infoId} 0 R` : ""} >>\nstartxref\n${pos}\n%%EOF\n`,
		"utf8",
	);
}

async function createFixture() {
	const root = await mkdtemp(join(tmpdir(), "lit-host-"));
	const [agentDir, docsDir] = [join(root, "agent"), join(root, "docs")];
	await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(docsDir, { recursive: true })]);
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const translateMock = vi.fn(
		async (i: { title?: string; text: string; targetLanguage?: string; mode: string }) => ({
			translation:
				i.mode === "translate"
					? "单细胞 RNA 测序伪批量分析"
					: i.targetLanguage === "en"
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

async function importSamplePaper(docsDir: string, router: ReturnType<typeof createNshRouter>) {
	const pdfPath = join(docsDir, "genomics.pdf");
	const pages = [
		"Introduction. CRISPR screening in primary neurons.",
		"Methods. Differential expression used DESeq2 with 3 replicates per condition.",
	];
	await writeFile(pdfPath, buildTestPdf({ pages, title: "CRISPR Neuron Atlas", author: "Bob Chen" }));
	const [rec] = (await router.invoke("literature.importPaths", [{ paths: [pdfPath] }])) as LiteratureRecord[];
	if (!rec) throw Error("Expected imported record");
	return rec;
}
it("resolves pdfjs-dist CJK cmaps and standard fonts assets with POSIX trailing slashes", () => {
	const assets = resolvePdfJsAssets();
	expect(assets).toMatchObject({ cMapPacked: true });
	expect(assets.cMapUrl?.endsWith("/") && assets.standardFontDataUrl?.endsWith("/")).toBe(true);
	expect(existsSync(assets.cMapUrl ?? "") && existsSync(assets.standardFontDataUrl ?? "")).toBe(true);
	expect([
		toPdfFactoryDirUrl("C:\\repo\\pdfjs-dist\\cmaps"),
		toPdfFactoryDirUrl("C:\\repo\\standard_fonts\\\\"),
	]).toEqual(["C:/repo/pdfjs-dist/cmaps/", "C:/repo/standard_fonts/"]);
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
		outline: ["Abstract", "Methods", "Results"].map((title, pageIndex) => ({ title, pageIndex })),
	});
	const fileName = "Manuscript_MER_中文嵌图版_yiyuan 润色.pdf";
	const [sourceFile, hardlinked] = [join(docsDir, fileName), join(docsDir, "synced-copy.pdf")];
	await writeFile(sourceFile, pdfBytes);
	await link(sourceFile, hardlinked);
	vi.stubEnv("HOME", root);
	onTestFinished(() => void vi.unstubAllEnvs());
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
	expect(await router.invoke("literature.outline", [rec?.id])).toEqual(
		["Abstract", "Methods", "Results"].map((title, i) => ({ title, page: i + 1, level: 1 })),
	);
	expect(await router.invoke("literature.searchInPaper", [rec?.id, "pseudo-bulk"])).toMatchObject([
		{ page: 2, matchCount: 1, snippet: expect.stringContaining("pseudo-bulk") },
	]);
	expect(existsSync(pageCachePath(ctx, rec?.sha256 ?? ""))).toBe(true);
});
it("handles missing info dict, malformed PDF fallback, and distinct import error codes", async () => {
	const { docsDir, router } = await createFixture();
	const invokeImport = (p: string) => router.invoke("literature.importPaths", [{ paths: [p] }]);
	const [noInfoPdf, brokenPdf] = [join(docsDir, "NoMeta Paper.pdf"), join(docsDir, "Broken_Scan.pdf")];
	await Promise.all([
		writeFile(noInfoPdf, buildTestPdf({ pages: ["Hello world content"], includeInfo: false })),
		writeFile(brokenPdf, Buffer.from("%PDF-1.4\n%%%broken-body%%%\n")),
	]);
	expect(((await invokeImport(noInfoPdf)) as LiteratureRecord[])[0]?.title).toBe("NoMeta Paper");
	const degraded = (await invokeImport(brokenPdf)) as LiteratureRecord[];
	expect(degraded[0]).toMatchObject({ title: "Broken_Scan", verification: "pending" });
	expect(await router.invoke("literature.outline", [degraded[0]?.id])).toEqual([]);
	expect(await router.invoke("literature.searchInPaper", [degraded[0]?.id, "Broken_Scan"])).toMatchObject([
		{ page: 1, matchCount: 1 },
	]);
	await expect(router.invoke("literature.previewUrl", [degraded[0]?.id, 1])).rejects.toMatchObject({
		code: "PDF_PARSE_FAILED",
	});
	const [fakePdf, hugePdf] = [join(docsDir, "not-a-pdf.pdf"), join(docsDir, "huge.pdf")];
	await Promise.all([writeFile(fakePdf, "plain text content"), writeFile(hugePdf, "%PDF-1.4\n")]);
	await truncate(hugePdf, 129 * 1024 * 1024);
	await expect(invokeImport(fakePdf)).rejects.toMatchObject({ code: "PDF_PARSE_FAILED" });
	await expect(invokeImport(join(docsDir, "missing.pdf"))).rejects.toMatchObject({ code: "FILE_NOT_FOUND" });
	await expect(invokeImport(hugePdf)).rejects.toMatchObject({ code: "IMPORT_FILE_TOO_LARGE" });
	if (process.platform !== "win32" && process.getuid?.() !== 0) {
		const locked = join(docsDir, "locked.pdf");
		await writeFile(locked, buildTestPdf({ pages: ["locked"] }));
		await chmod(locked, 0o000);
		onTestFinished(() => chmod(locked, 0o600).catch(() => undefined));
		await expect(invokeImport(locked)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
	}
	const timedOut = await withTimeout(
		new Promise<string[]>((r) => setTimeout(() => r(["late"]), 200)),
		10,
		[],
	);
	expect(timedOut).toEqual([]);
});
it("eliminates importPaths existence oracles, blocks protected paths/file URLs, and expands USERPROFILE", async () => {
	const { root, agentDir, docsDir, router } = await createFixture();
	const invokeImport = (p: string) => router.invoke("literature.importPaths", [{ paths: [p] }]);
	const secretPdf = join(agentDir, "secret.pdf");
	await writeFile(secretPdf, buildTestPdf({ pages: ["secret"] }));
	await symlink(secretPdf, join(docsDir, "sym-existing.pdf"));
	await symlink(join(agentDir, "never-created.pdf"), join(docsDir, "sym-missing.pdf"));
	await symlink(agentDir, join(docsDir, "sym-agent"));
	const invalidPaths = [
		join(docsDir, "sym-existing.pdf"),
		join(docsDir, "sym-missing.pdf"),
		"file:///tmp/paper.pdf",
		"./relative.pdf",
		`${docsDir}/bad\0name.pdf`,
	];
	for (const p of invalidPaths) await expect(invokeImport(p)).rejects.toMatchObject({ code: "INVALID_PATH" });
	const privatePaths = [
		secretPdf,
		join(agentDir, "does-not-exist.pdf"),
		join(docsDir, "sym-agent", "secret.pdf"),
		join(docsDir, "sym-agent", "never-created.pdf"),
		"/etc",
		"/etc/does-not-exist.pdf",
	];
	for (const p of privatePaths) await expect(invokeImport(p)).rejects.toMatchObject({ code: "PRIVATE_PATH" });
	expect(() => assertNotProtectedSystemPath("C:\\Windows\\System32\\a.pdf")).toThrow("System paths");
	expect(() => assertNotProtectedSystemPath("\\\\?\\C:\\a.pdf")).toThrow("System paths");
	vi.stubEnv("HOME", "");
	vi.stubEnv("USERPROFILE", root);
	onTestFinished(() => void vi.unstubAllEnvs());
	expect(expandHomePath("~\\docs\\paper.pdf")).toBe(join(root, "docs\\paper.pdf"));
});
it("powers askAboutPaper, translateSelection, update, reverify, summary, and managed cleanup", async () => {
	const { agentDir, docsDir, ctx, translateMock, router } = await createFixture();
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
	for (const s of ["[p.2]", "DESeq2", "主要研究原代神经元"]) expect(askText).toContain(s);
	expect(asked.citations[0]).toMatchObject({
		page: 2,
		label: "p.2",
		snippet: expect.stringContaining("DESeq2"),
	});
	const summarized = (await router.invoke("literature.generateSummary", [rec.id])) as LiteratureRecord;
	expect(summarized).toMatchObject({
		abstractEn: expect.stringContaining("English bilingual summary"),
		abstractZh: expect.stringContaining("信噪比"),
	});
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
it("saves/appends excerpts to Vault and blocks Windows reserved names & payload injection", async () => {
	const { root, docsDir, router } = await createFixture();
	const rec = await importSamplePaper(docsDir, router);
	const save = (payload: Record<string, unknown>) =>
		router.invoke("literature.saveExcerptToVault", [rec.id, payload]);
	await expect(save({ quote: "DESeq2", page: 2 })).rejects.toMatchObject({ code: "VAULT_NOT_BOUND" });
	const vaultDir = join(root, "vault");
	await mkdir(vaultDir, { recursive: true });
	await router.invoke("knowledge.bindVault", [{ name: "Lab Notes", path: vaultDir }]);
	const saved = (await save({
		quote: "DESeq2 with 3 replicates",
		translation: "使用 3 次重复的 DESeq2",
		qaSummary: "方法稳健。",
		page: 2,
		tags: ["crispr"],
	})) as { path: string; title: string };
	expect(saved.path).toBe("Literature/CRISPR Neuron Atlas.md");
	const md1 = await readFile(join(vaultDir, saved.path), "utf8");
	for (const s of ['title: "CRISPR Neuron Atlas"', "## Excerpt (p.2)", "## Translation", "## Q&A Summary"])
		expect(md1).toContain(s);
	await save({ quote: "CRISPR screening", page: 1 });
	expect(await readFile(join(vaultDir, saved.path), "utf8")).toContain("## Excerpt (p.1)");
	expect(toPosixPath("Literature\\CRISPR Neuron Atlas.md")).toBe("Literature/CRISPR Neuron Atlas.md");
	for (const r of ["CON", "CON.md", "NUL .md", "COM1.paper", "LPT9.txt", "aux.foo.bar"])
		expect(sanitizeFileSlug(r)).toBe(`note-${r}`);
	expect([sanitizeFileSlug("..paper.."), sanitizeFileSlug("CONCEPT"), sanitizeFileSlug("AUXILIARY")]).toEqual(
		["paper", "CONCEPT", "AUXILIARY"],
	);
	expect(await save({ title: "Clean Heading\n## Injected", quote: "Safe quote", page: 1 })).toEqual({
		title: "Clean Heading ## Injected",
		path: "Literature/Clean Heading ## Injected.md",
	});
	const uni = (await save({
		title: "Line1\rLine2\u2028Line3",
		quote: "Body",
		tags: ["ok\nbreak", 123],
		page: 1,
	})) as {
		path: string;
		title: string;
	};
	expect(uni.title).toBe("Line1 Line2 Line3");
	const note = await readFile(join(vaultDir, uni.path), "utf8");
	expect(note).toContain('title: "Line1 Line2 Line3"');
	expect(note).toContain('"ok break"');
});
it("rejects vault symlink escapes, dangling links, and non-directory intermediate segments", async () => {
	const { root, docsDir, router } = await createFixture();
	const rec = await importSamplePaper(docsDir, router);
	const save = (p: Record<string, unknown>) => router.invoke("literature.saveExcerptToVault", [rec.id, p]);
	const bind = (name: string, path: string) => router.invoke("knowledge.bindVault", [{ name, path }]);
	const outsideDir = await mkdtemp(join(tmpdir(), "lit-outside-"));
	onTestFinished(() => rm(outsideDir, { recursive: true, force: true }));
	const v = (n: string) => join(root, n);
	const [symV, intV, midV, dangV, fileV] = [v("sym"), v("int"), v("mid"), v("dang"), v("file")] as const;
	await Promise.all([symV, intV, midV, dangV, fileV].map((d) => mkdir(d, { recursive: true })));
	await symlink(outsideDir, join(symV, "Literature"));
	await bind("Sym", symV);
	await expect(save({ quote: "escape", page: 1 })).rejects.toMatchObject({ code: "PATH_OUTSIDE_WORKSPACE" });
	await mkdir(join(intV, "Literature"), { recursive: true });
	const protectedNote = join(intV, "Important.md");
	await writeFile(protectedNote, "# Protected\n", "utf8");
	await symlink(protectedNote, join(intV, "Literature", "CRISPR Neuron Atlas.md"));
	await bind("Int", intV);
	await expect(save({ quote: "overwrite", page: 1 })).rejects.toMatchObject({ code: "INVALID_PATH" });
	expect(await readFile(protectedNote, "utf8")).toBe("# Protected\n");
	const secretFolder = join(midV, "SecretFolder");
	await mkdir(secretFolder, { recursive: true });
	await Promise.all([
		symlink(secretFolder, join(midV, "Literature")),
		symlink(join(root, "missing-dir"), join(dangV, "Literature")),
		writeFile(join(fileV, "Literature"), "not-a-dir", "utf8"),
	]);
	for (const [name, dir] of [
		["Mid", midV],
		["Dang", dangV],
		["File", fileV],
	] as const) {
		await bind(name, dir);
		await expect(save({ quote: name, page: 1 })).rejects.toMatchObject({ code: "INVALID_PATH" });
	}
	expect(existsSync(join(secretFolder, "CRISPR Neuron Atlas.md"))).toBe(false);
});
it("preserves user question in long ask contexts and guards concurrent/tampered managed cleanup", async () => {
	const { agentDir, docsDir, ctx, router } = await createFixture();
	const rec = await importSamplePaper(docsDir, router);
	const question = "What exact sample size and FDR threshold were reported?";
	const built = await buildAskContext(ctx, { ...rec, abstractEn: "A".repeat(700) }, question, {
		page: 2,
		passage: "P".repeat(600),
		history: Array.from({ length: 12 }, (_, idx) => ({
			role: (idx % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
			text: `Turn ${idx}: ${"x".repeat(220)}`,
		})),
	});
	expect(built.prompt.length).toBeLessThanOrEqual(3950);
	expect(built.prompt).toContain(`Question: ${question}`);
	const innocent = join(docsDir, "do-not-delete.txt");
	const listPath = join(agentDir, "drone", "nsh", "literature.json");
	const tampered: LiteratureRecord = { ...rec, managedPath: innocent };
	const dup: LiteratureRecord = { ...rec, id: "dup-id", sha256: (rec.sha256 ?? "").toUpperCase() };
	await Promise.all([
		writeFile(innocent, "keep-me", "utf8"),
		writeFile(listPath, JSON.stringify([tampered, dup], null, 2)),
	]);
	const [r1, r2] = await Promise.allSettled([
		router.invoke("literature.remove", [dup.id]),
		router.invoke("literature.remove", [dup.id]),
	]);
	expect([r1.status, r2.status].sort()).toEqual(["fulfilled", "rejected"]);
	expect(existsSync(rec.managedPath ?? "")).toBe(true);
	await router.invoke("literature.remove", [tampered.id]);
	expect([existsSync(innocent), existsSync(rec.managedPath ?? "")]).toEqual([true, false]);
	const filesDir = literatureFilesDir(ctx);
	await rm(filesDir, { recursive: true, force: true });
	await symlink(docsDir, filesDir);
	await expect(removeManagedFiles(ctx, rec.sha256 ?? "")).rejects.toMatchObject({ code: "INVALID_PATH" });
});
