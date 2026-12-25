import { join } from "node:path";
import type { HostLocalEmbedBridge } from "./local-embed-host";

export interface HostSleepHygieneLike {
	shouldRunSleepHygiene?(state: unknown, options?: { readonly now?: Date }): { readonly shouldRun: boolean };
	readSleepHygieneState?(dir: string): unknown;
	runSleepHygiene?(options: {
		readonly location: { readonly layer: "project" | "global"; readonly globalDir?: string | null };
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

export interface SleepHygieneIdleSchedulerOptions {
	readonly agentDir: string;
	readonly isIdle: () => boolean;
	readonly loadSleepHygiene: () => Promise<HostSleepHygieneLike | undefined>;
	readonly embedBridge?: HostLocalEmbedBridge;
	readonly initialDelayMs?: number;
	readonly intervalMs?: number;
	readonly now?: () => Date;
	readonly onReport?: (report: unknown) => void;
	readonly onError?: (error: unknown) => void;
}

/** Daily idle-window bridge that triggers `pi-core` L1+L2 zero-token sleep hygiene (L3 default OFF). */
export class SleepHygieneIdleScheduler {
	private initialTimer: ReturnType<typeof setTimeout> | undefined;
	private intervalTimer: ReturnType<typeof setInterval> | undefined;
	private running = false;
	private stopped = false;

	constructor(private readonly options: SleepHygieneIdleSchedulerOptions) {}

	start(): void {
		if (this.stopped) return;
		this.initialTimer = setTimeout(
			() => void this.runIfDue(),
			Math.max(0, this.options.initialDelayMs ?? 30_000),
		);
		this.initialTimer.unref?.();
		this.intervalTimer = setInterval(
			() => void this.runIfDue(),
			Math.max(1_000, this.options.intervalMs ?? 30 * 60_000),
		);
		this.intervalTimer.unref?.();
	}

	async runIfDue(): Promise<boolean> {
		if (this.stopped || this.running || !this.options.isIdle()) return false;
		this.running = true;
		try {
			const lib = await this.options.loadSleepHygiene();
			if (!lib?.runSleepHygiene) return false;
			const now = this.options.now?.() ?? new Date();
			const globalDir = join(this.options.agentDir, "memory");
			if (lib.shouldRunSleepHygiene && lib.readSleepHygieneState) {
				if (!lib.shouldRunSleepHygiene(lib.readSleepHygieneState(globalDir), { now }).shouldRun) {
					return false;
				}
			}
			const embedTexts = this.options.embedBridge?.createSleepEmbedder();
			const report = await lib.runSleepHygiene({
				location: { layer: "global", globalDir },
				...(embedTexts ? { embedTexts } : {}),
				enableL3GrayZone: false,
				now,
			});
			this.options.onReport?.(report);
			return true;
		} catch (error) {
			this.options.onError?.(error);
			return false;
		} finally {
			this.running = false;
		}
	}

	stop(): void {
		this.stopped = true;
		if (this.initialTimer) clearTimeout(this.initialTimer);
		if (this.intervalTimer) clearInterval(this.intervalTimer);
		this.initialTimer = this.intervalTimer = undefined;
	}
}
