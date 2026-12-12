import { join } from "node:path";
import type { CorpusOutcome } from "../decisions/corpus-store";
import type { DecisionPoint } from "../decisions/decision-point";
import type { DecisionQuestionId } from "../decisions/questions";
import { createLogger } from "../log";
import { canonical, createProjectRoster } from "../project/project-roster";
import { loadProjectSpaceAliases } from "../project/project-space";
import type { ToolDefinition } from "../session-engine/sdk";
import { droneDir } from "../storage/drone-dir";
import type { KeyProtector } from "../storage/host-signing-key";
import { type BundledExtensionPackage, readBundledExtensions } from "./bundled";
import { HostCredentialVault } from "./credential-vault";
import type { HarnessDeps } from "./harness";
import type { PendingMemoryProposal } from "./harness-decision-bridge";
import { HostEventHub } from "./host-events";
import type { JevHostDecisionModel } from "./jev-host-awareness";
import { KnowledgeReader } from "./knowledge-reader";
import { MemoryReceiptLedger } from "./memory-receipts";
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
	private decisionModel:
		| (JevHostDecisionModel & Partial<Pick<DecisionPoint, "recordExternalDecision" | "recordOutcome">>)
		| undefined;
	private pdfRender: PdfRenderBridgeOptions | undefined;
	private packages: BundledExtensionPackage[] | undefined;

	constructor(private readonly options: HarnessHostOptions) {
		this.credentials = new HostCredentialVault(
			join(options.agentDir(), "drone-host-credentials.json"),
			options.keyProtector,
		);
		this.knowledge = new KnowledgeReader({ agentDir: options.agentDir, bundled: () => this.bundled() });
		this.receipts = new MemoryReceiptLedger(
			join(droneDir(options.agentDir()), "drone-memory-receipts.jsonl"),
			this.piCore,
		);
	}

	bundled(): BundledExtensionPackage[] {
		this.packages ??= readBundledExtensions(this.options.roots());
		return this.packages;
	}

	setTools(tools: readonly ToolDefinition[]): void {
		this.tools = tools;
	}

	setDecisionModel(
		decisionModel: JevHostDecisionModel &
			Partial<Pick<DecisionPoint, "recordExternalDecision" | "recordOutcome">>,
	): void {
		this.decisionModel = decisionModel;
	}

	setPdfRender(pdfRender: PdfRenderBridgeOptions | undefined): void {
		this.pdfRender = pdfRender;
	}

	listPendingMemoryProposals(): readonly PendingMemoryProposal[] {
		return [...this.proposalSources]
			.flatMap((read) => read())
			.sort((a, b) => a.createdAt - b.createdAt)
			.slice(-50);
	}

	async resolveDecisionOutcome(
		question: DecisionQuestionId,
		traceId: string,
		outcome: Omit<CorpusOutcome, "licenseTier">,
	): Promise<boolean> {
		if (question === "memory-write-gate.v1")
			this.listPendingMemoryProposals()
				.find((p) => p.traceId === traceId)
				?.resolve?.();
		if (!this.decisionModel?.recordOutcome) return false;
		return this.decisionModel.recordOutcome(question, traceId, outcome);
	}

	deps(): HarnessDeps {
		return {
			credentials: this.credentials,
			hostEvents: this.hostEvents,
			tools: this.tools,
			knowledge: this.knowledge,
			projectAliases: (cwd, projectTrusted) =>
				loadProjectSpaceAliases(cwd, {
					isTrusted: (root) => projectTrusted && canonical(cwd) === root,
					isRegistered: createProjectRoster({
						agentDir: this.options.agentDir(),
						listSessionCwds: async () => [],
					}).isRegistered,
				}),
			...(this.decisionModel ? { decisionModel: this.decisionModel } : {}),
			...(this.pdfRender ? { pdfRender: this.pdfRender } : {}),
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
