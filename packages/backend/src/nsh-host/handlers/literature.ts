import { createHash } from "node:crypto";
import { basename, extname } from "node:path";
import { isReadonlyEntry, readBundledExtensions } from "../../extensions/bundled";
import { openExtensionReadHost } from "../../session-engine/extension-read-host";
import { disabledExtensions } from "../extension-state";
import { privateState } from "../state";
import {
	type InstitutionLoginStatus,
	type LiteratureAskOptions,
	type LiteratureRecord,
	type LiteratureUpdatePatch,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
} from "../types";
import { applyVerificationHit, importPdfs, previewPage, withTimeout } from "./import-pdf";
import {
	createPaperAnnotation,
	deletePaperAnnotation,
	listPaperAnnotations,
	removePaperAnnotations,
	savePaperAnnotation,
	updatePaperAnnotation,
} from "./literature-annotations";
import { normalizeDoi, prioritizeExactDoi, sanitizeCustomTerms } from "./literature-helpers";
import { getPdfPageMetrics, removeManagedFiles, resolveRecordSha } from "./literature-pdf";
import {
	buildAskContext,
	extractCitations,
	extractOutline,
	extractPdfPages,
	searchInPaper,
} from "./literature-text";
import {
	cleanLiteratureAbstract,
	cleanLiteratureRecord,
	cleanLiteratureTitle,
} from "./literature-text-clean";
import { exportAnnotationsToVault, saveExcerptToVault } from "./literature-vault";

const REVERIFY_TIMEOUT_MS = 8_000;

function paper(hit: unknown): LiteratureRecord {
	if (!hit || typeof hit !== "object") throw Error("Invalid literature result");
	const { title, authors, year, venue, doi, url, openAccessPdf, abstract } = hit as Record<string, unknown>;
	if (typeof title !== "string" || !Array.isArray(authors)) throw Error("Invalid literature metadata");
	const identifier = typeof doi === "string" ? doi : "";
	const link = [openAccessPdf, url].find((v) => typeof v === "string" && v.startsWith("https://"));
	return {
		id: createHash("sha256")
			.update(identifier || title)
			.digest("hex"),
		title: cleanLiteratureTitle(title),
		authors: authors.join(", "),
		journal: typeof venue === "string" ? venue : "",
		year: typeof year === "number" ? year : 0,
		doi: identifier,
		verification: "pending",
		abstractEn: typeof abstract === "string" ? cleanLiteratureAbstract(abstract) : "",
		abstractZh: "",
		previewKind: link && link === openAccessPdf ? "pdf" : "html",
		previewPath: typeof link === "string" ? link : identifier ? `https://doi.org/${identifier}` : "",
	};
}

async function lookup(ctx: NshHostContext, query: string): Promise<LiteratureRecord[]> {
	if ((await disabledExtensions(ctx).read()).includes("pi-research"))
		throw new NshHostError("SERVICE_UNAVAILABLE", "Research extension disabled");
	const pkg = readBundledExtensions(ctx.extensionRoots ?? []).find((p) => p.key === "pi-research");
	const entries = pkg?.entries.filter(isReadonlyEntry);
	if (!entries?.length) throw new NshHostError("SERVICE_UNAVAILABLE", "pi-research is not installed");
	const host = await openExtensionReadHost({
		agentDir: ctx.agentDir,
		cwd: ctx.agentDir,
		extensionPaths: entries,
	});
	try {
		const data = await host.callTool("literature_search", { query, limit: 20 }, ctx.defaultCwd);
		if (!data || typeof data !== "object" || !("hits" in data) || !Array.isArray(data.hits))
			throw Error("Missing literature results");
		return data.hits.map(paper);
	} finally {
		await host.dispose();
	}
}

function sanitizePatch(raw: unknown): LiteratureUpdatePatch {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new NshHostError("INVALID_ARGS", "Update patch must be an object");
	const src = raw as Record<string, unknown>;
	const patch: LiteratureUpdatePatch = {};
	const strFields = ["title", "authors", "journal", "category", "doi", "abstractZh", "abstractEn"] as const;
	for (const key of strFields) {
		if (src[key] === undefined) continue;
		if (typeof src[key] !== "string") throw new NshHostError("INVALID_ARGS", `Invalid ${key}`);
		if (key === "title") patch[key] = cleanLiteratureTitle(src[key]);
		else if (key === "abstractEn" || key === "abstractZh") patch[key] = cleanLiteratureAbstract(src[key]);
		else patch[key] = src[key].trim();
	}
	if (src.year !== undefined) {
		if (typeof src.year !== "number" || !Number.isFinite(src.year))
			throw new NshHostError("INVALID_ARGS", "Invalid year");
		patch.year = Math.trunc(src.year);
	}
	if (src.lastPage !== undefined) {
		if (typeof src.lastPage !== "number" || !Number.isSafeInteger(src.lastPage) || src.lastPage < 1)
			throw new NshHostError("INVALID_ARGS", "Invalid lastPage");
		patch.lastPage = src.lastPage;
	}
	if (src.verification !== undefined) {
		if (src.verification !== "verified" && src.verification !== "pending" && src.verification !== "conflict")
			throw new NshHostError("INVALID_ARGS", "Invalid verification status");
		patch.verification = src.verification;
	}
	return patch;
}

function literatureLibrary(ctx: NshHostContext) {
	const records = privateState<LiteratureRecord[]>(ctx, "literature", () => []);
	const results = new Map<string, LiteratureRecord>();
	async function list(): Promise<LiteratureRecord[]> {
		return (await records.read()).map(cleanLiteratureRecord);
	}
	async function find(id: unknown): Promise<LiteratureRecord> {
		const item = results.get(String(id)) ?? (await records.read()).find((r) => r.id === id);
		if (!item) throw new NshHostError("NOT_FOUND", "Unknown literature record");
		return cleanLiteratureRecord(item);
	}
	async function search(raw: unknown): Promise<LiteratureRecord[]> {
		const query = String(raw ?? "").trim();
		const local = await list();
		if (!query) return local;
		const needle = normalizeDoi(query) ?? query.toLowerCase();
		const matches = local.filter((r) =>
			[r.title, r.authors, r.doi, r.abstractEn, r.abstractZh].some((s) => s.toLowerCase().includes(needle)),
		);
		if (matches.length) return prioritizeExactDoi(matches, query);
		const hits = prioritizeExactDoi((await lookup(ctx, query)).map(cleanLiteratureRecord), query);
		for (const entry of hits) results.set(entry.id, entry);
		for (const id of results.keys()) {
			if (results.size <= 256) break;
			results.delete(id);
		}
		return hits;
	}
	const status = async (): Promise<InstitutionLoginStatus> => ({ loggedIn: false });
	async function replaceRecord(
		id: string,
		updater: (cur: LiteratureRecord) => LiteratureRecord,
	): Promise<LiteratureRecord> {
		let updated: LiteratureRecord | undefined;
		await records.update((rows) =>
			rows.map((row) => {
				if (row.id !== id) return row;
				updated = updater(row);
				return updated;
			}),
		);
		if (!updated) throw new NshHostError("NOT_FOUND", "Unknown literature record");
		return updated;
	}
	return { records, results, list, search, find, status, replaceRecord };
}

type Library = ReturnType<typeof literatureLibrary>;

function mutateHandlers(ctx: NshHostContext, lib: Library): Record<string, RpcHandler> {
	return {
		"literature.importPaths": async (raw) => {
			const imported = await importPdfs(ctx, raw, (doi) => lookup(ctx, doi));
			const ids = new Set(imported.map((e) => e.id));
			await lib.records.update((rows) => [...imported, ...rows.filter((r) => !ids.has(r.id))]);
			return imported;
		},
		"literature.importRecord": async (raw) => {
			const { queryOrDoi, category } = raw as { queryOrDoi: string; category?: string };
			const query = queryOrDoi.trim();
			if (!query) throw new NshHostError("INVALID_ARGS", "Missing query");
			const hits = await lib.search(query);
			const targetDoi = normalizeDoi(query);
			const hit = targetDoi ? hits.find((h) => normalizeDoi(h.doi) === targetDoi) : hits[0];
			if (!hit) throw new NshHostError("NOT_FOUND", "No matching paper");
			const entry = { ...hit, category: category ?? hit.category };
			await lib.records.update((rows) => [entry, ...rows.filter((r) => r.id !== entry.id)]);
			lib.results.delete(entry.id);
			return entry;
		},
		"literature.update": async (id, rawPatch) => {
			const patch = sanitizePatch(rawPatch);
			return lib.replaceRecord(String(id), (cur) => ({
				...cur,
				...patch,
				...(patch.verification && patch.verification !== "conflict" ? { suggestedMetadata: undefined } : {}),
			}));
		},
		"literature.remove": async (id) => {
			const targetId = String(id);
			let existing: LiteratureRecord | undefined;
			const remaining = await lib.records.update((rows) => {
				existing = rows.find((r) => r.id === targetId);
				if (!existing) throw new NshHostError("NOT_FOUND", "Unknown literature record");
				return rows.filter((r) => r.id !== targetId);
			});
			lib.results.delete(targetId);
			const sha = existing ? resolveRecordSha(existing) : null;
			const stillReferenced = sha ? remaining.some((r) => resolveRecordSha(r) === sha) : false;
			let shaUnreferenced = false;
			if (!stillReferenced && sha) {
				const latest = await lib.records.read();
				shaUnreferenced = !latest.some((r) => resolveRecordSha(r) === sha);
				if (shaUnreferenced) {
					await removeManagedFiles(ctx, sha);
				}
			}
			await removePaperAnnotations(ctx, targetId);
			if (shaUnreferenced && sha && sha !== targetId.toLowerCase()) await removePaperAnnotations(ctx, sha);
			return { removed: true, id: targetId };
		},
	};
}

function verifyAndSummaryHandlers(ctx: NshHostContext, lib: Library): Record<string, RpcHandler> {
	return {
		"literature.reverify": async (id, rawOptions) => {
			const target = await lib.find(id);
			const opts = (rawOptions && typeof rawOptions === "object" ? rawOptions : {}) as {
				applySuggested?: boolean;
			};
			if (opts.applySuggested && target.suggestedMetadata) {
				const s = target.suggestedMetadata;
				return lib.replaceRecord(target.id, (cur) => ({
					...cur,
					title: s.title || cur.title,
					authors: s.authors ?? cur.authors,
					journal: s.journal ?? cur.journal,
					year: s.year ?? cur.year,
					doi: s.doi ?? cur.doi,
					abstractEn: s.abstractEn || cur.abstractEn,
					abstractZh: s.abstractZh || cur.abstractZh,
					verification: "verified",
					suggestedMetadata: undefined,
				}));
			}
			const query = target.doi.trim() || target.title.trim();
			if (!query) throw new NshHostError("INVALID_ARGS", "Paper has no DOI or title to verify");
			const hits = await withTimeout(lookup(ctx, query), REVERIFY_TIMEOUT_MS, []);
			const exact = target.doi ? hits.find((h) => h.doi.toLowerCase() === target.doi.toLowerCase()) : hits[0];
			if (!exact) return target;
			const stem = target.sourcePath ? basename(target.sourcePath, extname(target.sourcePath)) : "";
			return lib.replaceRecord(target.id, (cur) => applyVerificationHit(cur, exact, stem));
		},
		"literature.generateSummary": async (id) => {
			const target = await lib.find(id);
			const translator = ctx.backend.translateLiteratureSelection;
			if (!translator) throw new NshHostError("SERVICE_UNAVAILABLE", "No summary provider");
			let sourceText = [target.abstractEn, target.abstractZh].filter(Boolean).join("\n");
			if (!sourceText && target.previewKind === "pdf") {
				try {
					const { pages } = await extractPdfPages(ctx, target);
					sourceText = pages.slice(0, 3).join("\n\n").slice(0, 3200);
				} catch (err) {
					if (err instanceof NshHostError) throw err;
					throw new NshHostError("PDF_PARSE_FAILED", "Unable to extract text from PDF");
				}
			}
			if (!sourceText.trim()) throw new NshHostError("INVALID_ARGS", "No paper text available to summarize");
			const [enRes, zhRes] = await Promise.all([
				translator({
					title: target.title,
					text: `Summarize this paper concisely in 3-5 sentences:\n${sourceText}`,
					targetLanguage: "en",
					mode: "explain",
				}),
				translator({
					title: target.title,
					text: `请用 3-5 句简明学术中文总结这篇论文的核心研究问题、方法与结论：\n${sourceText}`,
					targetLanguage: "zh",
					mode: "explain",
				}),
			]);
			return lib.replaceRecord(target.id, (cur) => ({
				...cur,
				abstractEn: enRes.translation.trim() || cur.abstractEn,
				abstractZh: zhRes.translation.trim() || cur.abstractZh,
			}));
		},
	};
}

function aiAndVaultHandlers(ctx: NshHostContext, lib: Library): Record<string, RpcHandler> {
	return {
		"literature.saveExcerptToVault": async (id, payload) =>
			saveExcerptToVault(ctx, await lib.find(id), payload),
		"literature.translateSelection": async (text, targetLanguage, rawOptions) => {
			if (typeof text !== "string" || !text.trim() || (targetLanguage !== "en" && targetLanguage !== "zh"))
				throw new NshHostError("INVALID_ARGS", "Invalid selection");
			const glossary = sanitizeCustomTerms(rawOptions);
			const promptText = glossary.length
				? `${text}\n\nPreferred terminology (follow strictly):\n${glossary.map(([t, tr]) => (tr ? `- ${t} => ${tr}` : `- ${t}`)).join("\n")}`
				: text;
			const result = await ctx.backend.translateLiteratureSelection?.({
				text: promptText,
				targetLanguage,
				mode: "translate",
			});
			if (!result) throw new NshHostError("SERVICE_UNAVAILABLE", "No translation provider");
			return {
				translated: result.translation,
				translatedText: result.translation,
				terms: result.terms,
				model: result.modelUsed,
			};
		},
		"literature.askAboutPaper": async (id, question, rawOptions) => {
			const p = await lib.find(id);
			if (typeof question !== "string" || !question.trim())
				throw new NshHostError("INVALID_ARGS", "Missing question");
			const options = (rawOptions && typeof rawOptions === "object" ? rawOptions : undefined) as
				| LiteratureAskOptions
				| undefined;
			const { prompt, selectedPages } = await buildAskContext(ctx, p, question, options);
			const result = await ctx.backend.translateLiteratureSelection?.({
				title: p.title,
				text: prompt,
				targetLanguage: "zh",
				mode: "explain",
			});
			if (!result) throw new NshHostError("SERVICE_UNAVAILABLE", "No explanation provider");
			return {
				answer: result.translation,
				citations: extractCitations(result.translation, p, selectedPages),
				model: result.modelUsed,
			};
		},
	};
}

export function createLiteratureHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const lib = literatureLibrary(ctx);
	return {
		"literature.list": lib.list,
		"literature.search": lib.search,
		"literature.inspect": lib.find,
		"literature.previewUrl": async (id, page, options) => {
			const record = await lib.find(id);
			return page === undefined ? record.previewPath : previewPage(ctx, record, page, options);
		},
		"literature.pageMetrics": async (id) => getPdfPageMetrics(ctx, await lib.find(id)),
		"literature.outline": async (id) => extractOutline(ctx, await lib.find(id)),
		"literature.searchInPaper": async (id, query) => searchInPaper(ctx, await lib.find(id), query),
		"literature.annotations.list": async (paperId) => listPaperAnnotations(ctx, paperId),
		"literature.annotations.create": async (paperId, input) => createPaperAnnotation(ctx, paperId, input),
		"literature.annotations.update": async (paperId, annotationId, patch) =>
			updatePaperAnnotation(ctx, paperId, annotationId, patch),
		"literature.annotations.delete": async (paperId, annotationId) =>
			deletePaperAnnotation(ctx, paperId, annotationId),
		"literature.annotations.exportToVault": async (id, options) => {
			const paper = await lib.find(id);
			return exportAnnotationsToVault(ctx, paper, await listPaperAnnotations(ctx, paper.id), options);
		},
		"literature.listAnnotations": async (paperId) => listPaperAnnotations(ctx, paperId),
		"literature.saveAnnotation": async (paperId, input) => savePaperAnnotation(ctx, paperId, input),
		"literature.deleteAnnotation": async (paperId, annotationId) =>
			deletePaperAnnotation(ctx, paperId, annotationId),
		...mutateHandlers(ctx, lib),
		...verifyAndSummaryHandlers(ctx, lib),
		...aiAndVaultHandlers(ctx, lib),
		"literature.institutionStatus": lib.status,
		"literature.toggleInstitutionLogin": async (name) => {
			if ((await lib.status()).loggedIn) return lib.status();
			if (ctx.callHost) await ctx.callHost("os.institutionLogin", [name]);
			else throw new NshHostError("HOST_UNAVAILABLE", "Institution login requires a shell");
			return lib.status();
		},
	};
}
