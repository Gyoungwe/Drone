import { existsSync } from "node:fs";
import { join } from "node:path";
import type { MemoryProposalListFilter } from "@gyoungwe/drone-contracts/nsh-protocol";
import { createLogger } from "../log";
import { areSameProjectPathsSync } from "../project/project-path";
import { canonicalProjectId, normalizeProjectId } from "../project-id";
import { resolveGlobalMemoryDir } from "../services/memory-global-dir";
import type { AskUserAutoApplyDeps, MemorySyncBus } from "../services/memory-sync-bus";
import { MEMORY_VECTORS_DB_FILENAME, MemoryVectorCache } from "../services/memory-vector-cache";
import type { ToolDefinition } from "../session-engine/sdk";
import type { KeyProtector } from "../storage/host-signing-key";
import { type BundledExtensionPackage, readBundledExtensions } from "./bundled";
import type { CapabilityAcquireBridgeDeps } from "./capability-acquire-bridge";
import { HostCredentialVault } from "./credential-vault";
import type { HarnessDeps, PendingMemoryProposal } from "./harness";
import type { ResolveRemoteWorkspaceFn } from "./harness-remote-workspace";
import { HostEventHub } from "./host-events";
import { KnowledgeReader } from "./knowledge-reader";
import type { HostLocalEmbedBridge } from "./local-embed-host";
import { createMemoryVectorLookup } from "./memory-host-bridges";
import { MemoryReceiptLedger, memoryReceiptsPath } from "./memory-receipts";
import type { PdfRenderBridgeOptions } from "./pdf-render-bridge";
import { PiBotsStoreLoader } from "./pi-bots-store";
import { PiCoreLibraryLoader } from "./pi-core-library";

const log = createLogger("harness");

function isSafeRelativeAccessPath(raw: string): boolean {
	if (!raw) return false;
	for (let i = 0; i < raw.length; i += 1) {
		const code = raw.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return false;
	}
	const norm = raw.replaceAll("\\", "/");
	if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm)) return false;
	return !norm.split("/").some((seg) => seg === "..");
}

function isForeignAccessCandidate(
	candidate: Record<string, unknown>,
	sessionCwd: string | undefined,
	currentProjectId: string | undefined,
	platform: NodeJS.Platform = process.platform,
): boolean {
	if (candidate.matchedScope === "other-project") return true;
	if (candidate.scope === "project" && candidate.projectScoped === false) return true;
	if ("projectPath" in candidate && candidate.projectPath !== undefined) {
		if (
			typeof candidate.projectPath !== "string" ||
			!candidate.projectPath.trim() ||
			!sessionCwd?.trim() ||
			!areSameProjectPathsSync(candidate.projectPath, sessionCwd, platform)
		) {
			return true;
		}
	}
	if ("projectId" in candidate && candidate.projectId !== undefined && candidate.matchedScope !== "shared") {
		if (
			typeof candidate.projectId !== "string" ||
			!candidate.projectId.trim() ||
			!currentProjectId ||
			candidate.projectId.trim() !== currentProjectId
		) {
			return true;
		}
	}
	return false;
}

export function buildScopedAccessHits(
	keys: readonly string[],
	candidates: readonly Record<string, unknown>[] | undefined,
	sessionCwd: string | undefined,
	accessedAt: string,
	platform: NodeJS.Platform = process.platform,
): Array<{ readonly entryKey: string; readonly namespace: string; readonly accessedAt: string }> {
	const trimmedCwd = sessionCwd?.trim();
	const currentProjectId = trimmedCwd
		? platform === process.platform
			? canonicalProjectId(trimmedCwd)
			: normalizeProjectId(trimmedCwd, platform === "win32" ? "win32" : "posix")
		: undefined;
	const projectNs = currentProjectId ? `project:${currentProjectId}` : undefined;
	const candidateByKey = new Map<string, Record<string, unknown>>();
	const poisonedKeys = new Set<string>();
	for (const item of candidates ?? []) {
		const itemKeys = [item.path, item.id]
			.filter((v): v is string => typeof v === "string")
			.map((v) => v.trim().replaceAll("\\", "/"))
			.filter(Boolean);
		const foreign = isForeignAccessCandidate(item, sessionCwd, currentProjectId, platform);
		for (const k of itemKeys) {
			if (foreign) poisonedKeys.add(k);
			else if (!candidateByKey.has(k)) candidateByKey.set(k, item);
		}
	}
	const hits: Array<{ readonly entryKey: string; readonly namespace: string; readonly accessedAt: string }> =
		[];
	for (const rawKey of keys) {
		const trimmed = rawKey.trim();
		const key = trimmed.replaceAll("\\", "/");
		if (!key || poisonedKeys.has(key)) continue;
		if (key.startsWith("project:") && (!projectNs || !key.startsWith(`${projectNs}:`))) continue;
		const rel =
			projectNs && key.startsWith(`${projectNs}:`)
				? key.slice(projectNs.length + 1)
				: key.startsWith("global:")
					? key.slice("global:".length)
					: key;
		if (!isSafeRelativeAccessPath(rel)) continue;
		const candidate = candidateByKey.get(key);
		if (candidates !== undefined && !candidate) continue;
		const isProjectScoped =
			candidate?.scope === "project" ||
			candidate?.projectScoped === true ||
			candidate?.source === "session" ||
			candidate?.source === "temporal";
		if (isProjectScoped) {
			if (!projectNs) continue;
			hits.push({ entryKey: `${projectNs}:${rel}`, namespace: projectNs, accessedAt });
			continue;
		}
		hits.push({ entryKey: `global:${rel}`, namespace: "global", accessedAt });
	}
	return hits;
}

export interface HarnessHostOptions {
	/** `node_modules` roots of the bundled extensions, first match wins. */
	readonly roots: () => readonly string[];
	readonly agentDir: () => string;
	readonly keyProtector: () => KeyProtector | undefined;
}

/** `<resources>/extension-packages/node_modules` and the harness copy beside it in a packaged app. */
export function packagedExtensionRoots(): string[] {
	const resources = (process as NodeJS.Process & { readonly resourcesPath?: string }).resourcesPath;
	return resources
		? ["extension-packages", "harness-package"].map((dir) => join(resources, dir, "node_modules"))
		: [];
}

/** Host state behind the per-session harness extensions: bundled packages, secrets, grants, events. */
export class HarnessHost {
	readonly hostEvents = new HostEventHub();
	readonly credentials: HostCredentialVault;
	/** App-level `pi-knowledge:read` for session-less pages. */
	readonly knowledge: KnowledgeReader;
	/** pi-core's memory library (V2 记忆栏, memory receipts). */
	readonly piCore = new PiCoreLibraryLoader(() => this.bundled().find((pkg) => pkg.key === "pi-core"));
	/** pi-bots read-only store subpath (roster, handoffs, runs, items, waits). */
	readonly piBots = new PiBotsStoreLoader(() => this.bundled().find((pkg) => pkg.key === "pi-bots"));
	private readonly receipts: MemoryReceiptLedger;
	private readonly proposalSources = new Set<() => PendingMemoryProposal[]>();
	private tools: readonly ToolDefinition[] = [];
	feedback?: Pick<
		NonNullable<ReturnType<typeof import("./fastbrain").loadFastbrain>>["decisionModel"],
		"recordOutcome"
	>;
	localEmbed?: HostLocalEmbedBridge;
	private memorySyncBus: MemorySyncBus | undefined;
	private memoryVectorCache: MemoryVectorCache | undefined;
	private askUserMemory: AskUserAutoApplyDeps | undefined;
	private pdfRender: PdfRenderBridgeOptions | undefined;
	private capabilityAcquire: CapabilityAcquireBridgeDeps | undefined;
	private remoteWorkspaceResolver: ResolveRemoteWorkspaceFn | undefined;
	private packages: BundledExtensionPackage[] | undefined;

	constructor(private readonly options: HarnessHostOptions) {
		this.credentials = new HostCredentialVault(
			join(options.agentDir(), "drone-host-credentials.json"),
			options.keyProtector,
		);
		this.knowledge = new KnowledgeReader({ agentDir: options.agentDir, bundled: () => this.bundled() });
		this.receipts = new MemoryReceiptLedger(
			memoryReceiptsPath(options.agentDir()),
			this.piCore,
			options.agentDir,
		);
	}

	bundled(): BundledExtensionPackage[] {
		this.packages ??= readBundledExtensions(this.options.roots());
		return this.packages;
	}

	setTools(tools: readonly ToolDefinition[]): void {
		this.tools = tools;
	}

	setPdfRender(pdfRender: PdfRenderBridgeOptions | undefined): void {
		this.pdfRender = pdfRender;
	}

	setCapabilityAcquire(capabilityAcquire: CapabilityAcquireBridgeDeps | undefined): void {
		this.capabilityAcquire = capabilityAcquire;
	}

	setMemorySyncBus(memorySyncBus: MemorySyncBus | undefined): void {
		this.memorySyncBus = memorySyncBus;
	}

	setAskUserMemory(askUserMemory: AskUserAutoApplyDeps | undefined): void {
		this.askUserMemory = askUserMemory;
	}

	setRemoteWorkspaceResolver(resolver: ResolveRemoteWorkspaceFn | undefined): void {
		this.remoteWorkspaceResolver = resolver;
	}

	setMemoryVectorCache(cache: MemoryVectorCache | undefined): void {
		this.memoryVectorCache = cache;
	}

	getMemoryVectorCache(createIfMissing = false): MemoryVectorCache | undefined {
		if (this.memoryVectorCache) return this.memoryVectorCache;
		const agentDir = this.options.agentDir();
		if (!createIfMissing && !existsSync(join(agentDir, "drone", MEMORY_VECTORS_DB_FILENAME))) {
			return undefined;
		}
		try {
			this.memoryVectorCache = new MemoryVectorCache(agentDir);
			return this.memoryVectorCache;
		} catch {
			return undefined;
		}
	}

	disposeMemoryVectorCache(): void {
		this.memoryVectorCache?.close();
		this.memoryVectorCache = undefined;
	}

	listPendingMemoryProposals(filter?: MemoryProposalListFilter): readonly PendingMemoryProposal[] {
		if (filter !== undefined && filter !== null && (typeof filter !== "object" || Array.isArray(filter))) {
			return [];
		}
		const all = [...this.proposalSources].flatMap((read) => read());
		const hasSessionFilter = filter != null && "sessionId" in filter && filter.sessionId !== undefined;
		const hasProjectFilter = filter != null && "projectCwd" in filter && filter.projectCwd !== undefined;
		const targetSessionId = typeof filter?.sessionId === "string" ? filter.sessionId.trim() : "";
		const targetProjectCwd = typeof filter?.projectCwd === "string" ? filter.projectCwd.trim() : "";
		const filtered = all.filter((proposal) => {
			if (hasSessionFilter) {
				if (!targetSessionId || proposal.legacyUnscoped) return false;
				const sourceSessionId = proposal.sourceSessionId?.trim() || "";
				if (!sourceSessionId || sourceSessionId !== targetSessionId) return false;
				if (hasProjectFilter) {
					return (
						Boolean(targetProjectCwd) &&
						Boolean(proposal.sourceProjectCwd) &&
						areSameProjectPathsSync(proposal.sourceProjectCwd ?? "", targetProjectCwd)
					);
				}
				return true;
			}
			if (hasProjectFilter) {
				if (!targetProjectCwd || proposal.legacyUnscoped || !proposal.sourceProjectCwd) return false;
				return areSameProjectPathsSync(proposal.sourceProjectCwd, targetProjectCwd);
			}
			if (filter?.includeLegacy === false && proposal.legacyUnscoped) return false;
			return true;
		});
		return filtered.sort((a, b) => a.createdAt - b.createdAt).slice(-50);
	}

	async resolveDecisionOutcome(
		question: import("@drone/shared").DecisionOutcomeQuestion,
		traceId: string,
		outcome: Omit<import("@drone/shared").ResolveDecisionOutcomeInput, "question" | "traceId">,
	): Promise<boolean> {
		if (question === "memory-write-gate.v1") {
			for (const read of this.proposalSources) {
				const match = read().find((p) => p.traceId === traceId || p.gateTraceId === traceId);
				if (match) {
					match.resolve?.();
					break;
				}
			}
		}
		return this.feedback?.recordOutcome(question, traceId, outcome) ?? false;
	}

	deps(): HarnessDeps {
		return {
			credentials: this.credentials,
			hostEvents: this.hostEvents,
			tools: this.tools,
			...(this.pdfRender ? { pdfRender: this.pdfRender } : {}),
			...(this.capabilityAcquire ? { capabilityAcquire: this.capabilityAcquire } : {}),
			...(this.localEmbed ? { localEmbed: this.localEmbed } : {}),
			...(this.memorySyncBus ? { memorySyncBus: this.memorySyncBus } : {}),
			...(this.askUserMemory ? { askUserMemory: this.askUserMemory } : {}),
			...(this.remoteWorkspaceResolver ? { resolveRemoteWorkspace: this.remoteWorkspaceResolver } : {}),
			agentDir: this.options.agentDir(),
			memoryVectorLookup: createMemoryVectorLookup(() => this.getMemoryVectorCache()),
			recordMemoryAccess: (keys, candidates, sessionCwd) => {
				void this.piCore
					.lib()
					.then((lib) => {
						if (!lib.recordAccessHits || keys.length === 0) return;
						const globalDir = resolveGlobalMemoryDir({ agentDir: this.options.agentDir() });
						const dbPath = join(globalDir, ".memory-access-stats.sqlite");
						const now = new Date().toISOString();
						const hits = buildScopedAccessHits(keys, candidates, sessionCwd, now);
						if (hits.length > 0) lib.recordAccessHits(dbPath, hits);
					})
					.catch(() => undefined);
			},
			watchProposals: (read) => {
				this.proposalSources.add(read);
				return () => this.proposalSources.delete(read);
			},
			onMemoryChanged: (sessionId, cwd, change) => {
				void this.receipts
					.record(sessionId, cwd, change)
					.catch((error) => log.warn("memory receipt not recorded", { sessionId, error: String(error) }));
			},
		};
	}
}
