import { isPrototypeKey } from "../../nsh-host/handlers/settings-guards";
import type { StructuredReviewPayload } from "../preload-bridge";
import * as fl from "./citations-file-loader";
import * as vs from "./viewer-state";

type OptStr<K extends string> = Readonly<Partial<Record<K, string>>>;
type ReqStr<K extends string> = Readonly<Record<K, string>>;
type ReviewMark = { readonly finding: string; readonly reviewedAt?: string };
type RefVerdict = {
	readonly refId: string;
	readonly verdict: "SUPPORTED" | "INCONCLUSIVE" | "NO_FULLTEXT";
	readonly evidence: string;
	readonly rationale?: string;
};
type Caller = { readonly projectCwd?: string; readonly sessionId?: string };

export type CitationVerdict = "supported" | "partial" | "contradicted" | "unverified";
export type CitationsViewerTab = "BIBLIOGRAPHY" | "CLAIMS";
export type AgVerificationStatus = "CORRECT" | "MINOR_INCONSISTENCY" | "MAJOR_INCONSISTENCY" | "SKIPPED";
export type CitationReferenceAttachment = OptStr<"path" | "uploadedAt"> & {
	readonly refId: string;
	readonly exists: boolean;
	readonly source: "default" | "mapped" | "uploaded";
};
export type CitationsReviewedState = Readonly<
	Record<"references" | "attributedClaims", Readonly<Record<string, ReviewMark>>>
>;
export type CitationAuditSummary = Readonly<
	Record<"total" | "supported" | "partial" | "contradicted" | "unverified", number>
>;
export type CitationManuscriptPage = { readonly page: number; readonly text: string };
type DiskPathKeys = "extractionPath" | "verificationPath" | "factCheckPath" | "manuscriptPath";
export type CitationsDiskPaths = OptStr<DiskPathKeys> & {
	readonly referencesPaths?: Readonly<Record<string, string>>;
};
type ClaimOptKeys = "sourceTitle" | "evidenceQuote" | "notes" | "snippet" | "attributedKey" | "finding";
export type CitationClaimItem = ReqStr<"id" | "claimText" | "citationKey" | "locator"> &
	OptStr<ClaimOptKeys> & {
		readonly verdict: CitationVerdict;
		readonly page?: number;
		readonly claimLabel?: "Supported" | "Inconclusive" | "No full text";
		readonly referenceIds?: readonly string[];
		readonly referenceVerdicts?: readonly RefVerdict[];
	};
export type CitationReferenceItem = ReqStr<"key" | "title"> &
	OptStr<"authors" | "year" | "doi" | "finding" | "referencePath"> & {
		readonly status: "verified" | "mismatch" | "missing" | "unverified";
		readonly discrepancies: readonly string[];
		readonly verificationStatus?: AgVerificationStatus;
		readonly verificationLabel?: "Correct" | "Minor inconsistency" | "Major inconsistency" | "Skipped";
		readonly matchedSource?: string | null;
		readonly matchedFields?: Readonly<Record<string, unknown>> | null;
		readonly pdfAvailable?: boolean;
	};
type PayloadOptKeys = "title" | "manuscriptName" | "manuscriptTitle" | "artifactId" | "artifactDir";
export type CitationsAuditPayload = CitationsDiskPaths &
	OptStr<PayloadOptKeys> & {
		readonly claims?: readonly Partial<CitationClaimItem>[];
		readonly references?: readonly Partial<CitationReferenceItem>[];
		readonly pages?: readonly Partial<CitationManuscriptPage>[];
		readonly tab?: CitationsViewerTab;
	};
type StateOptA = "projectCwd" | "sessionId" | "manuscriptName" | "manuscriptTitle";
type StateOptB = "artifactId" | "selectedClaimId";
export type CitationsViewerState = CitationsDiskPaths &
	ReqStr<"emptyPrompt" | "emptyPromptEn" | "title"> &
	OptStr<StateOptA | StateOptB> & {
		readonly viewId: "citations";
		readonly empty: boolean;
		readonly revision: number;
		readonly updatedAt: string | null;
		readonly activeTab: CitationsViewerTab;
		readonly reviewed: CitationsReviewedState;
		readonly referenceAttachments: readonly CitationReferenceAttachment[];
		readonly summary: CitationAuditSummary;
		readonly filter: { readonly verdict?: CitationVerdict; readonly query: string };
		readonly claims: readonly CitationClaimItem[];
		readonly references: readonly CitationReferenceItem[];
		readonly pages: readonly CitationManuscriptPage[];
	};

type MetaState = CitationsDiskPaths & {
	title: string;
	manuscriptName?: string;
	manuscriptTitle?: string;
	artifactId?: string;
};
const VERDICTS = new Set<CitationVerdict>(["supported", "partial", "contradicted", "unverified"]);
const REF_STATUS = new Set(["verified", "mismatch", "missing", "unverified"] as const);
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-whitespace control chars from manuscript text
const PAGE_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu;
const s = vs.sanitizeText;

const emptyReviewed = () => ({
	references: {} as Record<string, ReviewMark>,
	attributedClaims: {} as Record<string, ReviewMark>,
});
const emptyStore = (artifactDir?: string) => {
	const a = {
		loaded: false,
		meta: { title: "Citations Audit" } as MetaState,
		refPaths: {} as Record<string, string>,
	};
	const b = {
		artifactDir,
		attachments: [] as CitationReferenceAttachment[],
		activeTab: "BIBLIOGRAPHY" as CitationsViewerTab,
	};
	const c = {
		reviewed: emptyReviewed(),
		claims: [] as CitationClaimItem[],
		references: [] as CitationReferenceItem[],
	};
	const d = {
		pages: [] as CitationManuscriptPage[],
		filterVerdict: undefined as CitationVerdict | undefined,
	};
	return { ...a, ...b, ...c, ...d, filterQuery: "", selectedClaimId: undefined as string | undefined };
};
const normPages = (raw: readonly Partial<CitationManuscriptPage>[] | undefined): CitationManuscriptPage[] => {
	const map = new Map<number, string>();
	for (const it of (Array.isArray(raw) ? raw : []).slice(0, 200)) {
		const p = it?.page;
		if (
			typeof it?.text === "string" &&
			typeof p === "number" &&
			Number.isInteger(p) &&
			p >= 1 &&
			p <= 100_000
		) {
			const clean = it.text.replaceAll("\r\n", "\n").replaceAll("\r", "\n").replaceAll(PAGE_CTRL_RE, "");
			map.set(p, clean.slice(0, 65_536));
		}
	}
	return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([page, text]) => ({ page, text }));
};
function normInlineClaims(raw: readonly Partial<CitationClaimItem>[] | undefined): CitationClaimItem[] {
	return (Array.isArray(raw) ? raw : []).slice(0, 500).map((it, i) => {
		const page =
			typeof it.page === "number" && Number.isInteger(it.page) && it.page > 0 ? it.page : undefined;
		const claimText = s(it.claimText, 1_200) || "(untitled claim)";
		const v = it.verdict as CitationVerdict;
		const verdict: CitationVerdict = VERDICTS.has(v) ? v : "unverified";
		const citationKey = s(it.citationKey, 128) || `ref-${i + 1}`;
		const locator = s(it.locator, 256) || (page ? `p.${page}` : `item-${i + 1}`);
		const attributedKey = it.attributedKey ?? fl.computeClaimReviewKey(it.snippet, claimText);
		const finding = it.finding ?? `${citationKey} ${verdict.toUpperCase()}`;
		const b1 = { id: s(it.id, 64) || `claim-${i + 1}`, claimText, verdict, citationKey, page, locator };
		const sourceTitle = s(it.sourceTitle, 300) || undefined;
		const evidenceQuote = s(it.evidenceQuote, 1_500) || undefined;
		return Object.assign(b1, {
			sourceTitle,
			evidenceQuote,
			notes: s(it.notes, 800) || undefined,
			attributedKey,
			finding,
		});
	});
}
function normInlineRefs(raw: readonly Partial<CitationReferenceItem>[] | undefined): CitationReferenceItem[] {
	return (Array.isArray(raw) ? raw : []).slice(0, 500).map((it, i) => {
		const st = it.status as CitationReferenceItem["status"];
		const status = REF_STATUS.has(st) ? st : "unverified";
		const [title, doi] = [s(it.title, 400) || "(untitled reference)", s(it.doi, 128) || undefined];
		const rawDisc = Array.isArray(it.discrepancies) ? it.discrepancies.slice(0, 20) : [];
		const discrepancies = rawDisc.map((d: unknown) => s(d, 300)).filter(Boolean);
		const finding = it.finding ?? fl.computeReferenceFinding({ title, doi, status: status.toUpperCase() });
		const [authors, year] = [s(it.authors, 300) || undefined, s(it.year, 16) || undefined];
		const rawKey = s(it.key, 128);
		const key = rawKey && !isPrototypeKey(rawKey) ? rawKey : `ref-${i + 1}`;
		const b1 = { key, title, doi, status, discrepancies };
		return Object.assign(b1, { authors, year, finding });
	});
}

export class CitationsViewerEngine {
	private readonly scope: vs.ViewerScope;
	private readonly events = new vs.ViewerEventHub();
	private revision = 0;
	private updatedAt: string | null = null;
	private st = emptyStore();
	constructor(scope: vs.ViewerScope) {
		this.scope = scope;
	}
	subscribe(listener: vs.ViewerStateListener): () => void {
		return this.events.subscribe(listener);
	}
	private check(c: Caller | undefined, op: string): void {
		if (!vs.isSameViewerScope(this.scope, c))
			throw new Error(`Cross-project or cross-session audit ${op} is forbidden`);
	}
	private bump(type: "state_updated" | "cleared"): void {
		this.revision += 1;
		this.updatedAt = new Date().toISOString();
		this.events.emit({ type, viewId: "citations", revision: this.revision, updatedAt: this.updatedAt });
	}
	loadAudit(payload: CitationsAuditPayload, caller?: Caller): CitationsViewerState {
		this.check(caller, "load");
		const { st } = this;
		const prevKey = `${st.meta.extractionPath ?? ""}\0${st.meta.manuscriptPath ?? ""}`;
		const art = s(payload.artifactId, 64);
		const artifactId = art && /^[A-Za-z0-9_.-]{1,64}$/u.test(art) && !art.includes("..") ? art : undefined;
		const manuscriptTitle = s(payload.manuscriptTitle, 200) || undefined;
		if (typeof payload.extractionPath === "string" && payload.extractionPath.trim()) {
			const safeArtDir =
				payload.artifactDir !== undefined
					? fl.resolveSafeArtifactDirSync(this.scope.projectCwd, payload.artifactDir)
					: st.artifactDir;
			st.artifactDir = safeArtDir;
			const sc = { projectCwd: this.scope.projectCwd, artifactDir: st.artifactDir };
			const d = fl.loadCitationsAuditFromDisk({ ...payload, extractionPath: payload.extractionPath }, sc);
			const m1 = { title: d.title, manuscriptName: d.manuscriptName, manuscriptTitle, artifactId };
			const m2 = { extractionPath: d.extractionPath, verificationPath: d.verificationPath };
			const m3 = { factCheckPath: d.factCheckPath, manuscriptPath: d.manuscriptPath };
			st.meta = Object.assign(m1, m2, m3);
			st.refPaths = { ...d.referencesPaths };
			st.attachments = [...d.referenceAttachments];
			[st.claims, st.references, st.pages] = [[...d.claims], [...d.references], normPages(d.pages)];
			if (prevKey !== `${d.extractionPath}\0${d.manuscriptPath ?? ""}`) st.reviewed = emptyReviewed();
			else {
				const rf = new Map(st.references.map((r) => [r.key, r.finding ?? ""]));
				const cf = new Map(st.claims.map((c) => [c.attributedKey ?? c.id, c.finding ?? ""]));
				for (const [k, e] of Object.entries(st.reviewed.references))
					if (rf.get(k) !== e.finding) delete st.reviewed.references[k];
				for (const [k, e] of Object.entries(st.reviewed.attributedClaims))
					if (cf.get(k) !== e.finding) delete st.reviewed.attributedClaims[k];
			}
		} else {
			const title = s(payload.title, 200) || "Citations Audit";
			const manuscriptName = s(payload.manuscriptName, 200) || undefined;
			st.meta = { title, manuscriptName, manuscriptTitle, artifactId };
			st.refPaths = {};
			st.attachments = [];
			st.reviewed = emptyReviewed();
			st.claims = normInlineClaims(payload.claims);
			st.references = normInlineRefs(payload.references);
			st.pages = normPages(payload.pages);
		}
		if (payload.tab === "BIBLIOGRAPHY" || payload.tab === "CLAIMS") st.activeTab = payload.tab;
		st.selectedClaimId = st.claims[0]?.id;
		st.loaded = true;
		this.bump("state_updated");
		return this.getState();
	}
	setActiveTab(tab: CitationsViewerTab, caller?: Caller): CitationsViewerState {
		this.check(caller, "tab switch");
		if (tab !== "BIBLIOGRAPHY" && tab !== "CLAIMS")
			throw new Error(`Unsupported citations tab: ${String(tab)}`);
		this.st.activeTab = tab;
		return this.getState();
	}
	setReviewed(
		input: { kind: "reference" | "claim"; key: string; reviewed: boolean },
		caller?: Caller,
	): CitationsViewerState {
		this.check(caller, "review mark");
		if (isPrototypeKey(input.key)) throw new Error(`Invalid review key: ${input.key}`);
		const reviewedAt = new Date().toISOString();
		if (input.kind === "reference") {
			const r = this.st.references.find((x) => x.key === input.key);
			if (!r || isPrototypeKey(r.key)) throw new Error(`Unknown reference key: ${input.key}`);
			const defF = fl.computeReferenceFinding({ title: r.title, doi: r.doi, status: r.status.toUpperCase() });
			if (input.reviewed) this.st.reviewed.references[r.key] = { finding: r.finding ?? defF, reviewedAt };
			else delete this.st.reviewed.references[r.key];
		} else {
			const c = this.st.claims.find((x) => x.attributedKey === input.key || x.id === input.key);
			if (!c) throw new Error(`Unknown claim key: ${input.key}`);
			const rk = c.attributedKey ?? fl.computeClaimReviewKey(c.snippet, c.claimText);
			if (isPrototypeKey(rk)) throw new Error(`Invalid review key: ${rk}`);
			const fb = c.referenceVerdicts
				? fl.computeClaimFinding(c.referenceVerdicts)
				: `${c.citationKey} ${c.verdict.toUpperCase()}`;
			if (input.reviewed) this.st.reviewed.attributedClaims[rk] = { finding: c.finding ?? fb, reviewedAt };
			else delete this.st.reviewed.attributedClaims[rk];
		}
		return this.getState();
	}
	attachReferencePdf(input: { refId: string; filePath: string }, caller?: Caller) {
		this.check(caller, "reference upload");
		const { st } = this;
		const sc = { projectCwd: this.scope.projectCwd, artifactDir: st.artifactDir };
		const c = fl.validateReferenceUploadPath(input.refId, input.filePath, sc);
		const uploadedAt = new Date().toISOString();
		const att = {
			refId: c.refId,
			path: c.normalizedPath,
			exists: c.exists,
			source: "uploaded" as const,
			uploadedAt,
		};
		st.refPaths[c.refId] = c.normalizedPath;
		st.attachments = [...st.attachments.filter((a) => a.refId !== c.refId), att];
		st.references = st.references.map((r) =>
			r.key === c.refId ? { ...r, referencePath: c.normalizedPath, pdfAvailable: c.exists } : r,
		);
		this.bump("state_updated");
		const out = { trigger: "Citation Audit Trigger" as const, refId: c.refId, filePath: c.normalizedPath };
		return { ...out, revision: this.revision, state: this.getState() };
	}
	setFilter(
		input: { verdict?: CitationVerdict | ""; query?: string },
		caller?: Caller,
	): CitationsViewerState {
		this.check(caller, "filter");
		const v = input.verdict as CitationVerdict;
		this.st.filterVerdict = input.verdict && VERDICTS.has(v) ? v : undefined;
		if (input.query !== undefined) this.st.filterQuery = s(input.query, 200);
		return this.getState();
	}
	selectClaim(claimId: string): CitationsViewerState {
		if (this.st.claims.some((c) => c.id === claimId)) this.st.selectedClaimId = claimId;
		return this.getState();
	}
	buildReviewPayload(claimId?: string): StructuredReviewPayload | null {
		const t = this.st.claims.find((c) => c.id === (claimId ?? this.st.selectedClaimId));
		if (!t) return null;
		const reviewSnippet =
			`[${t.verdict}] ${t.claimText}${t.evidenceQuote ? ` — "${t.evidenceQuote}"` : ""}`.slice(0, 4_000);
		const base = { reviewSnippet, locator: t.locator, viewId: "citations" as const };
		return { ...base, recordId: t.id, sourceId: t.citationKey, requiresUserReview: true };
	}
	getState(caller?: Caller): CitationsViewerState {
		this.check(caller, "read");
		const { st } = this;
		const q = st.filterQuery.toLowerCase();
		const claims = st.claims.filter((c) => {
			if (st.filterVerdict && c.verdict !== st.filterVerdict) return false;
			if (!q) return true;
			const hit = c.claimText.toLowerCase().includes(q) || c.citationKey.toLowerCase().includes(q);
			return hit || Boolean(c.evidenceQuote?.toLowerCase().includes(q));
		});
		const cnt = (v: CitationVerdict) => st.claims.filter((c) => c.verdict === v).length;
		const sA = { total: st.claims.length, supported: cnt("supported"), partial: cnt("partial") };
		const summary: CitationAuditSummary = {
			...sA,
			contradicted: cnt("contradicted"),
			unverified: cnt("unverified"),
		};
		const rRefs = { ...st.reviewed.references };
		const reviewed = { references: rRefs, attributedClaims: { ...st.reviewed.attributedClaims } };
		const rp = Object.keys(st.refPaths).length ? { referencesPaths: { ...st.refPaths } } : {};
		const [projectCwd, sessionId] = [this.scope.projectCwd, this.scope.sessionId];
		const filter = { verdict: st.filterVerdict, query: st.filterQuery };
		const s1 = { ...st.meta, ...rp, viewId: "citations" as const, empty: !st.loaded };
		const s2 = { emptyPrompt: vs.EMPTY_SESSION_PROMPT_ZH, emptyPromptEn: vs.EMPTY_SESSION_PROMPT_EN };
		const s3 = { revision: this.revision, updatedAt: this.updatedAt, projectCwd, sessionId };
		const s4 = { activeTab: st.activeTab, reviewed, referenceAttachments: [...st.attachments], summary };
		const s5 = {
			filter,
			selectedClaimId: st.selectedClaimId,
			claims,
			references: st.references,
			pages: st.pages,
		};
		return { ...s1, ...s2, ...s3, ...s4, ...s5 };
	}
	clear(caller?: Caller): void {
		this.check(caller, "clear");
		this.st = emptyStore(this.st.artifactDir);
		this.bump("cleared");
	}
}
