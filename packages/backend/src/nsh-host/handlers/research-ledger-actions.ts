import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import type {
	ActiveResearchScope,
	EvidenceFourFacts,
	ExecutionFactStatus,
	ExplanationFactStatus,
	FileFreshnessStatus,
	FindingFreshnessEval,
	FindingScopeStamp,
	HumanReviewValidity,
	PendingScopeChange,
	ResearchLedgerFinding,
	ResearchLedgerNullCheck,
	ResearchLedgerSnapshot,
	ResearchLedgerTrackedFileRole,
	ResearchLedgerUpdateHumanReviewParams,
	ResearchLedgerVerdict,
	ResearchLedgerWaiveScopeDriftParams,
	TrackedFileDigest,
} from "@gyoungwe/drone-contracts/nsh-protocol";
import { defaultExtensionRoots } from "../../extensions/pi-bots-bridge";
import { type NshHostContext, NshHostError, type RpcHandler } from "../types";

export interface PiInquiryFreshnessReport {
	readonly freshnessByFindingId: Readonly<Record<string, FindingFreshnessEval>>;
	readonly humanReviewValidityByFindingId: Readonly<Record<string, HumanReviewValidity>>;
	readonly pendingScopeChange: PendingScopeChange | null;
	readonly driftWarnings: readonly string[];
}

export interface PiInquiryLib {
	evaluateLedgerFreshness(
		cwd: string,
		ledger: ResearchLedgerSnapshot | null,
	): Promise<PiInquiryFreshnessReport>;
	setResearchScope(
		cwd: string,
		cur: ResearchLedgerSnapshot,
		input: Record<string, unknown>,
	): Promise<{ readonly ledger: ResearchLedgerSnapshot; readonly activeScope: ActiveResearchScope }>;
	applyHumanReview(
		cwd: string,
		cur: ResearchLedgerSnapshot,
		input: Omit<ResearchLedgerUpdateHumanReviewParams, "projectDir"> & { readonly now?: string },
	): Promise<{ readonly ledger: ResearchLedgerSnapshot; readonly finding: ResearchLedgerFinding }>;
	applyScopeWaiver(
		cur: ResearchLedgerSnapshot,
		input: Omit<ResearchLedgerWaiveScopeDriftParams, "projectDir"> & { readonly now?: string },
	): { readonly ledger: ResearchLedgerSnapshot; readonly finding: ResearchLedgerFinding };
	mutateResearchLedger<T>(
		cwd: string,
		mutator: (
			cur: ResearchLedgerSnapshot,
		) =>
			| Promise<{ readonly ledger: ResearchLedgerSnapshot; readonly result: T }>
			| { readonly ledger: ResearchLedgerSnapshot; readonly result: T },
	): Promise<{ readonly ledger: ResearchLedgerSnapshot; readonly result: T; readonly path: string }>;
	collectTrackedDigests(
		cwd: string,
		entries: ReadonlyArray<{ readonly path: string; readonly role: ResearchLedgerTrackedFileRole }>,
		now?: string,
	): Promise<{
		readonly trackedFiles: readonly TrackedFileDigest[];
		readonly fileFreshness: FileFreshnessStatus;
	}>;
	createFindingScopeStamp(scope: ActiveResearchScope | undefined, now: string): FindingScopeStamp | undefined;
	resolveEvidenceFourFacts(options: {
		readonly verifiedExecution?: ExecutionFactStatus;
		readonly fileFreshness: FileFreshnessStatus;
		readonly hasTrackedFiles: boolean;
		readonly scientificVerdict?: ResearchLedgerVerdict;
		readonly nullChecks: readonly ResearchLedgerNullCheck[];
		readonly hypothesisId?: string;
		readonly explanation: ExplanationFactStatus;
	}): EvidenceFourFacts;
	nextLedgerId(prefix: string, existing: ReadonlyArray<{ readonly id: string }>): string;
	createEmptyResearchLedger(cwd: string, now?: string): ResearchLedgerSnapshot;
	readResearchLedger(cwd: string, useCache?: boolean): Promise<ResearchLedgerSnapshot | null>;
}

export interface ResearchLedgerActionDeps {
	readonly resolveSafeProjectDir: (ctx: NshHostContext, rawProjectDir: unknown) => Promise<string>;
	readonly ensureWatch: (realProjectDir: string) => void;
}

const PI_INQUIRY_SEGMENTS = ["@gyoungwe", "pi-inquiry", "dist", "lib.mjs"] as const;
const FORBIDDEN_KEYS = ["__proto__", "constructor", "prototype"] as const;
const MAX_SCOPE_MANIFEST_PATHS = 32;
const MAX_MANIFEST_PATH_CHARS = 512;
const libCache = new Map<string, Promise<PiInquiryLib | null>>();

export function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

export function ownProp(rec: Record<string, unknown>, key: string): unknown {
	return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

export function assertPlainRecord(value: unknown, label: string): Record<string, unknown> {
	const rec = asRecord(value);
	if (!rec) throw new NshHostError("INVALID_ARGUMENT", `${label} must be an object`);
	for (const key of FORBIDDEN_KEYS) {
		if (Object.hasOwn(rec, key)) {
			throw new NshHostError("INVALID_ARGUMENT", `Forbidden key in ${label}: ${key}`);
		}
	}
	return rec;
}

function assertCleanOptionalText(raw: unknown, field: string, allowTabNewline = true): string | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "string") throw new NshHostError("INVALID_ARGUMENT", `${field} must be a string`);
	if (hasControlChar(raw, { allowTabNewline })) {
		throw new NshHostError("INVALID_ARGUMENT", `${field} contains invalid control characters`);
	}
	return raw;
}

function assertCleanFindingId(raw: unknown): string {
	if (typeof raw !== "string" || !raw.trim() || raw.length > 32 || hasControlChar(raw)) {
		throw new NshHostError("INVALID_ARGUMENT", "findingId must be a valid non-empty identifier");
	}
	return raw.trim();
}

function parseManifestPaths(raw: unknown): readonly string[] | undefined {
	if (raw === undefined) return undefined;
	if (!Array.isArray(raw)) throw new NshHostError("INVALID_ARGUMENT", "manifestPaths must be an array");
	if (raw.length > MAX_SCOPE_MANIFEST_PATHS) {
		throw new NshHostError(
			"INVALID_ARGUMENT",
			`manifestPaths exceeds maximum of ${MAX_SCOPE_MANIFEST_PATHS} entries`,
		);
	}
	return raw.map((entry, idx) => {
		if (
			typeof entry !== "string" ||
			!entry.trim() ||
			entry.length > MAX_MANIFEST_PATH_CHARS ||
			hasControlChar(entry)
		) {
			throw new NshHostError("INVALID_ARGUMENT", `manifestPaths[${idx}] must be a valid relative path`);
		}
		return entry.trim();
	});
}

function findPiInquiryLibPath(extensionRoots?: readonly string[]): string | null {
	const roots = extensionRoots?.length ? extensionRoots : defaultExtensionRoots();
	return roots.map((r) => join(r, ...PI_INQUIRY_SEGMENTS)).find((p) => existsSync(p)) ?? null;
}

function isPiInquiryLib(mod: unknown): mod is PiInquiryLib {
	const rec = asRecord(mod);
	return (
		rec !== null &&
		[
			"evaluateLedgerFreshness",
			"setResearchScope",
			"applyHumanReview",
			"applyScopeWaiver",
			"mutateResearchLedger",
		].every((k) => typeof rec[k] === "function")
	);
}

/** Dynamically loads the staged `@gyoungwe/pi-inquiry` library; returns null in zero-domain mode. */
export async function loadPiInquiryLib(extensionRoots?: readonly string[]): Promise<PiInquiryLib | null> {
	const libPath = findPiInquiryLibPath(extensionRoots);
	if (!libPath) return null;
	const cached = libCache.get(libPath);
	if (cached) return cached;
	const pending = import(/* @vite-ignore */ pathToFileURL(libPath).href)
		.then((mod) => (isPiInquiryLib(mod) ? mod : null))
		.catch(() => null);
	libCache.set(libPath, pending);
	return pending;
}

export async function requirePiInquiryLib(extensionRoots?: readonly string[]): Promise<PiInquiryLib> {
	const lib = await loadPiInquiryLib(extensionRoots);
	if (!lib) throw new NshHostError("SERVICE_UNAVAILABLE", "pi-inquiry extension library is unavailable");
	return lib;
}

export function assertProjectTrusted(ctx: NshHostContext, realProjectDir: string): void {
	if (ctx.backend.projectTrust?.read(realProjectDir).trusted !== true) {
		throw new NshHostError("PROJECT_UNTRUSTED", "Project is not trusted");
	}
}

export function emitLedgerUpdated(
	ctx: NshHostContext,
	realProjectDir: string,
	snapshot: ResearchLedgerSnapshot | null,
): void {
	ctx.emitEvent({
		type: "research_ledger_updated",
		projectDir: realProjectDir,
		updatedAt: Date.now(),
		snapshot,
	});
}

export async function enrichLedgerSnapshot(
	realProjectDir: string,
	snapshot: ResearchLedgerSnapshot,
	extensionRoots?: readonly string[],
): Promise<ResearchLedgerSnapshot> {
	const lib = await loadPiInquiryLib(extensionRoots);
	const report = lib
		? await lib.evaluateLedgerFreshness(realProjectDir, snapshot)
		: {
				freshnessByFindingId: {},
				humanReviewValidityByFindingId: {},
				pendingScopeChange: null,
				driftWarnings: [],
			};
	return { ...snapshot, ...report };
}

export function mapLedgerActionError(err: unknown): never {
	if (err instanceof NshHostError) throw err;
	const msg = err instanceof Error ? err.message : String(err);
	throw new NshHostError(/finding not found|not found/i.test(msg) ? "NOT_FOUND" : "INVALID_ARGUMENT", msg);
}

async function runLedgerAction(
	ctx: NshHostContext,
	deps: ResearchLedgerActionDeps,
	raw: unknown,
	label: string,
	mutate: (
		lib: PiInquiryLib,
		dir: string,
		cur: ResearchLedgerSnapshot,
		rec: Record<string, unknown>,
	) =>
		| Promise<{ readonly ledger: ResearchLedgerSnapshot; readonly result: unknown }>
		| { readonly ledger: ResearchLedgerSnapshot; readonly result: unknown },
): Promise<ResearchLedgerSnapshot> {
	const rec = assertPlainRecord(raw, `${label} params`);
	const realProjectDir = await deps.resolveSafeProjectDir(ctx, ownProp(rec, "projectDir"));
	assertProjectTrusted(ctx, realProjectDir);
	const lib = await requirePiInquiryLib(ctx.extensionRoots);
	try {
		const { ledger } = await lib.mutateResearchLedger(realProjectDir, (cur) =>
			mutate(lib, realProjectDir, cur, rec),
		);
		const enriched = await enrichLedgerSnapshot(realProjectDir, ledger, ctx.extensionRoots);
		deps.ensureWatch(realProjectDir);
		emitLedgerUpdated(ctx, realProjectDir, enriched);
		return enriched;
	} catch (err) {
		mapLedgerActionError(err);
	}
}

function parseHumanReviewInput(rec: Record<string, unknown>) {
	const findingId = assertCleanFindingId(ownProp(rec, "findingId"));
	const dataVerified = ownProp(rec, "dataVerified");
	const interpretationEndorsed = ownProp(rec, "interpretationEndorsed");
	if (dataVerified !== undefined && typeof dataVerified !== "boolean") {
		throw new NshHostError("INVALID_ARGUMENT", "dataVerified must be a boolean");
	}
	if (interpretationEndorsed !== undefined && typeof interpretationEndorsed !== "boolean") {
		throw new NshHostError("INVALID_ARGUMENT", "interpretationEndorsed must be a boolean");
	}
	const note = assertCleanOptionalText(ownProp(rec, "note"), "note");
	return {
		findingId,
		...(dataVerified !== undefined ? { dataVerified } : {}),
		...(interpretationEndorsed !== undefined ? { interpretationEndorsed } : {}),
		...(note !== undefined ? { note } : {}),
	};
}

function parseSetScopeInput(rec: Record<string, unknown>): Record<string, unknown> {
	const cohortLabel = assertCleanOptionalText(ownProp(rec, "cohortLabel"), "cohortLabel", false);
	if (!cohortLabel?.trim()) {
		throw new NshHostError("INVALID_ARGUMENT", "cohortLabel is required");
	}
	const comparisonSpec = assertCleanOptionalText(ownProp(rec, "comparisonSpec"), "comparisonSpec");
	const inclusionCriteria = assertCleanOptionalText(ownProp(rec, "inclusionCriteria"), "inclusionCriteria");
	const updatedReason = assertCleanOptionalText(ownProp(rec, "updatedReason"), "updatedReason");
	const manifestPaths = parseManifestPaths(ownProp(rec, "manifestPaths"));
	return {
		cohortLabel,
		...(comparisonSpec !== undefined ? { comparisonSpec } : {}),
		...(inclusionCriteria !== undefined ? { inclusionCriteria } : {}),
		...(updatedReason !== undefined ? { updatedReason } : {}),
		...(manifestPaths !== undefined ? { manifestPaths } : {}),
	};
}

function parseWaiveInput(rec: Record<string, unknown>, cur: ResearchLedgerSnapshot) {
	const findingId = assertCleanFindingId(ownProp(rec, "findingId"));
	const reason = assertCleanOptionalText(ownProp(rec, "reason"), "reason");
	if (!reason?.trim()) throw new NshHostError("INVALID_ARGUMENT", "reason is required");
	const rawVer = ownProp(rec, "forScopeVersion");
	if (rawVer !== undefined) {
		if (typeof rawVer !== "number" || !Number.isSafeInteger(rawVer) || rawVer < 1) {
			throw new NshHostError("INVALID_ARGUMENT", "forScopeVersion must be a positive integer");
		}
		if (!cur.activeScope || rawVer !== cur.activeScope.scopeVersion) {
			throw new NshHostError(
				"INVALID_ARGUMENT",
				"forScopeVersion must match the current active scopeVersion",
			);
		}
	}
	return { findingId, reason, ...(rawVer !== undefined ? { forScopeVersion: rawVer } : {}) };
}

export function createResearchLedgerActionHandlers(
	ctx: NshHostContext,
	deps: ResearchLedgerActionDeps,
): Record<string, RpcHandler> {
	return {
		"researchLedger.updateHumanReview": (raw?: unknown) =>
			runLedgerAction(ctx, deps, raw, "updateHumanReview", async (lib, dir, cur, rec) => {
				const out = await lib.applyHumanReview(dir, cur, parseHumanReviewInput(rec));
				return { ledger: out.ledger, result: out.finding };
			}),
		"researchLedger.setScope": (raw?: unknown) =>
			runLedgerAction(ctx, deps, raw, "setScope", async (lib, dir, cur, rec) => {
				const out = await lib.setResearchScope(dir, cur, parseSetScopeInput(rec));
				return { ledger: out.ledger, result: out.activeScope };
			}),
		"researchLedger.waiveScopeDrift": (raw?: unknown) =>
			runLedgerAction(ctx, deps, raw, "waiveScopeDrift", (lib, _dir, cur, rec) => {
				const out = lib.applyScopeWaiver(cur, parseWaiveInput(rec, cur));
				return { ledger: out.ledger, result: out.finding };
			}),
	};
}
