import type { StructuredReviewPayload } from "../preload-bridge";
import {
	EMPTY_SESSION_PROMPT_EN,
	EMPTY_SESSION_PROMPT_ZH,
	isSameViewerScope,
	sanitizeText,
	ViewerEventHub,
	type ViewerScope,
	type ViewerStateListener,
} from "./viewer-state";

export type CitationVerdict = "supported" | "partial" | "contradicted" | "unverified";

export interface CitationClaimItem {
	readonly id: string;
	readonly claimText: string;
	readonly verdict: CitationVerdict;
	readonly citationKey: string;
	readonly sourceTitle?: string;
	readonly locator: string;
	readonly page?: number;
	readonly evidenceQuote?: string;
	readonly notes?: string;
}

export interface CitationReferenceItem {
	readonly key: string;
	readonly title: string;
	readonly authors?: string;
	readonly year?: string;
	readonly doi?: string;
	readonly status: "verified" | "mismatch" | "missing" | "unverified";
	readonly discrepancies: readonly string[];
}

export interface CitationAuditSummary {
	readonly total: number;
	readonly supported: number;
	readonly partial: number;
	readonly contradicted: number;
	readonly unverified: number;
}

export interface CitationManuscriptPage {
	readonly page: number;
	readonly text: string;
}

export interface CitationsAuditPayload {
	readonly title?: string;
	readonly manuscriptName?: string;
	readonly manuscriptTitle?: string;
	readonly artifactId?: string;
	readonly claims?: readonly Partial<CitationClaimItem>[];
	readonly references?: readonly Partial<CitationReferenceItem>[];
	readonly pages?: readonly Partial<CitationManuscriptPage>[];
}

export interface CitationsViewerState {
	readonly viewId: "citations";
	readonly empty: boolean;
	readonly emptyPrompt: string;
	readonly emptyPromptEn: string;
	readonly revision: number;
	readonly updatedAt: string | null;
	readonly projectCwd?: string;
	readonly sessionId?: string;
	readonly title: string;
	readonly manuscriptName?: string;
	readonly manuscriptTitle?: string;
	readonly artifactId?: string;
	readonly summary: CitationAuditSummary;
	readonly filter: { readonly verdict?: CitationVerdict; readonly query: string };
	readonly selectedClaimId?: string;
	readonly claims: readonly CitationClaimItem[];
	readonly references: readonly CitationReferenceItem[];
	readonly pages: readonly CitationManuscriptPage[];
}

const VALID_VERDICTS = new Set<CitationVerdict>(["supported", "partial", "contradicted", "unverified"]);
const VALID_REF_STATUS = new Set(["verified", "mismatch", "missing", "unverified"] as const);

function normalizeVerdict(raw: unknown): CitationVerdict {
	return typeof raw === "string" && VALID_VERDICTS.has(raw as CitationVerdict)
		? (raw as CitationVerdict)
		: "unverified";
}

function normalizeClaims(raw: readonly Partial<CitationClaimItem>[] | undefined): CitationClaimItem[] {
	if (!Array.isArray(raw)) return [];
	return raw.slice(0, 500).map((item, idx) => {
		const id = sanitizeText(item.id, 64) || `claim-${idx + 1}`;
		const page =
			typeof item.page === "number" && Number.isInteger(item.page) && item.page > 0 ? item.page : undefined;
		const locator = sanitizeText(item.locator, 256) || (page ? `p.${page}` : `item-${idx + 1}`);
		return {
			id,
			claimText: sanitizeText(item.claimText, 1_200) || "(untitled claim)",
			verdict: normalizeVerdict(item.verdict),
			citationKey: sanitizeText(item.citationKey, 128) || `ref-${idx + 1}`,
			...(item.sourceTitle ? { sourceTitle: sanitizeText(item.sourceTitle, 300) } : {}),
			locator,
			...(page !== undefined ? { page } : {}),
			...(item.evidenceQuote ? { evidenceQuote: sanitizeText(item.evidenceQuote, 1_500) } : {}),
			...(item.notes ? { notes: sanitizeText(item.notes, 800) } : {}),
		};
	});
}

function normalizeReferences(
	raw: readonly Partial<CitationReferenceItem>[] | undefined,
): CitationReferenceItem[] {
	if (!Array.isArray(raw)) return [];
	return raw.slice(0, 500).map((item, idx) => {
		const rawStatus = typeof item.status === "string" ? item.status : "unverified";
		const status = VALID_REF_STATUS.has(rawStatus as CitationReferenceItem["status"])
			? (rawStatus as CitationReferenceItem["status"])
			: "unverified";
		const discrepancies = Array.isArray(item.discrepancies)
			? item.discrepancies
					.slice(0, 20)
					.map((d: unknown) => sanitizeText(d, 300))
					.filter(Boolean)
			: [];
		return {
			key: sanitizeText(item.key, 128) || `ref-${idx + 1}`,
			title: sanitizeText(item.title, 400) || "(untitled reference)",
			...(item.authors ? { authors: sanitizeText(item.authors, 300) } : {}),
			...(item.year ? { year: sanitizeText(item.year, 16) } : {}),
			...(item.doi ? { doi: sanitizeText(item.doi, 128) } : {}),
			status,
			discrepancies,
		};
	});
}

const MAX_MANUSCRIPT_PAGES = 200;
const MAX_MANUSCRIPT_PAGE_CHARS = 65_536;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip non-whitespace control chars from manuscript text
const PAGE_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu;

function normalizePages(
	raw: readonly Partial<CitationManuscriptPage>[] | undefined,
): CitationManuscriptPage[] {
	if (!Array.isArray(raw)) return [];
	const byPage = new Map<number, string>();
	for (const item of raw.slice(0, MAX_MANUSCRIPT_PAGES)) {
		if (!item || typeof item !== "object") continue;
		const page = item.page;
		if (typeof page !== "number" || !Number.isInteger(page) || page < 1 || page > 100_000) continue;
		if (typeof item.text !== "string") continue;
		const cleaned = item.text
			.replaceAll("\r\n", "\n")
			.replaceAll("\r", "\n")
			.replaceAll(PAGE_CONTROL_RE, "")
			.slice(0, MAX_MANUSCRIPT_PAGE_CHARS);
		byPage.set(page, cleaned);
	}
	return [...byPage.entries()].sort((a, b) => a[0] - b[0]).map(([page, text]) => ({ page, text }));
}

function summarizeClaims(claims: readonly CitationClaimItem[]): CitationAuditSummary {
	let supported = 0;
	let partial = 0;
	let contradicted = 0;
	let unverified = 0;
	for (const claim of claims) {
		if (claim.verdict === "supported") supported += 1;
		else if (claim.verdict === "partial") partial += 1;
		else if (claim.verdict === "contradicted") contradicted += 1;
		else unverified += 1;
	}
	return { total: claims.length, supported, partial, contradicted, unverified };
}

export class CitationsViewerEngine {
	private readonly scope: ViewerScope;
	private readonly events = new ViewerEventHub();
	private revision = 0;
	private updatedAt: string | null = null;
	private loaded = false;
	private title = "Citations Audit";
	private manuscriptName: string | undefined;
	private manuscriptTitle: string | undefined;
	private artifactId: string | undefined;
	private claims: CitationClaimItem[] = [];
	private references: CitationReferenceItem[] = [];
	private pages: CitationManuscriptPage[] = [];
	private filterVerdict: CitationVerdict | undefined;
	private filterQuery = "";
	private selectedClaimId: string | undefined;

	constructor(scope: ViewerScope) {
		this.scope = scope;
	}

	subscribe(listener: ViewerStateListener): () => void {
		return this.events.subscribe(listener);
	}

	loadAudit(
		payload: CitationsAuditPayload,
		callerScope?: { readonly projectCwd?: string; readonly sessionId?: string },
	): CitationsViewerState {
		if (!isSameViewerScope(this.scope, callerScope)) {
			throw new Error("Cross-project or cross-session audit load is forbidden");
		}
		this.claims = normalizeClaims(payload.claims);
		this.references = normalizeReferences(payload.references);
		this.pages = normalizePages(payload.pages);
		this.title = sanitizeText(payload.title, 200) || "Citations Audit";
		this.manuscriptName = sanitizeText(payload.manuscriptName, 200) || undefined;
		this.manuscriptTitle = sanitizeText(payload.manuscriptTitle, 200) || undefined;
		const cleanArtId = sanitizeText(payload.artifactId, 64);
		this.artifactId =
			cleanArtId && /^[A-Za-z0-9_.-]{1,64}$/u.test(cleanArtId) && !cleanArtId.includes("..")
				? cleanArtId
				: undefined;
		this.selectedClaimId = this.claims[0]?.id;
		this.loaded = true;
		this.revision += 1;
		this.updatedAt = new Date().toISOString();
		this.events.emit({
			type: "state_updated",
			viewId: "citations",
			revision: this.revision,
			updatedAt: this.updatedAt,
		});
		return this.getState();
	}

	setFilter(
		input: { readonly verdict?: CitationVerdict | ""; readonly query?: string },
		callerScope?: { readonly projectCwd?: string; readonly sessionId?: string },
	): CitationsViewerState {
		if (!isSameViewerScope(this.scope, callerScope)) {
			throw new Error("Cross-project or cross-session audit filter is forbidden");
		}
		this.filterVerdict =
			input.verdict && VALID_VERDICTS.has(input.verdict as CitationVerdict)
				? (input.verdict as CitationVerdict)
				: undefined;
		if (input.query !== undefined) this.filterQuery = sanitizeText(input.query, 200);
		return this.getState();
	}

	selectClaim(claimId: string): CitationsViewerState {
		if (this.claims.some((c) => c.id === claimId)) {
			this.selectedClaimId = claimId;
		}
		return this.getState();
	}

	buildReviewPayload(claimId?: string): StructuredReviewPayload | null {
		const target = this.claims.find((c) => c.id === (claimId ?? this.selectedClaimId));
		if (!target) return null;
		const quotePart = target.evidenceQuote ? ` — "${target.evidenceQuote}"` : "";
		return {
			reviewSnippet: `[${target.verdict}] ${target.claimText}${quotePart}`.slice(0, 4_000),
			locator: target.locator,
			viewId: "citations",
			recordId: target.id,
			sourceId: target.citationKey,
			requiresUserReview: true,
		};
	}

	getState(callerScope?: {
		readonly projectCwd?: string;
		readonly sessionId?: string;
	}): CitationsViewerState {
		if (!isSameViewerScope(this.scope, callerScope)) {
			throw new Error("Cross-project or cross-session audit read is forbidden");
		}
		const queryLower = this.filterQuery.toLowerCase();
		const filteredClaims = this.claims.filter((c) => {
			if (this.filterVerdict && c.verdict !== this.filterVerdict) return false;
			if (!queryLower) return true;
			return (
				c.claimText.toLowerCase().includes(queryLower) ||
				c.citationKey.toLowerCase().includes(queryLower) ||
				(c.evidenceQuote?.toLowerCase().includes(queryLower) ?? false)
			);
		});
		return {
			viewId: "citations",
			empty: !this.loaded,
			emptyPrompt: EMPTY_SESSION_PROMPT_ZH,
			emptyPromptEn: EMPTY_SESSION_PROMPT_EN,
			revision: this.revision,
			updatedAt: this.updatedAt,
			...(this.scope.projectCwd ? { projectCwd: this.scope.projectCwd } : {}),
			...(this.scope.sessionId ? { sessionId: this.scope.sessionId } : {}),
			title: this.title,
			...(this.manuscriptName ? { manuscriptName: this.manuscriptName } : {}),
			...(this.manuscriptTitle ? { manuscriptTitle: this.manuscriptTitle } : {}),
			...(this.artifactId ? { artifactId: this.artifactId } : {}),
			summary: summarizeClaims(this.claims),
			filter: {
				...(this.filterVerdict ? { verdict: this.filterVerdict } : {}),
				query: this.filterQuery,
			},
			...(this.selectedClaimId ? { selectedClaimId: this.selectedClaimId } : {}),
			claims: filteredClaims,
			references: this.references,
			pages: this.pages,
		};
	}

	clear(callerScope?: { readonly projectCwd?: string; readonly sessionId?: string }): void {
		if (!isSameViewerScope(this.scope, callerScope)) {
			throw new Error("Cross-project or cross-session audit clear is forbidden");
		}
		this.loaded = false;
		this.title = "Citations Audit";
		this.manuscriptName = undefined;
		this.manuscriptTitle = undefined;
		this.artifactId = undefined;
		this.claims = [];
		this.references = [];
		this.pages = [];
		this.selectedClaimId = undefined;
		this.filterVerdict = undefined;
		this.filterQuery = "";
		this.revision += 1;
		this.updatedAt = new Date().toISOString();
		this.events.emit({
			type: "cleared",
			viewId: "citations",
			revision: this.revision,
			updatedAt: this.updatedAt,
		});
	}
}
