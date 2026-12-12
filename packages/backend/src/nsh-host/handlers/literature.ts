import { createHash } from "node:crypto";
import { isReadonlyEntry, readBundledExtensions } from "../../extensions/bundled";
import { openExtensionReadHost } from "../../session-engine/extension-read-host";
import { disabledExtensions } from "../extension-state";
import { privateState } from "../state";
import {
	type InstitutionLoginStatus,
	type LiteratureRecord,
	type NshHostContext,
	NshHostError,
	type RpcHandler,
} from "../types";
import { importPdfs, previewPage } from "./import-pdf";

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
		title,
		authors: authors.join(", "),
		journal: typeof venue === "string" ? venue : "",
		year: typeof year === "number" ? year : 0,
		doi: identifier,
		verification: "pending",
		abstractEn: typeof abstract === "string" ? abstract : "",
		abstractZh: "",
		previewKind: link && link === openAccessPdf ? "pdf" : "html",
		previewPath: typeof link === "string" ? link : identifier ? `https://doi.org/${identifier}` : "",
	};
}
async function lookup(ctx: NshHostContext, query: string) {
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
function literatureLibrary(ctx: NshHostContext) {
	const records = privateState<LiteratureRecord[]>(ctx, "literature", () => []);
	const results = new Map<string, LiteratureRecord>();
	async function find(id: unknown) {
		const item = results.get(String(id)) ?? (await records.read()).find((r) => r.id === id);
		if (!item) throw new NshHostError("NOT_FOUND", "Unknown literature record");
		return item;
	}
	async function search(raw: unknown) {
		const query = String(raw ?? "").trim();
		const local = await records.read();
		if (!query) return local;
		const matches = local.filter((r) =>
			[r.title, r.authors, r.doi, r.abstractEn, r.abstractZh].some((s) =>
				s.toLowerCase().includes(query.toLowerCase()),
			),
		);
		if (matches.length) return matches;
		const hits = await lookup(ctx, query);
		for (const entry of hits) results.set(entry.id, entry);
		for (const id of results.keys()) {
			if (results.size <= 256) break;
			results.delete(id);
		}
		return hits;
	}
	const status = async (): Promise<InstitutionLoginStatus> => {
		if (!ctx.backend.institutional)
			throw new NshHostError("SERVICE_UNAVAILABLE", "Institution service unavailable");
		const s = await ctx.backend.institutional.getStatus();
		return { loggedIn: s.loggedIn, institution: s.config.institutionName };
	};
	return { records, results, search, find, status };
}
export function createLiteratureHandlers(ctx: NshHostContext): Record<string, RpcHandler> {
	const { records, results, search, find, status } = literatureLibrary(ctx);
	return {
		"literature.list": records.read,
		"literature.search": search,
		"literature.inspect": find,
		"literature.previewUrl": async (id, page) => {
			const record = await find(id);
			return page === undefined ? record.previewPath : previewPage(ctx, record, page);
		},
		"literature.importPaths": async (raw) => {
			const imported = await importPdfs(ctx, raw, (doi) => lookup(ctx, doi));
			const ids = new Set(imported.map((e) => e.id));
			await records.update((rows) => [...imported, ...rows.filter((r) => !ids.has(r.id))]);
			return imported;
		},
		"literature.importRecord": async (raw) => {
			const { queryOrDoi, category } = raw as { queryOrDoi: string; category?: string };
			const query = queryOrDoi.trim();
			if (!query) throw new NshHostError("INVALID_ARGS", "Missing query");
			const hits = await search(query);
			const hit = query.startsWith("10.")
				? hits.find((h) => h.doi.toLowerCase() === query.toLowerCase())
				: hits[0];
			if (!hit) throw new NshHostError("NOT_FOUND", "No matching paper");
			const entry = { ...hit, category: category ?? hit.category };
			await records.update((rows) => [entry, ...rows.filter((r) => r.id !== entry.id)]);
			results.delete(entry.id);
			return entry;
		},
		"literature.translateSelection": async (text, targetLanguage) => {
			if (typeof text !== "string" || !text.trim() || (targetLanguage !== "en" && targetLanguage !== "zh"))
				throw new NshHostError("INVALID_ARGS", "Invalid selection");
			const result = await ctx.backend.translateLiteratureSelection?.({
				text,
				targetLanguage,
				mode: "translate",
			});
			if (!result) throw new NshHostError("SERVICE_UNAVAILABLE", "No translation provider");
			return { translated: result.translation, model: result.modelUsed };
		},
		"literature.askAboutPaper": async (id, question) => {
			const p = await find(id);
			if (typeof question !== "string" || !question.trim())
				throw new NshHostError("INVALID_ARGS", "Missing question");
			const result = await ctx.backend.translateLiteratureSelection?.({
				title: p.title,
				text: [p.abstractEn || p.abstractZh, question].join("\n"),
				targetLanguage: "zh",
				mode: "explain",
			});
			if (!result) throw new NshHostError("SERVICE_UNAVAILABLE", "No explanation provider");
			return { answer: result.translation, citations: [p.doi || p.title] };
		},
		"literature.institutionStatus": status,
		"literature.toggleInstitutionLogin": async (name) => {
			if ((await status()).loggedIn) await ctx.backend.institutional?.clear();
			else if (ctx.callHost) await ctx.callHost("os.institutionLogin", [name]);
			else throw new NshHostError("HOST_UNAVAILABLE", "Institution login requires a shell");
			return status();
		},
	};
}
