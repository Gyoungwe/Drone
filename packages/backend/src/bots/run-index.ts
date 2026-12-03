import { join } from "node:path";
import type { BotRunPage, BotRunRecord } from "@drone/shared";
import { JsonStore } from "../json-store";
import { createLogger } from "../log";
import { droneDir } from "../storage/drone-dir";

const log = createLogger("bot-runs");

/** 跨会话运行索引：<agentDir>/drone/bot-runs.json，每次 bot 运行一条（从本单合并起，不补历史）。 */
const BOT_RUNS_FILE = "bot-runs.json";
/** 只保留最近这么多条，旧的按开始时间淘汰。 */
const MAX_RUNS = 20_000;

interface BotRunFile {
	v: 1;
	runs: BotRunRecord[];
}

const emptyFile = (): BotRunFile => ({ v: 1, runs: [] });

function normalize(value: unknown): BotRunFile {
	if (!value || typeof value !== "object" || !Array.isArray((value as { runs?: unknown }).runs))
		return emptyFile();
	const runs = (value as { runs: unknown[] }).runs.filter(
		(run): run is BotRunRecord =>
			!!run &&
			typeof run === "object" &&
			typeof (run as BotRunRecord).runId === "string" &&
			typeof (run as BotRunRecord).botId === "string",
	);
	return { v: 1, runs };
}

/** 运行索引的读写接口（B3 交接记录、界面工作记录都读它）。 */
export interface BotRunIndexPort {
	begin(record: BotRunRecord): Promise<void>;
	finish(
		runId: string,
		patch: Pick<BotRunRecord, "status" | "endedAt"> & Partial<BotRunRecord>,
	): Promise<void>;
	list(botId: string, offset?: number, limit?: number): Promise<BotRunPage>;
	findByChildSession(childSessionId: string): Promise<BotRunRecord | undefined>;
	/** 上次进程留下的 running 记录标成 interrupted（不删）；返回改了几条。 */
	markInterrupted(): Promise<number>;
	/** 按条件取记录（旧到新）；交接按 bot / 父会话列出与启动补写用。 */
	select(filter: (run: BotRunRecord) => boolean): Promise<BotRunRecord[]>;
}

export interface BotRunIndexOptions {
	maxRuns?: number;
	/** 超出上限被淘汰的记录（写入后调用；交接随之按保留策略删）。返回仍要留在索引里的运行编号（下次淘汰时再看）。 */
	onEvict?: (runs: BotRunRecord[]) => Promise<readonly string[] | undefined>;
}

export class BotRunIndex implements BotRunIndexPort {
	private readonly store: JsonStore<BotRunFile>;

	constructor(
		agentDir: string,
		private readonly options: BotRunIndexOptions = {},
	) {
		this.store = new JsonStore<BotRunFile>({
			path: join(droneDir(agentDir), BOT_RUNS_FILE),
			storageId: "agent-bot-runs",
			defaultValue: emptyFile,
		});
	}

	async begin(record: BotRunRecord): Promise<void> {
		const max = this.options.maxRuns ?? MAX_RUNS;
		let evicted: BotRunRecord[] = [];
		await this.store.update((draft) => {
			const file = normalize(draft);
			const runs = [...file.runs.filter((run) => run.runId !== record.runId), record].sort(
				(a, b) => a.startedAt - b.startedAt,
			);
			evicted = runs.slice(0, Math.max(0, runs.length - max));
			file.runs = runs.slice(-max);
			return file;
		});
		if (!evicted.length) return;
		const keep = new Set((await this.options.onEvict?.(evicted)) ?? []);
		const kept = evicted.filter((run) => keep.has(run.runId));
		if (kept.length)
			await this.store.update((draft) => {
				const file = normalize(draft);
				file.runs = [...kept, ...file.runs.filter((run) => !keep.has(run.runId))].sort(
					(a, b) => a.startedAt - b.startedAt,
				);
				return file;
			});
	}

	async finish(
		runId: string,
		patch: Pick<BotRunRecord, "status" | "endedAt"> & Partial<BotRunRecord>,
	): Promise<void> {
		await this.store.update((draft) => {
			const file = normalize(draft);
			file.runs = file.runs.map((run) => (run.runId === runId ? { ...run, ...patch, runId } : run));
			return file;
		});
	}

	/** 某个 bot 的运行，新到旧分页。 */
	async list(botId: string, offset = 0, limit = 50): Promise<BotRunPage> {
		const runs = normalize(await this.store.read())
			.runs.filter((run) => run.botId === botId)
			.reverse();
		return { runs: runs.slice(offset, offset + limit), total: runs.length, offset };
	}

	async findByChildSession(childSessionId: string): Promise<BotRunRecord | undefined> {
		return normalize(await this.store.read()).runs.find((run) => run.childSessionId === childSessionId);
	}

	async select(filter: (run: BotRunRecord) => boolean): Promise<BotRunRecord[]> {
		return normalize(await this.store.read()).runs.filter(filter);
	}

	async markInterrupted(): Promise<number> {
		if (!normalize(await this.store.read()).runs.some((run) => run.status === "running")) return 0;
		let count = 0;
		await this.store.update((draft) => {
			const file = normalize(draft);
			file.runs = file.runs.map((run) => {
				if (run.status !== "running") return run;
				count += 1;
				return { ...run, status: "interrupted" };
			});
			return file;
		});
		return count;
	}
}

/** 索引写入失败只记日志，不让运行本身失败。 */
export async function recordQuietly(action: string, write: () => Promise<void>): Promise<void> {
	try {
		await write();
	} catch (error) {
		log.warn(`bot run index ${action} failed`, { error: String(error) });
	}
}
