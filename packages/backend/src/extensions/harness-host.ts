import { join } from "node:path";
import { TaskAuthorizations } from "@gyoungwe/drone-harness";
import { createLogger } from "../log";
import type { ToolDefinition } from "../session-engine/sdk";
import { droneDir } from "../storage/drone-dir";
import type { KeyProtector } from "../storage/host-signing-key";
import { type BundledExtensionPackage, readBundledExtensions } from "./bundled";
import { HostCredentialVault } from "./credential-vault";
import type { HarnessDeps } from "./harness";
import { HostEventHub } from "./host-events";
import { KnowledgeReader } from "./knowledge-reader";
import { MemoryReceiptLedger } from "./memory-receipts";
import { PiBotsStoreLoader } from "./pi-bots-store";
import { PiCoreLibraryLoader } from "./pi-core-library";

const log = createLogger("harness");

export interface HarnessHostOptions {
	/** `node_modules` roots of the bundled extensions, first match wins. */
	readonly roots: () => readonly string[];
	readonly agentDir: () => string;
	readonly keyProtector: () => KeyProtector | undefined;
	readonly onDecision?: (sessionId: string, record: Record<string, unknown>) => void;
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
	readonly authorizations = new TaskAuthorizations();
	readonly credentials: HostCredentialVault;
	/** App-level `pi-knowledge:read` for session-less pages. */
	readonly knowledge: KnowledgeReader;
	/** pi-core's memory library (V2 记忆栏, memory receipts). */
	readonly piCore = new PiCoreLibraryLoader(() => this.bundled().find((pkg) => pkg.key === "pi-core"));
	/** pi-bots read-only store subpath (roster, handoffs, runs, items, waits). */
	readonly piBots = new PiBotsStoreLoader(() => this.bundled().find((pkg) => pkg.key === "pi-bots"));
	private readonly receipts: MemoryReceiptLedger;
	private tools: readonly ToolDefinition[] = [];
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

	deps(): HarnessDeps {
		return {
			credentials: this.credentials,
			authorizations: this.authorizations,
			hostEvents: this.hostEvents,
			tools: this.tools,
			onMemoryChanged: (sessionId, cwd, change) => {
				void this.receipts
					.record(sessionId, cwd, change)
					.catch((error) => log.warn("memory receipt not recorded", { sessionId, error: String(error) }));
			},
			...(this.options.onDecision ? { onDecision: this.options.onDecision } : {}),
		};
	}
}
