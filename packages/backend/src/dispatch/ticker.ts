/** 一个按间隔反复跑的宿主任务：可选的首次延迟后跑一次，之后每隔 intervalMs 跑一次。 */
export interface IntervalJob {
	firstDelayMs?: number;
	intervalMs: number;
	tick: () => void;
}
/** 登记一个间隔任务，返回取消。 */
export type ScheduleInterval = (job: IntervalJob) => () => void;

/** 首次延迟（有的话）与间隔两个计时器，都不拖住进程退出；取消时两个都清。 */
export const scheduleInterval: ScheduleInterval = (job) => {
	const first = job.firstDelayMs === undefined ? null : setTimeout(job.tick, job.firstDelayMs);
	first?.unref?.();
	const timer = setInterval(job.tick, job.intervalMs);
	timer.unref?.();
	return () => {
		if (first) clearTimeout(first);
		clearInterval(timer);
	};
};

/**
 * 宿主的间隔任务表（T663 第 12 块）：每日发现与知识维护不再各自起计时器，而是登记到分派服务上，
 * 随应用启停；电脑睡醒后与例行任务一起立即核对一次。间隔、首次延迟与「满 24 小时才运行」仍归各服务。
 */
export class HostIntervals {
	private readonly jobs = new Map<IntervalJob, () => void>();

	readonly every: ScheduleInterval = (job) => {
		this.cancel(job);
		this.jobs.set(job, scheduleInterval(job));
		return () => this.cancel(job);
	};

	/** 睡醒：每个任务立即跑一次（它们自己判断到没到时候）。 */
	resume(): void {
		for (const job of this.jobs.keys()) job.tick();
	}

	stop(): void {
		for (const job of [...this.jobs.keys()]) this.cancel(job);
	}

	private cancel(job: IntervalJob): void {
		this.jobs.get(job)?.();
		this.jobs.delete(job);
	}
}
