import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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
const libCache = new Map<string, Promise<PiInquiryLib | null>>();

export function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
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
	if (ctx.backend.projectTrust && ctx.backend.projectTrust.read(realProjectDir).trusted !== true) {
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
	const rec = asRecord(raw);
	if (!rec) throw new NshHostError("INVALID_ARGUMENT", `${label} params must be an object`);
	const realProjectDir = await deps.resolveSafeProjectDir(ctx, rec.projectDir);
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

export function createResearchLedgerActionHandlers(
	ctx: NshHostContext,
	deps: ResearchLedgerActionDeps,
): Record<string, RpcHandler> {
	return {
		"researchLedger.updateHumanReview": (raw?: unknown) =>
			runLedgerAction(ctx, deps, raw, "updateHumanReview", async (lib, dir, cur, rec) => {
				const out = await lib.applyHumanReview(dir, cur, {
					findingId: typeof rec.findingId === "string" ? rec.findingId : "",
					dataVerified: rec.dataVerified as boolean | undefined,
					interpretationEndorsed: rec.interpretationEndorsed as boolean | undefined,
					note: rec.note as string | undefined,
				});
				return { ledger: out.ledger, result: out.finding };
			}),
		"researchLedger.setScope": (raw?: unknown) =>
			runLedgerAction(ctx, deps, raw, "setScope", async (lib, dir, cur, rec) => {
				const out = await lib.setResearchScope(dir, cur, rec);
				return { ledger: out.ledger, result: out.activeScope };
			}),
		"researchLedger.waiveScopeDrift": (raw?: unknown) =>
			runLedgerAction(ctx, deps, raw, "waiveScopeDrift", (lib, _dir, cur, rec) => {
				const out = lib.applyScopeWaiver(cur, {
					findingId: typeof rec.findingId === "string" ? rec.findingId : "",
					reason: typeof rec.reason === "string" ? rec.reason : "",
					...(rec.forScopeVersion !== undefined ? { forScopeVersion: rec.forScopeVersion as number } : {}),
				});
				return { ledger: out.ledger, result: out.finding };
			}),
	};
}
