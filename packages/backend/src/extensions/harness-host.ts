import { join } from "node:path";
import { createLogger } from "../log";
import type { ToolDefinition } from "../session-engine/sdk";
import { droneDir } from "../storage/drone-dir";
import type { KeyProtector } from "../storage/host-signing-key";
import { type BundledExtensionPackage, readBundledExtensions } from "./bundled";
import type { CapabilityAcquireBridgeDeps } from "./capability-acquire-bridge";
import { HostCredentialVault } from "./credential-vault";
import type { HarnessDeps, PendingMemoryProposal } from "./harness";
import { HostEventHub } from "./host-events";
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
	feedback?: Pick<
		NonNullable<ReturnType<typeof import("./fastbrain").loadFastbrain>>["decisionModel"],
		"recordOutcome"
	>;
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
			join(droneDir(options.agentDir()), "drone-memory-receipts.jsonl"),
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

	listPendingMemoryProposals(): readonly PendingMemoryProposal[] {
		return [...this.proposalSources]
			.flatMap((read) => read())
			.sort((a, b) => a.createdAt - b.createdAt)
			.slice(-50);
	}

	async resolveDecisionOutcome(
		question: import("@drone/shared").DecisionOutcomeQuestion,
		traceId: string,
		outcome: Omit<import("@drone/shared").ResolveDecisionOutcomeInput, "question" | "traceId">,
	): Promise<boolean> {
		if (question === "memory-write-gate.v1")
			this.listPendingMemoryProposals()
				.find((p) => p.traceId === traceId || p.gateTraceId === traceId)
				?.resolve?.();
		return this.feedback?.recordOutcome(question, traceId, outcome) ?? false;
	}

	deps(): HarnessDeps {
		return {
			credentials: this.credentials,
			hostEvents: this.hostEvents,
			tools: this.tools,
			...(this.pdfRender ? { pdfRender: this.pdfRender } : {}),
			...(this.capabilityAcquire ? { capabilityAcquire: this.capabilityAcquire } : {}),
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
