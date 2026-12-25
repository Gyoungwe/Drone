import { join } from "node:path";
import type { MemoryProposalListFilter } from "@gyoungwe/drone-contracts/nsh-protocol";
import { createLogger } from "../log";
import { areSameProjectPathsSync } from "../project/project-path";
import type { ToolDefinition } from "../session-engine/sdk";
import type { KeyProtector } from "../storage/host-signing-key";
import { type BundledExtensionPackage, readBundledExtensions } from "./bundled";
import type { CapabilityAcquireBridgeDeps } from "./capability-acquire-bridge";
import { HostCredentialVault } from "./credential-vault";
import type { HarnessDeps, PendingMemoryProposal } from "./harness";
import { HostEventHub } from "./host-events";
import { KnowledgeReader } from "./knowledge-reader";
import type { HostLocalEmbedBridge } from "./local-embed-host";
import { MemoryReceiptLedger, memoryReceiptsPath } from "./memory-receipts";
import type { PdfRenderBridgeOptions } from "./pdf-render-bridge";
import { PiBotsStoreLoader } from "./pi-bots-store";
import { PiCoreLibraryLoader } from "./pi-core-library";

const log = createLogger("harness");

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
	private pdfRender: PdfRenderBridgeOptions | undefined;
	private capabilityAcquire: CapabilityAcquireBridgeDeps | undefined;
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
			recordMemoryAccess: (keys) => {
				void this.piCore
					.lib()
					.then((lib) => {
						if (!lib.recordAccessHits || keys.length === 0) return;
						const dbPath = join(this.options.agentDir(), "memory", ".memory-access-stats.sqlite");
						const now = new Date().toISOString();
						lib.recordAccessHits(
							dbPath,
							keys.map((entryKey) => ({ entryKey, namespace: "global", accessedAt: now })),
						);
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
