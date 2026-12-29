import * as fs from "node:fs";
import * as path from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import * as sg from "../../nsh-host/handlers/settings-guards";
import type * as C from "./citations";
import { sanitizeText as s } from "./viewer-state";

export const MAX_CITATION_JSON_BYTES = 20 * 1024 * 1024;
export const MAX_CITATION_TEXT_BYTES = 10 * 1024 * 1024;
const DARWIN_LINKS = new Set(["/var", "/tmp", "/etc"]);
const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PDF_MAGIC = Buffer.from("%PDF-");
const VMETA = {
	CORRECT: ["Correct", "verified"],
	MINOR_INCONSISTENCY: ["Minor inconsistency", "mismatch"],
	MAJOR_INCONSISTENCY: ["Major inconsistency", "missing"],
	SKIPPED: ["Skipped", "unverified"],
} as const;
const CLABELS = { supported: "Supported", partial: "Inconclusive", unverified: "No full text" } as const;
type Scope = { projectCwd?: string; artifactDir?: string };
type Rec = Record<string, unknown>;
type SafeOpts = { allowMissing?: boolean };
type DiskAuditInput = C.CitationsDiskPaths & { title?: string; extractionPath: string };
const isObj = (v: unknown): v is Rec => Boolean(v && typeof v === "object" && !Array.isArray(v));
const strArr = (v: unknown, lim: number, max: number): string[] =>
	(Array.isArray(v) ? v.slice(0, lim) : []).map((x) => s(x, max)).filter(Boolean);
const rootsFor = (p: string, sc: Scope): string[] => {
	const arr =
		p.includes("/") || p.includes("\\") ? [sc.projectCwd, sc.artifactDir] : [sc.artifactDir, sc.projectCwd];
	return arr.filter((v): v is string => Boolean(v?.trim()));
};
export function assertSafeRelativeViewerPath(rawPath: string): string {
	const t = rawPath.trim();
	const p = t.replaceAll("\\", "/");
	const ctrl = hasControlChar(t, { includeLineSeparators: true });
	if (!t || t.length > 1024 || t.includes("\0") || ctrl) throw new Error("Invalid viewer file path");
	const bad = p.startsWith("~") || path.isAbsolute(t) || path.isAbsolute(p) || /^[A-Za-z]:/u.test(p);
	if (bad || p.split("/").includes("..")) throw new Error(`Forbidden viewer path: ${rawPath}`);
	return p;
}
const hasSymlinkChainSync = (start: string, stopAt?: string): boolean => {
	for (let cur = path.resolve(start); ; cur = path.dirname(cur)) {
		const skip = process.platform === "darwin" && DARWIN_LINKS.has(cur);
		if (!skip && fs.lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
		if ((stopAt && cur === stopAt) || path.dirname(cur) === cur) return false;
	}
};
export function resolveSafeArtifactDirSync(
	projectCwd: string | undefined,
	rawArtifactDir: string | undefined,
): string | undefined {
	if (!rawArtifactDir?.trim()) return undefined;
	const t = rawArtifactDir.trim();
	if (t.length > 1024 || t.includes("\0") || hasControlChar(t, { includeLineSeparators: true })) {
		throw new Error("Invalid artifactDir");
	}
	if (!projectCwd?.trim()) throw new Error("projectCwd is required when specifying artifactDir");
	const resProj = path.resolve(projectCwd);
	if (hasSymlinkChainSync(resProj)) throw new Error("Symlink forbidden in projectCwd");
	const canonProj = fs.realpathSync(resProj);
	sg.assertNotProtectedDir(canonProj);
	const cand = path.resolve(canonProj, t);
	if (hasSymlinkChainSync(cand)) throw new Error("Symlink forbidden in artifactDir");
	const st = fs.lstatSync(cand, { throwIfNoEntry: false });
	if (st) {
		if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("artifactDir must be a directory");
		const canonArt = fs.realpathSync(cand);
		sg.assertNotProtectedDir(canonArt);
		if (!sg.isWithinDirectory(canonArt, canonProj))
			throw new Error("Forbidden artifactDir outside projectCwd");
		return canonArt;
	}
	let anc = path.dirname(cand);
	while (!fs.existsSync(anc) && path.dirname(anc) !== anc) anc = path.dirname(anc);
	const canonCand = path.resolve(fs.realpathSync(anc), path.relative(anc, cand));
	if (!sg.isWithinDirectory(canonCand, canonProj))
		throw new Error("Forbidden artifactDir outside projectCwd");
	return canonCand;
}
export function resolveSafeViewerFileSync(roots: readonly string[], rawPath: string, opts?: SafeOpts) {
	const normalizedPath = assertSafeRelativeViewerPath(rawPath);
	const unique = [...new Set(roots.filter((r) => r.trim().length > 0))];
	if (!unique.length) throw new Error("Workspace root is required to load viewer files");
	for (const rawRoot of unique) {
		const resRoot = path.resolve(rawRoot);
		if (!fs.existsSync(resRoot)) continue;
		if (hasSymlinkChainSync(resRoot)) throw new Error(`Symlink forbidden in root: ${rawPath}`);
		const root = fs.realpathSync(resRoot);
		sg.assertNotProtectedDir(root);
		const cand = path.resolve(root, normalizedPath);
		if (!sg.isWithinDirectory(cand, root)) throw new Error(`Viewer path escapes root: ${rawPath}`);
		if (hasSymlinkChainSync(cand, root)) throw new Error(`Symlink forbidden: ${rawPath}`);
		const info = fs.lstatSync(cand, { throwIfNoEntry: false });
		if (!info) continue;
		if (info.isSymbolicLink() || !info.isFile()) throw new Error(`Viewer target must be file: ${rawPath}`);
		const canon = fs.realpathSync(cand);
		sg.assertNotProtectedDir(canon);
		if (!sg.isWithinDirectory(canon, root)) throw new Error(`Viewer path escapes root: ${rawPath}`);
		return { canonicalPath: canon, normalizedPath, exists: true };
	}
	if (opts?.allowMissing) return { canonicalPath: null as string | null, normalizedPath, exists: false };
	throw new Error(`Viewer file not found: ${normalizedPath}`);
}
export function readBoundedFileSync(canonicalPath: string, maxBytes: number): Buffer {
	const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
	const fd = fs.openSync(canonicalPath, flags);
	try {
		const st = fs.fstatSync(fd);
		if (!st.isFile() || st.size > maxBytes) throw new Error(`Viewer file invalid or exceeds ${maxBytes}B`);
		const chunks: Buffer[] = [];
		const buf = Buffer.allocUnsafe(Math.min(65_536, Math.max(1, maxBytes)));
		for (let total = 0; ; ) {
			const n = fs.readSync(fd, buf, 0, buf.length, null);
			if (n === 0) return Buffer.concat(chunks, total);
			total += n;
			if (total > maxBytes) throw new Error(`Viewer file exceeds limit (${maxBytes} bytes)`);
			chunks.push(Buffer.from(buf.subarray(0, n)));
		}
	} finally {
		fs.closeSync(fd);
	}
}
export const parseSafeJson = (text: string, label: string): unknown =>
	JSON.parse(text, (k, v: unknown) => {
		if (PROTO_KEYS.has(k)) throw new Error(`Prototype pollution key rejected in ${label}: ${k}`);
		return v;
	});
type RefF = { title: string; doi?: string; status: string };
type VerF = { refId: string; verdict: string };
export const computeReferenceFinding = (r: RefF) => `"${r.title}"${r.doi ? ` doi:${r.doi}` : ""} ${r.status}`;
export const computeClaimReviewKey = (sn: string | undefined, cl: string) =>
	sn ? `snippet: ${sn} | claim: ${cl}` : `claim: ${cl} | claim: ${cl}`;
export const computeClaimFinding = (vs: readonly VerF[]) =>
	vs.map((v) => `${v.refId} ${v.verdict}`).join("; ");
const assertPdf = (p: string, tag: string) => {
	const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
	const fd = fs.openSync(p, flags);
	try {
		const st = fs.fstatSync(fd);
		if (!st.isFile() || st.size < 5 || st.size > MAX_CITATION_JSON_BYTES) {
			throw new Error(`${tag} PDF invalid or exceeds size limit`);
		}
		const head = Buffer.allocUnsafe(5);
		const n = fs.readSync(fd, head, 0, 5, 0);
		if (n < 5 || !head.equals(PDF_MAGIC)) throw new Error(`${tag} PDF invalid header`);
	} finally {
		fs.closeSync(fd);
	}
};
export function validateReferenceUploadPath(refId: string, filePath: string, scope: Scope) {
	const cleanId = s(refId, 128);
	const ctrl = hasControlChar(cleanId, { includeLineSeparators: true });
	if (!cleanId || sg.isPrototypeKey(cleanId) || ctrl) throw new Error("Invalid reference ID");
	const res = resolveSafeViewerFileSync(rootsFor(filePath, scope), filePath);
	const ext = path.extname(res.normalizedPath).toLowerCase();
	if (ext !== ".pdf" && ext !== ".md" && ext !== ".txt") throw new Error("Reference must be .pdf/.md/.txt");
	if (ext === ".pdf" && res.canonicalPath) assertPdf(res.canonicalPath, "Reference");
	return { refId: cleanId, normalizedPath: res.normalizedPath, exists: res.exists };
}
function readJson(p: string | undefined, label: string, sc: Scope) {
	if (!p) return { path: undefined, data: null as unknown };
	const r = resolveSafeViewerFileSync(rootsFor(p, sc), p);
	const txt = readBoundedFileSync(r.canonicalPath ?? "", MAX_CITATION_JSON_BYTES).toString("utf8");
	return { path: r.normalizedPath, data: parseSafeJson(txt, label) };
}
function loadManuscript(pathVal: string | undefined, scope: Scope) {
	if (!pathVal) return { path: undefined, name: undefined, pages: [] as C.CitationManuscriptPage[] };
	const r = resolveSafeViewerFileSync(rootsFor(pathVal, scope), pathVal);
	const [ext, name] = [path.extname(r.normalizedPath).toLowerCase(), path.basename(r.normalizedPath)];
	if (ext === ".pdf") {
		assertPdf(r.canonicalPath ?? "", "Manuscript");
		return { path: r.normalizedPath, name, pages: [] as C.CitationManuscriptPage[] };
	}
	const isTxt = ext === ".md" || ext === ".txt";
	if (!isTxt) throw new Error(`Unsupported manuscript extension: ${ext || "(none)"}`);
	const txt = readBoundedFileSync(r.canonicalPath ?? "", MAX_CITATION_TEXT_BYTES).toString("utf8");
	const ms = [...txt.matchAll(/^---\s*PAGE\s+(\d+)\s*---\s*$/gmu)].slice(0, 200);
	const ff = txt.split("\f").slice(0, 200);
	const sl = (m: RegExpExecArray, i: number) => ({
		page: Math.max(1, Number(m[1]) || i + 1),
		text: txt.slice((m.index ?? 0) + m[0].length, ms[i + 1]?.index ?? txt.length).trim(),
	});
	const pages = ms.length ? ms.map(sl) : ff.map((text, idx) => ({ page: idx + 1, text }));
	return { path: r.normalizedPath, name, pages };
}
const fmtAuthors = (raw: unknown): string | undefined => {
	if (typeof raw === "string") return s(raw, 300) || undefined;
	if (!Array.isArray(raw)) return undefined;
	const f = (e: unknown) =>
		s(Array.isArray(e) ? e.slice(0, 2).filter(Boolean).join(" ") : String(e ?? ""), 100);
	return raw.map(f).filter(Boolean).join(", ").slice(0, 300) || undefined;
};
const fmtEv = (v: unknown) => (Array.isArray(v) ? strArr(v, 16, 500).join(" ... ") : s(v, 1_500));
function mapClaims(rawCits: unknown, fList: readonly Rec[], titles: ReadonlyMap<string, string>) {
	const claims: C.CitationClaimItem[] = [];
	for (const cit of Array.isArray(rawCits) ? rawCits.filter(isObj) : []) {
		const [refIds, snips] = [strArr(cit.reference_ids, 64, 128), strArr(cit.snippets, 64, 1_200)];
		for (const pt of Array.isArray(cit.attributed_points) ? cit.attributed_points.filter(isObj) : []) {
			const claimText = s(pt.text, 1_200) || "(untitled claim)";
			const snIdx = typeof pt.snippet_index === "number" ? pt.snippet_index : 0;
			const snippet = snips[snIdx] || snips[0] || undefined;
			const rvs = refIds.map((refId) => {
				const fc = fList.find((f) => f.ref_id === refId && s(f.claim, 1_200) === claimText);
				const v = fc?.verdict;
				const verdict: "SUPPORTED" | "INCONCLUSIVE" | "NO_FULLTEXT" =
					v === "SUPPORTED" ? "SUPPORTED" : v === "NO_FULLTEXT" ? "NO_FULLTEXT" : "INCONCLUSIVE";
				const [evidence, rationale] = [fmtEv(fc?.evidence), s(fc?.rationale, 800) || undefined];
				return { refId, verdict, evidence, rationale };
			});
			const sup = rvs.some((rv) => rv.verdict === "SUPPORTED");
			const inc = !rvs.length || rvs.some((rv) => rv.verdict === "INCONCLUSIVE");
			const pri = rvs.find((rv) => rv.evidence) ?? rvs[0];
			const [citationKey, id] = [refIds[0] ?? "ref-1", `claim-${claims.length + 1}`];
			const verdict = sup ? ("supported" as const) : inc ? ("partial" as const) : ("unverified" as const);
			const b1 = { id, claimText, verdict, citationKey, sourceTitle: titles.get(citationKey) };
			const b2 = { locator: snippet ? snippet.slice(0, 120) : id, evidenceQuote: pri?.evidence || undefined };
			const [attributedKey, finding] = [computeClaimReviewKey(snippet, claimText), computeClaimFinding(rvs)];
			const b3 = { notes: pri?.rationale, snippet, attributedKey, finding, claimLabel: CLABELS[verdict] };
			claims.push(Object.assign(b1, b2, b3, { referenceIds: refIds, referenceVerdicts: rvs }));
		}
	}
	return claims.slice(0, 500);
}
export function loadCitationsAuditFromDisk(input: DiskAuditInput, scope: Scope) {
	const ext = readJson(input.extractionPath, "extractionPath", scope);
	if (!isObj(ext.data) || !ext.path) throw new Error("extraction.json must be an object");
	const verif = readJson(input.verificationPath, "verificationPath", scope);
	const vMap = new Map<string, Rec>();
	for (const x of Array.isArray(verif.data) ? verif.data : [])
		if (isObj(x) && typeof x.ref_id === "string") vMap.set(x.ref_id, x);
	const facts = readJson(input.factCheckPath, "factCheckPath", scope);
	const fList = Array.isArray(facts.data) ? facts.data.filter(isObj) : [];
	const probe = (p: string) => resolveSafeViewerFileSync(rootsFor(p, scope), p, { allowMissing: true });
	const refPaths: Record<string, string> = {};
	for (const [k, v] of Object.entries(input.referencesPaths ?? {})) {
		const bad = sg.isPrototypeKey(k) || hasControlChar(k, { includeLineSeparators: true });
		if (bad) throw new Error(`Invalid referencesPaths key: ${k}`);
		if (typeof v === "string") refPaths[s(k, 128)] = probe(v).normalizedPath;
	}
	const referenceAttachments: C.CitationReferenceAttachment[] = [];
	const rawRefs = Array.isArray(ext.data.references) ? ext.data.references.slice(0, 500) : [];
	const references: C.CitationReferenceItem[] = rawRefs.map((raw, i) => {
		const r = isObj(raw) ? raw : {};
		const rawKey = s(r.id, 128);
		const key = rawKey && !sg.isPrototypeKey(rawKey) ? rawKey : `ref-${i + 1}`;
		const title = s(r.title, 400) || "(untitled reference)";
		const doi = s(r.doi, 128) || undefined;
		const v = vMap.get(key);
		const vs = String(v?.status ?? "");
		const ag = (Object.hasOwn(VMETA, vs) ? vs : "SKIPPED") as C.AgVerificationStatus;
		const [verificationLabel, mapped] = VMETA[ag];
		const status = ag === "MAJOR_INCONSISTENCY" && v?.matched_fields ? ("mismatch" as const) : mapped;
		const mappedPath = Object.hasOwn(refPaths, key) ? refPaths[key] : undefined;
		const pr = probe(mappedPath ?? `${key}.pdf`);
		const source = mappedPath ? ("mapped" as const) : ("default" as const);
		referenceAttachments.push({ refId: key, path: pr.normalizedPath, exists: pr.exists, source });
		const [authors, year] = [fmtAuthors(r.authors), r.year ? s(String(r.year), 16) : undefined];
		const discrepancies = strArr(v?.discrepancies, 20, 300);
		const finding = computeReferenceFinding({ title, doi, status: ag });
		const b1 = { key, title, doi, status, authors, year, verificationStatus: ag, verificationLabel };
		const b2 = { discrepancies, finding, referencePath: pr.normalizedPath, pdfAvailable: pr.exists };
		const p = (k: string, d: string) => (v && k in v ? { [d]: v[k] ?? null } : {});
		const b3 = Object.assign(p("matched_source", "matchedSource"), p("matched_fields", "matchedFields"));
		return Object.assign(b1, b2, b3);
	});
	const claims = mapClaims(ext.data.citations, fList, new Map(references.map((r) => [r.key, r.title])));
	const ms = loadManuscript(input.manuscriptPath, scope);
	const title = s(input.title, 200) || (ms.name ? `Citations Audit · ${ms.name}` : "Citations Audit");
	const p1 = { title, manuscriptName: ms.name, referencesPaths: refPaths, extractionPath: ext.path };
	const p2 = { verificationPath: verif.path, factCheckPath: facts.path, manuscriptPath: ms.path };
	return Object.assign(p1, p2, { claims, references, pages: ms.pages, referenceAttachments });
}
