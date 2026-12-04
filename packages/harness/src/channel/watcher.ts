import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * 频道子树轮询监听：仅使用快照轮询（不使用 recursive `fs.watch`，避免 macOS FSEvents
 * 关闭时卡住主进程），shutdown 时清掉所有定时器即可干净退出。
 */

export interface ChannelWatchEvent {
	topic: string;
	relPath: string;
}

export type WatcherMode = "idle" | "poll";

export interface ChannelWatcherOptions {
	channelRoot: string;
	onEvent: (event: ChannelWatchEvent) => void;
	/** 防抖窗口（默认 3000ms） */
	debounceMs?: number;
	/** 快照对账间隔（默认 2000ms） */
	pollIntervalMs?: number;
}

/** filename → {topic, relPath}；不可用（空 / .开头 / 无 topic 段）返回 null */
export function parseWatchFilename(filename: string | Buffer | null): ChannelWatchEvent | null {
	if (!filename) return null;
	const rel = filename.toString();
	if (rel.length === 0) return null;
	const segments = rel.split(/[\\/]/).filter((s) => s.length > 0);
	if (segments.length === 0) return null;
	const topic = segments[0];
	if (!topic || topic.startsWith(".")) return null;
	const last = segments[segments.length - 1] ?? topic;
	if (last.startsWith(".")) return null;
	return { topic, relPath: segments.join("/") };
}

export class ChannelWatcher {
	private readonly root: string;
	private readonly onEvent: (event: ChannelWatchEvent) => void;
	private readonly debounceMs: number;
	private readonly pollIntervalMs: number;
	private pollTimer: NodeJS.Timeout | null = null;
	private pollSnapshot: Map<string, string> | null = null;
	private generation = 0;
	private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
	private _mode: WatcherMode = "idle";

	constructor(options: ChannelWatcherOptions) {
		this.root = options.channelRoot;
		this.onEvent = options.onEvent;
		this.debounceMs = options.debounceMs ?? 3000;
		this.pollIntervalMs = options.pollIntervalMs ?? 2000;
	}

	get mode(): WatcherMode {
		return this._mode;
	}

	/** 启动快照轮询；初始快照失败则关闭并抛错。 */
	async start(): Promise<WatcherMode> {
		if (this._mode !== "idle") return this._mode;
		const generation = ++this.generation;
		let snapshot: Map<string, string>;
		try {
			snapshot = await this.scanSnapshot();
		} catch (error) {
			if (generation === this.generation) this.stop();
			throw error;
		}
		if (generation !== this.generation) return this._mode;
		this.pollSnapshot = snapshot;
		this._mode = "poll";
		this.pollTimer = setInterval(() => this.reconcile(), this.pollIntervalMs);
		this.pollTimer.unref?.();
		return this._mode;
	}

	/** 立即执行一次对账（单测或外部触发）。 */
	async reconcileNow(): Promise<void> {
		await this.pollTick();
	}

	private async scanSnapshot(): Promise<Map<string, string>> {
		const snapshot = new Map<string, string>();
		const scan = async (directory: string, prefix: string): Promise<void> => {
			let entries: Dirent[];
			try {
				entries = await readdir(directory, { withFileTypes: true });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
				throw error;
			}
			for (const entry of entries) {
				if (entry.name.startsWith(".")) continue;
				const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
				if (entry.isDirectory()) await scan(join(directory, entry.name), relPath);
				else if (prefix && entry.isFile()) {
					try {
						const st = await lstat(join(this.root, relPath));
						if (st.isFile()) snapshot.set(relPath, `${st.mtimeMs}:${st.size}`);
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
					}
				}
			}
		};
		await scan(this.root, "");
		return snapshot;
	}

	private reconcile(): void {
		void this.pollTick().catch(() => {
			// Keep the last good snapshot; next periodic scan will reconcile.
		});
	}

	private async pollTick(): Promise<void> {
		const prev = this.pollSnapshot;
		if (!prev) return;
		const next = await this.scanSnapshot();
		if (this.pollSnapshot !== prev) return;
		this.pollSnapshot = next;
		for (const [relPath, sig] of next) {
			if (prev.get(relPath) !== sig) {
				const parsed = parseWatchFilename(relPath);
				if (parsed) this.scheduleDebounced(parsed);
			}
		}
	}

	private scheduleDebounced(event: ChannelWatchEvent): void {
		const existing = this.debounceTimers.get(event.relPath);
		if (existing) clearTimeout(existing);
		const timer = setTimeout(() => {
			this.debounceTimers.delete(event.relPath);
			this.onEvent(event);
		}, this.debounceMs);
		timer.unref?.();
		this.debounceTimers.set(event.relPath, timer);
	}

	/** 停止并清理全部定时器（幂等；session_shutdown 调用）。 */
	stop(): void {
		this.generation++;
		if (this.pollTimer) {
			clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
		this.pollSnapshot = null;
		for (const t of this.debounceTimers.values()) clearTimeout(t);
		this.debounceTimers.clear();
		this._mode = "idle";
	}
}
