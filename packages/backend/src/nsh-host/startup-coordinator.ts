const READ_DEDUP_WARM_KEY: Readonly<Record<string, string | null>> = {
	"settings.listProviders": "providers",
	"settings.listModels": null,
	"settings.get": null,
	"sessions.list": "sessions",
	"sessions.listSlashCommands": "slash",
};

function isRefreshRead(method: string, args: unknown[]): boolean {
	if (method !== "settings.listProviders" && method !== "settings.listModels") return false;
	const first = args[0] as Record<string, unknown> | undefined;
	return Boolean(first && (first.forceNetwork === true || first.refresh === true));
}

function dedupInvokeKey(method: string, args: unknown[]): string | null {
	if (!Object.hasOwn(READ_DEDUP_WARM_KEY, method) || isRefreshRead(method, args)) return null;
	try {
		return `${method}:${JSON.stringify(args)}`;
	} catch {
		return null;
	}
}

export class StartupCoordinator {
	private activeInvokes = 0;
	private activeMutations = 0;
	private readGen = 0;
	private readonly inFlightReads = new Map<string, Promise<unknown>>();
	private readonly inFlightPrewarm = new Map<string, Promise<void>>();
	private readonly warmedKeys = new Set<string>();
	private readonly idleWaiters = new Set<() => void>();

	runInvoke(method: string, args: unknown[], exec: () => Promise<unknown>): Promise<unknown> {
		const warmKey = READ_DEDUP_WARM_KEY[method] ?? (method === "sessions.get" ? "sessions" : null);
		if (warmKey) this.warmedKeys.add(warmKey);
		const invalidates = !Object.hasOwn(READ_DEDUP_WARM_KEY, method) || isRefreshRead(method, args);
		if (invalidates) this.invalidateReads();
		const key = invalidates || this.activeMutations > 0 ? null : dedupInvokeKey(method, args);
		const existing = key ? this.inFlightReads.get(key) : undefined;
		if (existing) return existing;
		this.activeInvokes += 1;
		if (invalidates) this.activeMutations += 1;
		const promise = this.execTracked(key, this.readGen, invalidates, exec);
		if (key) this.inFlightReads.set(key, promise);
		return promise;
	}

	async runPrewarmStep(key: string, fn: () => unknown, isClosed: () => boolean, quietMs = 0): Promise<void> {
		const ok = () => !isClosed() && !this.warmedKeys.has(key);
		const ready = async () => ok() && (await this.waitIdle(isClosed)) && ok();
		const wasBusy = this.activeInvokes > 0;
		if (!(await ready())) return;
		if (wasBusy && quietMs > 0) {
			await new Promise<void>((r) => setTimeout(r, quietMs).unref?.());
			if (!(await ready())) return;
		}
		const task = this.inFlightPrewarm.get(key) ?? this.execPrewarm(key, fn);
		this.inFlightPrewarm.set(key, task);
		await task;
	}

	dispose(): void {
		const pending = [...this.idleWaiters];
		this.idleWaiters.clear();
		for (const wake of pending) wake();
	}

	private invalidateReads(): void {
		this.readGen += 1;
		this.inFlightReads.clear();
	}

	private waitIdle(isClosed: () => boolean): Promise<boolean> {
		if (isClosed()) return Promise.resolve(false);
		return this.activeInvokes === 0
			? Promise.resolve(true)
			: new Promise<boolean>((r) => this.idleWaiters.add(() => r(!isClosed())));
	}

	private async execTracked(
		key: string | null,
		gen: number,
		invalidates: boolean,
		exec: () => Promise<unknown>,
	) {
		try {
			return await exec();
		} finally {
			if (invalidates) {
				this.activeMutations -= 1;
				this.invalidateReads();
			} else if (key && this.readGen === gen) this.inFlightReads.delete(key);
			if (--this.activeInvokes === 0) this.dispose();
		}
	}

	private async execPrewarm(key: string, fn: () => unknown): Promise<void> {
		try {
			await fn();
		} catch {
			// non-fatal
		} finally {
			this.inFlightPrewarm.delete(key);
			this.warmedKeys.add(key);
		}
	}
}
