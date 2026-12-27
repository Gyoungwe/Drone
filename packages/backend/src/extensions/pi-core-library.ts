import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { UsageStatsSnapshot } from "@gyoungwe/drone-contracts";
import type { MemoryArchiveEntry, UsageCategory } from "@gyoungwe/drone-contracts/nsh-protocol";
import { type BundledExtensionPackage, readBundledExtensions } from "./bundled";

/**
 * pi-core's package-root library (README "Contract with Drone"): reads and writes the same memory
 * files as its `memory_save`, needs no session, registers nothing; changes are made as the user.
 * Only the members the host calls are typed here; pi-core owns the full schema.
 */
export interface PiCoreLocation {
	readonly layer: "project" | "global";
	readonly projectPath?: string;
	readonly globalDir?: string | null;
}

type PiCoreMemorySourceKind = "doi" | "zotero" | "wiki" | "handoff" | "artifact" | "url" | "note";

interface PiCoreMemorySource {
	kind: PiCoreMemorySourceKind;
	ref: string;
	label?: string;
}

interface PiCoreMemorySourceQuery {
	kind?: PiCoreMemorySourceKind;
	ref: string;
}

export interface PiCoreEntry {
	file: string;
	name: string;
	description: string;
	type: string;
	body: string;
	author: string | null;
	claim: "fact" | "judgment" | null;
	host?: string | null;
	editedByUser?: boolean;
	locked?: boolean;
	sources?: PiCoreMemorySource[];
	externallyModified: boolean;
	hash: string;
}

export interface PiCoreRevision {
	id: number;
	at: string;
	actor: string | null;
	/** `save` (create when `before` is null, edit otherwise), `forget` or `undo`. */
	action: string;
	file: string;
	before: string | null;
	afterHash: string | null;
}

interface PiCoreChange {
	revisionId: number;
	file: string;
	hash: string | null;
}

interface PiCoreUserInput {
	type: string;
	name: string;
	description?: string;
	body: string;
	claim?: "fact" | "judgment";
	host?: string;
	sources?: readonly PiCoreMemorySource[];
	file?: string;
}

export type PiCoreMemoryProposalType = "user" | "feedback" | "project" | "reference";
export type PiCoreMemoryProposalBasis = "user-stated" | "ask-user-confirmed";

export interface PiCorePendingMemoryProposal {
	readonly traceId: string;
	readonly gateTraceId?: string;
	readonly name: string;
	readonly body: string;
	readonly basis?: PiCoreMemoryProposalBasis;
	readonly userQuote?: string;
	readonly sourceSessionId?: string;
	readonly sourceProjectCwd?: string;
	readonly suggestedType?: PiCoreMemoryProposalType;
	readonly suggestedLayer?: "project" | "global";
	readonly host?: string;
}

export type PiCoreGroomAction = "merge" | "supersede" | "compress";

export interface PiCoreGroomDiffItem {
	readonly file: string;
	readonly before: string;
	readonly after: string | null;
}

export interface PiCoreGroomSuggestion {
	readonly id: string;
	readonly action: PiCoreGroomAction;
	readonly title: string;
	readonly reason: string;
	readonly type?: PiCoreMemoryProposalType;
	readonly host?: string | null;
	readonly affectedFiles: readonly string[];
	readonly baselines: readonly { readonly file: string; readonly hash: string }[];
	readonly baselineHash: string;
	readonly userProtected: boolean;
	readonly before?: string;
	readonly after?: string;
	readonly result: {
		readonly file: string;
		readonly name: string;
		readonly description: string;
		readonly body: string;
	} | null;
	readonly removes: readonly string[];
	readonly diff: readonly PiCoreGroomDiffItem[];
}

export interface PiCoreGroomPreviewResult {
	readonly v: 1;
	readonly layer: "project" | "global";
	readonly suggestions: readonly PiCoreGroomSuggestion[];
}

export interface PiCoreGroomApplyInput {
	readonly id: string;
	readonly baselineHash: string;
}

export interface PiCoreGroomApplyResult {
	readonly v: 1;
	readonly applied: true;
	readonly id: string;
	readonly action: PiCoreGroomAction;
	readonly affectedFiles: readonly string[];
	readonly revisionIds: readonly number[];
	readonly changes: readonly PiCoreChange[];
}

export interface PiCoreMemoryProposalResolutionEntry {
	readonly v: 1;
	readonly traceId: string;
	readonly choice: "project" | "global" | "discard";
	readonly gateTraceId?: string;
}

export interface PiCoreResolveMemoryProposalInput {
	readonly proposal: PiCorePendingMemoryProposal;
	readonly choice: "project" | "global" | "discard";
	readonly projectPath: string;
	readonly globalDir?: string | null;
	readonly type?: PiCoreMemoryProposalType;
	readonly editedName?: string;
	readonly editedBody?: string;
	readonly idempotencyKey?: string;
	readonly events?: {
		emit(topic: string, payload: unknown): void;
	};
	readonly appendResolution?: (entry: PiCoreMemoryProposalResolutionEntry) => void;
}

export interface PiCoreResolveMemoryProposalResult {
	readonly traceId: string;
	readonly choice: "project" | "global" | "discard";
	readonly gateTraceId?: string;
	readonly userAction: "accepted" | "edited" | "rejected";
	readonly outcomeEmitted: boolean;
	readonly saved?: {
		readonly layer: "project" | "global";
		readonly file: string;
		readonly revisionId: number;
	};
}

export interface PiCoreCoreProfileItem {
	readonly id: string;
	readonly locked: boolean;
	readonly category: string;
	readonly origin: string;
	readonly updatedAt: string;
	readonly text: string;
}

export interface PiCoreDemotedCoreItem {
	readonly item: PiCoreCoreProfileItem;
	readonly file: string;
	readonly archiveId: string;
}

export interface PiCoreDemoteCoreProfileOptions {
	readonly actor?: string;
	readonly undoGroupId?: string;
	readonly name?: string;
}

export interface PiCoreMemoryWriteValidationResult {
	readonly ok: boolean;
	readonly category?: "credential" | "unicode" | "tag";
	readonly reason?: string;
}

export interface PiCoreLibrary {
	readonly FASTBRAIN_OUTCOME_TOPIC?: string;
	projectMemoryCount(projectPath: string): number;
	copyProjectMemories(source: string, target: string): number;
	listMemories(location: PiCoreLocation): { entries: PiCoreEntry[] };
	saveMemoryAsUser(location: PiCoreLocation, input: PiCoreUserInput): PiCoreChange;
	forgetMemoryAsUser(location: PiCoreLocation, file: string): PiCoreChange | null;
	undoMemoryRevision(location: PiCoreLocation, revisionId: number): PiCoreChange;
	memoryHistory(location: PiCoreLocation, file?: string): { revisions: PiCoreRevision[] };
	findMemoriesBySource(
		location: PiCoreLocation,
		query: PiCoreMemorySourceQuery,
	): { v: 1; layer: "project" | "global"; matches: PiCoreEntry[] };
	listPendingMemoryProposals?(
		branch: readonly { readonly type?: string; readonly customType?: string; readonly data?: unknown }[],
	): PiCorePendingMemoryProposal[];
	resolveMemoryProposal?(input: PiCoreResolveMemoryProposalInput): PiCoreResolveMemoryProposalResult;
	groomPreview?(location: PiCoreLocation, options?: { readonly limit?: number }): PiCoreGroomPreviewResult;
	groomApply?(location: PiCoreLocation, input: PiCoreGroomApplyInput): PiCoreGroomApplyResult;
	readUsageStats?(filePath?: string, maxEntries?: number, now?: Date): UsageStatsSnapshot;
	mutateUsageStats?(
		filePath: string,
		maxEntries: number,
		now: Date,
		mutator: (snapshot: UsageStatsSnapshot) => void,
	): UsageStatsSnapshot;
	recordUsageStat?(
		category: UsageCategory,
		name: string,
		options?: { filePath?: string; now?: Date; maxEntries?: number },
	): UsageStatsSnapshot;
	resetUsageStats?(
		category?: UsageCategory | "all",
		options?: { filePath?: string; now?: Date; maxEntries?: number },
	): UsageStatsSnapshot;
	recordAccessHits?(
		dbPath: string,
		hits: readonly { readonly entryKey: string; readonly namespace: string; readonly accessedAt?: string }[],
	): { readonly ok: boolean; readonly updated: number; readonly error?: string };
	readCoreProfile?(location: PiCoreLocation): { readonly items: readonly PiCoreCoreProfileItem[] };
	upsertCoreProfile?(
		location: PiCoreLocation,
		input: Record<string, unknown>,
		options?: { readonly actor?: string },
	): {
		readonly item: PiCoreCoreProfileItem;
		readonly demoted?: { readonly file: string; readonly archiveId: string };
	};
	removeCoreProfileItem?(location: PiCoreLocation, id: string, actor?: string): PiCoreCoreProfileItem | null;
	demoteCoreProfileItem?(
		location: PiCoreLocation,
		id: string,
		options?: PiCoreDemoteCoreProfileOptions,
	): PiCoreDemotedCoreItem | null;
	toggleCoreProfileLock?(location: PiCoreLocation, id: string, locked: boolean): PiCoreCoreProfileItem;
	toggleMemoryLock?(
		location: PiCoreLocation,
		file: string,
		locked: boolean,
	): { readonly file: string; readonly locked: boolean };
	listArchiveEntries?(
		dir: string,
		options?: { readonly limit?: number },
	): readonly Omit<MemoryArchiveEntry, "layer" | "projectCwd">[];
	restoreArchiveEntry?(
		dir: string,
		archiveId: string,
		actor?: string,
	): { readonly file: string; readonly alreadyPresent?: boolean };
	restoreArchiveGroup?(
		dir: string,
		undoGroupId: string,
		actor?: string,
	): { readonly restoredFiles: readonly string[] };
	overlapsLockedRuleText?(candidateText: string, ruleText: string): boolean;
	validateMemoryWrite?(fields: {
		readonly name?: string;
		readonly description?: string;
		readonly body?: string;
	}): PiCoreMemoryWriteValidationResult;
	readonly SLEEP_HYGIENE_STATE_FILE?: string;
	readSleepHygieneState?(statePath: string): unknown;
	shouldRunSleepHygiene?(
		state: unknown,
		now?: Date,
		options?: { readonly catchUpAfterMs?: number; readonly force?: boolean },
	): { readonly due?: boolean; readonly shouldRun?: boolean; readonly reason?: string };
	runSleepHygiene?(options: {
		readonly location: PiCoreLocation;
		readonly embedTexts?: (
			texts: readonly string[],
			options: { readonly role: "passage" },
		) => Promise<{
			readonly vectors: readonly Float32Array[];
			readonly fingerprint: string;
			readonly dimension: number;
		}>;
		readonly enableL3GrayZone?: boolean;
		readonly now?: Date;
	}): Promise<unknown>;
}

async function importLibrary(pkg: BundledExtensionPackage): Promise<PiCoreLibrary> {
	const manifest = JSON.parse(await readFile(join(pkg.root, "package.json"), "utf8")) as {
		exports?: { "."?: { import?: string; default?: string } };
		main?: string;
	};
	const entry = manifest.exports?.["."]?.import ?? manifest.exports?.["."]?.default ?? manifest.main;
	if (!entry) throw new Error("pi-core has no library export");
	return (await import(pathToFileURL(join(pkg.root, entry)).href)) as PiCoreLibrary;
}

/** Anything that hands out the library (the loader below, or a test double). */
export interface PiCoreSource {
	lib(): Promise<PiCoreLibrary>;
}

/** Loads the bundled pi-core library once; never an extension entry. */
export class PiCoreLibraryLoader implements PiCoreSource {
	private library: Promise<PiCoreLibrary> | undefined;

	constructor(private readonly piCore: () => BundledExtensionPackage | undefined) {}

	lib(): Promise<PiCoreLibrary> {
		if (this.library) return this.library;
		const pkg = this.piCore();
		if (!pkg) return Promise.reject(new Error("pi-core is not bundled"));
		this.library = importLibrary(pkg);
		return this.library;
	}
}

const cachedByRoot = new Map<string, Promise<PiCoreLibrary | undefined>>();

/** Load bundled `@gyoungwe/pi-core` library when present in `extensionRoots` (returns `undefined` in zero-domain mode). */
export function loadBundledPiCoreLibrary(
	extensionRoots: readonly string[] | undefined,
): Promise<PiCoreLibrary | undefined> {
	const pkg = extensionRoots?.length
		? readBundledExtensions(extensionRoots).find((entry) => entry.key === "pi-core")
		: undefined;
	if (!pkg) return Promise.resolve(undefined);
	const cached = cachedByRoot.get(pkg.root);
	if (cached) return cached;
	const loading = importLibrary(pkg).catch(() => {
		cachedByRoot.delete(pkg.root);
		return undefined;
	});
	cachedByRoot.set(pkg.root, loading);
	return loading;
}
