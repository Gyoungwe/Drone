import { join } from "node:path";
import { canonicalProjectId } from "../project-id";
import { droneDir } from "../storage/drone-dir";
import { createP5BackgroundSettings } from "./p5-background-settings";
import { type P5BackgroundStatus, readP5BackgroundStatus } from "./p5-background-status";
import { createP5SpendLedger } from "./p5-spend-ledger";

export interface BackgroundJobsServicePort {
	getStatus(cwd: string): Promise<P5BackgroundStatus>;
	setEnabled(cwd: string, enabled: boolean): Promise<P5BackgroundStatus>;
	setDailyTokenLimit(cwd: string, limit: number): Promise<P5BackgroundStatus>;
}

/** 宿主分派器用的后台闸门：同一份开关与用量台账，只读状态并记下后台工作用掉的 token。 */
export interface BackgroundJobsGate {
	getStatus(cwd: string): Promise<P5BackgroundStatus>;
	/** 子会话用量口径（输入、输出、缓存读写）记进当天用量。 */
	recordUsage(
		cwd: string,
		usage: { input: number; output: number; cacheRead: number; cacheWrite: number },
	): Promise<void>;
}

/** Local calendar day "YYYY-MM-DD" in the process time zone (D14: budget resets at local midnight). */
export function localDayKey(date: Date): string {
	const year = String(date.getFullYear()).padStart(4, "0");
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

function backgroundStores(agentDir: string, clock: () => Date) {
	const settings = createP5BackgroundSettings({
		path: join(droneDir(agentDir), "p5-background-settings.json"),
	});
	const ledger = createP5SpendLedger({
		path: join(droneDir(agentDir), "p5-spend-ledger.json"),
		clock,
		localDayKey,
		limitFor: settings.limitFor,
	});
	return { settings, ledger };
}

export function createBackgroundJobsService(options: {
	readonly agentDir: string;
	readonly clock: () => Date;
}): BackgroundJobsServicePort {
	const { settings, ledger } = backgroundStores(options.agentDir, options.clock);
	return {
		getStatus: (cwd) => readP5BackgroundStatus(settings, ledger, canonicalProjectId(cwd)),
		async setEnabled(cwd, enabled) {
			const workspaceId = canonicalProjectId(cwd);
			settings.setEnabled(workspaceId, enabled);
			return readP5BackgroundStatus(settings, ledger, workspaceId);
		},
		async setDailyTokenLimit(cwd, limit) {
			const workspaceId = canonicalProjectId(cwd);
			settings.setDailyTokenLimit(workspaceId, limit);
			return readP5BackgroundStatus(settings, ledger, workspaceId);
		},
	};
}

export function createBackgroundJobsGate(options: {
	readonly agentDir: string;
	readonly clock: () => Date;
}): BackgroundJobsGate {
	const { settings, ledger } = backgroundStores(options.agentDir, options.clock);
	return {
		getStatus: (cwd) => readP5BackgroundStatus(settings, ledger, canonicalProjectId(cwd)),
		recordUsage: (cwd, usage) =>
			ledger.record({
				workspaceId: canonicalProjectId(cwd),
				metered: true,
				state: "known",
				inputTokens: usage.input,
				outputTokens: usage.output,
				cacheReadTokens: usage.cacheRead,
				cacheWriteTokens: usage.cacheWrite,
				cost: null,
			}),
	};
}
