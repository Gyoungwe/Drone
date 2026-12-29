import type { DroneEvent, HostCallInvoker, UiSafeModeReason } from "@gyoungwe/drone-contracts/nsh-protocol";
import type { BackendServices } from "../create-backend";
import type { ProjectSpaceService } from "../project/project-space";

export * from "@gyoungwe/drone-contracts/nsh-protocol";

export class NshHostError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
		this.name = "NshHostError";
	}
}

export interface NshHostContext {
	readonly onClose?: (callback: () => void) => void;
	readonly backend: Partial<BackendServices>;
	readonly extensionRoots?: readonly string[];
	readonly projectSpace?: ProjectSpaceService;
	readonly activateVault?: (path: string) => Promise<void>;
	readonly agentDir: string;
	readonly defaultCwd: string;
	readonly messageIds?: Map<string, string>;
	readonly workspaceRoots: Set<string>;
	readonly emitEvent: (event: DroneEvent) => void;
	readonly subscribeEvents?: (listener: (event: DroneEvent) => void) => () => void;
	readonly invokeRpc?: (method: string, args: unknown[]) => Promise<unknown>;
	readonly callHost?: HostCallInvoker;
	readonly telemetry?: import("./handlers/session-telemetry").SessionTelemetryCollector;
	readonly memorySyncBus?: import("../services/memory-sync-bus").MemorySyncBus;
	readonly activityTracker?: import("./activity-classifier").SessionActivityTracker;
	readonly hostEntrySha256?: string | null;
	readonly safeMode?: boolean;
	readonly safeModeReason?: UiSafeModeReason;
}
