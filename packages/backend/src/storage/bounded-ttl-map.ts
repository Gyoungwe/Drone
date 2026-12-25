export interface BoundedTtlMapOptions {
	readonly maxEntries: number;
	readonly ttlMs: number;
	readonly sweepIntervalMs?: number;
	readonly now?: () => number;
}

interface TtlEntry<V> {
	readonly value: V;
	readonly expiresAt: number;
}

/**
 * Bounded LRU + TTL Map that actively deletes expired keys on access/write
 * and optionally sweeps in the background via an unref()'d timer.
 */
export class BoundedTtlMap<K, V> {
	private readonly entries = new Map<K, TtlEntry<V>>();
	private readonly maxEntries: number;
	private readonly ttlMs: number;
	private readonly sweepIntervalMs: number;
	private readonly now: () => number;
	private sweepTimer: ReturnType<typeof setInterval> | undefined;

	constructor(options: BoundedTtlMapOptions) {
		this.maxEntries = Math.max(1, Math.floor(options.maxEntries));
		this.ttlMs = Math.max(0, options.ttlMs);
		this.sweepIntervalMs =
			options.sweepIntervalMs !== undefined && options.sweepIntervalMs > 0
				? Math.floor(options.sweepIntervalMs)
				: 0;
		this.now = options.now ?? (() => Date.now());
	}

	get size(): number {
		return this.entries.size;
	}

	get(key: K): V | undefined {
		const hit = this.entries.get(key);
		if (!hit) return undefined;
		if (hit.expiresAt <= this.now()) {
			this.entries.delete(key);
			this.stopSweepIfEmpty();
			return undefined;
		}
		// Refresh LRU recency.
		this.entries.delete(key);
		this.entries.set(key, hit);
		return hit.value;
	}

	has(key: K): boolean {
		const hit = this.entries.get(key);
		if (!hit) return false;
		if (hit.expiresAt <= this.now()) {
			this.entries.delete(key);
			this.stopSweepIfEmpty();
			return false;
		}
		return true;
	}

	set(key: K, value: V, ttlMsOverride?: number): this {
		const currentNow = this.now();
		this.pruneExpired(currentNow);
		if (this.entries.has(key)) {
			this.entries.delete(key);
		} else {
			while (this.entries.size >= this.maxEntries) {
				const oldest = this.entries.keys().next().value;
				if (oldest === undefined) break;
				this.entries.delete(oldest);
			}
		}
		const ttl = ttlMsOverride !== undefined ? Math.max(0, ttlMsOverride) : this.ttlMs;
		this.entries.set(key, { value, expiresAt: currentNow + ttl });
		this.ensureSweepTimer();
		return this;
	}

	delete(key: K): boolean {
		const removed = this.entries.delete(key);
		this.stopSweepIfEmpty();
		return removed;
	}

	clear(): void {
		this.entries.clear();
		this.stopSweepTimer();
	}

	pruneExpired(currentNow: number = this.now()): number {
		let removed = 0;
		for (const [key, entry] of this.entries) {
			if (entry.expiresAt <= currentNow) {
				this.entries.delete(key);
				removed += 1;
			}
		}
		this.stopSweepIfEmpty();
		return removed;
	}

	dispose(): void {
		this.clear();
	}

	private ensureSweepTimer(): void {
		if (this.sweepIntervalMs <= 0 || this.sweepTimer !== undefined) return;
		this.sweepTimer = setInterval(() => {
			this.pruneExpired();
		}, this.sweepIntervalMs);
		this.sweepTimer.unref?.();
	}

	private stopSweepIfEmpty(): void {
		if (this.entries.size === 0) this.stopSweepTimer();
	}

	private stopSweepTimer(): void {
		if (this.sweepTimer === undefined) return;
		clearInterval(this.sweepTimer);
		this.sweepTimer = undefined;
	}
}
