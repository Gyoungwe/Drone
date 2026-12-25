import { join } from "node:path";
import { resolveGlobalMemoryDir } from "../services/memory-global-dir";
import type { HostLocalEmbedBridge } from "./local-embed-host";

const DEFAULT_STATE_FILE = ".sleep-hygiene-state.json";

export interface HostSleepHygieneLike {
	readonly SLEEP_HYGIENE_STATE_FILE?: string;
	shouldRunSleepHygiene?(
		state: unknown,
		now?: Date,
		options?: { readonly catchUpAfterMs?: number; readonly force?: boolean },
	): { readonly due?: boolean; readonly shouldRun?: boolean; readonly reason?: string };
	readSleepHygieneState?(statePath: string): unknown;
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
		if (this.stopped || this.initialTimer || this.intervalTimer) return;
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
			if (this.stopped || !lib?.runSleepHygiene) return false;
			const now = this.options.now?.() ?? new Date();
			const globalDir = resolveGlobalMemoryDir({ agentDir: this.options.agentDir });
			if (lib.shouldRunSleepHygiene && lib.readSleepHygieneState) {
				const statePath = join(globalDir, lib.SLEEP_HYGIENE_STATE_FILE ?? DEFAULT_STATE_FILE);
				const check = lib.shouldRunSleepHygiene(lib.readSleepHygieneState(statePath), now);
				const due = typeof check?.due === "boolean" ? check.due : Boolean(check?.shouldRun);
				if (!due) return false;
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
			try {
				this.options.onError?.(error);
			} catch {
				// Never let error telemetry crash host timers with an unhandled rejection.
			}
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
