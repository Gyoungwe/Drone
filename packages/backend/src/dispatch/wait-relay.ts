import type { BotHostRuntime } from "../bots/host-runtime";
import type { PiBotsWaitEventTopic, PiBotsWaitRecord } from "../extensions/pi-bots-store";
import { createLogger } from "../log";

const log = createLogger("wait-relay");
const MAX_TIMER_MS = 2_147_483_647;

export interface WaitRelayDeps {
	readonly bots: BotHostRuntime;
	/** Wake a bot when a wait deadline or matching internal event fires. */
	readonly wakeBot: (wait: PiBotsWaitRecord, reason: string) => Promise<void>;
	/** Emit `pi-bots:event.emit/v1` onto all live session event buses. */
	readonly broadcastEvent?: (
		topic: PiBotsWaitEventTopic | "wait.deadline_expired",
		payload: Record<string, unknown>,
	) => void;
	/** Called after a wait fires so host UI subscribers refresh immediately. */
	readonly onFired?: (wait: PiBotsWaitRecord, reason: string) => void;
}

/**
 * B3 Wait Relay: reads armed waits from `@gyoungwe/pi-bots/store`, schedules deadline timers,
 * and relays internal host events (`compute.job_finished`, `handoff.completed`) to wake bots.
 */
export class WaitRelayService {
	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly firedIds = new Set<string>();
	private stopped = false;

	constructor(private readonly deps: WaitRelayDeps) {}

	async refresh(): Promise<void> {
		if (this.stopped) return;
		this.clearTimers();
		let armed: PiBotsWaitRecord[] = [];
		try {
			const store = await this.deps.bots.store();
			armed = store.listArmedWaits(this.deps.bots.agentDir());
		} catch {
			return;
		}
		const now = Date.now();
		for (const wait of armed) {
			const deadline = wait.deadlineAt;
			if (!deadline || this.firedIds.has(wait.id)) continue;
			const ms = Date.parse(deadline) - now;
			if (!Number.isFinite(ms)) continue;
			if (ms <= 0) {
				void this.fireWait(wait, "deadline-expired");
				continue;
			}
			const delay = Math.min(ms, MAX_TIMER_MS);
			const timer = setTimeout(() => {
				this.timers.delete(wait.id);
				if (Date.parse(deadline) <= Date.now()) {
					void this.fireWait(wait, "deadline-expired");
				} else {
					void this.refresh();
				}
			}, delay);
			timer.unref?.();
			this.timers.set(wait.id, timer);
		}
	}

	async emitInternalEvent(topic: PiBotsWaitEventTopic, payload: Record<string, unknown>): Promise<void> {
		if (this.stopped) return;
		this.deps.broadcastEvent?.(topic, payload);
		const store = await this.deps.bots.store().catch(() => undefined);
		if (!store) return;
		const armed = store.listArmedWaits(this.deps.bots.agentDir());
		for (const wait of armed) {
			if (wait.eventTopic !== topic || this.firedIds.has(wait.id)) continue;
			if (!store.matchWaitFilter(wait, payload)) continue;
			await this.fireWait(wait, `event:${topic}`);
		}
	}

	async triggerNow(wait: PiBotsWaitRecord): Promise<void> {
		await this.fireWait(wait, "manual-trigger");
	}

	stop(): void {
		this.stopped = true;
		this.clearTimers();
	}

	private clearTimers(): void {
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
	}

	private async fireWait(wait: PiBotsWaitRecord, reason: string): Promise<void> {
		if (this.stopped || this.firedIds.has(wait.id)) return;
		this.firedIds.add(wait.id);
		const timer = this.timers.get(wait.id);
		if (timer) {
			clearTimeout(timer);
			this.timers.delete(wait.id);
		}
		if (reason === "deadline-expired") {
			this.deps.broadcastEvent?.("wait.deadline_expired", { waitId: wait.id });
		}
		try {
			await this.deps.wakeBot(wait, reason);
		} catch (error) {
			log.warn("wait wake failed", { waitId: wait.id, botId: wait.botId, error: String(error) });
		} finally {
			this.deps.onFired?.(wait, reason);
		}
	}
}
