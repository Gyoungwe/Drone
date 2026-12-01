import { join, resolve } from "node:path";
import { HandoffRecorder } from "../handoffs/recorder";
import { HandoffStore } from "../handoffs/store";
import { createLogger } from "../log";
import type { MemoryPlacementJudge } from "../memory/placement";
import type { MemoryStore } from "../memory/store";
import { loadWorkspaces } from "../project/workspace-store";
import { getAgentDir } from "../session-engine/sdk";
import { HOST_SIGNING_KEY_FILE, HostSigningKey, type KeyProtector } from "../storage/host-signing-key";
import {
	type DiscoverAgentsOptions,
	discoverAgents,
	type SubagentDefinition,
} from "../tools/subagent/agents";
import { BotApprovalStore, BotConfirmations } from "./approvals";
import { type BotEntry, type BundledBots, loadBotCatalog, loadBundledBots } from "./catalog";
import { MAIN_BOT_ID } from "./identity";
import { BotRunIndex, type BotRunIndexPort } from "./run-index";
import { type BotIdentity, BotRunTracker } from "./run-tracker";

const log = createLogger("bots");

export interface BotRuntimeOptions {
	/** 随包自带定义的目录与清单（组合根注入；后端不依赖 Electron）。 */
	bundled?: () => BundledBots | undefined;
	/** 用户直接对话的主会话（= 主 bot）。 */
	isPrimarySession?: (sessionId: string) => boolean;
	agentDir?: () => string;
	runIndex?: (agentDir: string) => BotRunIndexPort;
	/** 运行索引保留的条数（缺省 2 万；测试用小值验证淘汰）。 */
	maxRuns?: number;
	/** 观察记忆库（组合根注入）：子 bot 的记忆读写与主 bot 的全局索引用。 */
	memory?: () => MemoryStore | undefined;
	/** 系统钥匙串（组合根注入 Electron safeStorage）；没有 = 签名不可用，分析与审核两个 bot 当草稿。 */
	keyProtector?: () => KeyProtector | undefined;
	/** 宿主签名密钥文件所在的程序数据目录（缺省用 agentDir）。 */
	keyDir?: () => string | undefined;
	/** 记忆归属的决策模型落点（组合根注入；缺省用确定性规则）。 */
	memoryPlacement?: () => MemoryPlacementJudge | undefined;
}

/**
 * bot 的宿主侧入口：名册发现（含随包自带）、主 bot 定义、运行索引、由会话 id 取身份。
 * B3 / B5 / B6 只依赖 `identityForSession` 与 `runs.index()`，不读标题或目录。
 */
export class BotRuntime {
	readonly runs: BotRunTracker;
	/** 本进程内用户确认过的（路径, 摘要）；只在内存里，重启即清空。 */
	readonly confirmations = new BotConfirmations();
	/** 交接记录（任务书与回报）：派发、回报、代记、查询都经它。 */
	readonly handoffs: HandoffRecorder;
	private readonly indexes = new Map<string, BotRunIndexPort>();
	private readonly confirmListeners = new Set<() => void>();
	private readonly handoffStores = new Map<string, HandoffStore>();
	/** 宿主签名密钥（交接记录签名；以后「跨启动记住确认」复用同一把）。 */
	readonly signingKey: HostSigningKey;
	/** 启动时推迟的交接修补（补写宿主代记要签名，等第一次真正用到密钥再做）。 */
	private repairPending = false;

	constructor(private readonly options: BotRuntimeOptions = {}) {
		this.signingKey = new HostSigningKey({
			file: () => join(options.keyDir?.() ?? this.agentDir(), HOST_SIGNING_KEY_FILE),
			protector: () => options.keyProtector?.(),
			onLoaded: () => this.repairDeferred(),
		});
		this.handoffs = new HandoffRecorder(
			() => this.handoffStore(),
			() => this.index(),
			async (parentSessionId) =>
				parentSessionId ? ((await this.identityForSession(parentSessionId))?.botId ?? null) : null,
			// 已授权的根目录：权限层路径边界用的同一份 workspaces.json（项目根 → 额外根）。
			(cwd) => loadWorkspaces(this.agentDir()).projects[resolve(cwd)]?.roots ?? [],
		);
		this.runs = new BotRunTracker(
			() => this.index(),
			this.handoffs,
			() => this.bundled(),
		);
	}

	agentDir(): string {
		return this.options.agentDir?.() ?? getAgentDir();
	}

	bundled(): BundledBots | undefined {
		return this.options.bundled?.();
	}

	memoryStore(): MemoryStore | undefined {
		return this.options.memory?.();
	}

	memoryPlacement(): MemoryPlacementJudge | undefined {
		return this.options.memoryPlacement?.();
	}

	/** 写入闸门额外保护的定义目录（随包目录；用户级与项目级由闸门自己认）。 */
	protectedDirs(): string[] {
		const bundled = this.bundled();
		return bundled ? [bundled.dir] : [];
	}

	/** 用户确认（确认窗同意、Bot 页确认或保存）：本进程内生效，磁盘只留提示。 */
	async confirm(path: string, digest: string): Promise<void> {
		this.confirmations.add(path, digest);
		await new BotApprovalStore(this.agentDir()).remember(path, digest);
		for (const listener of this.confirmListeners) listener();
	}

	/** 用户确认之后（宿主分派器据此重新判定「等你确认」的任务）。 */
	onConfirmed(listener: () => void): () => void {
		this.confirmListeners.add(listener);
		return () => this.confirmListeners.delete(listener);
	}

	/** 运行索引（按当前 agentDir 惰性创建）。 */
	index(): BotRunIndexPort {
		const agentDir = this.agentDir();
		let index = this.indexes.get(agentDir);
		if (!index) {
			index =
				this.options.runIndex?.(agentDir) ??
				new BotRunIndex(agentDir, {
					maxRuns: this.options.maxRuns,
					// 运行索引淘汰的记录：交接按保留策略一起删（被闸门引用过的留下）。
					onEvict: async (runs) => {
						const ids = runs.flatMap((run) => (run.handoffId ? [run.handoffId] : []));
						const held = ids.length ? await this.handoffStore().retire(ids) : [];
						return runs
							.filter((run) => run.handoffId && held.includes(run.handoffId))
							.map((run) => run.runId);
					},
				});
			this.indexes.set(agentDir, index);
		}
		return index;
	}

	/** 交接存储（按当前 agentDir 惰性创建）。 */
	handoffStore(): HandoffStore {
		const agentDir = this.agentDir();
		let store = this.handoffStores.get(agentDir);
		if (!store) {
			store = new HandoffStore(agentDir, this.signingKey);
			this.handoffStores.set(agentDir, store);
		}
		return store;
	}

	/** 给 subagent 工具、面板与设置页用的发现（自带 bot 随包目录注入）。 */
	readonly discover = async (cwd: string, options: DiscoverAgentsOptions): Promise<SubagentDefinition[]> =>
		discoverAgents(cwd, {
			...options,
			agentDir: options.agentDir ?? this.agentDir(),
			bundled: options.bundled ?? this.bundled(),
			isConfirmed: (path, digest) => this.confirmations.has(path, digest),
			keychainUnavailable: this.keychainKnownUnavailable(),
		});

	/** 只用已知结果（不探测钥匙串）：还没用过签名时当作可用，交付闸门在第一次签名时再把关。 */
	private keychainKnownUnavailable(): boolean {
		const state = this.signingKey.known();
		return state !== "ok" && state !== "unknown";
	}

	async catalog(cwd: string | undefined, includeProject: boolean): Promise<BotEntry[]> {
		return loadBotCatalog({
			cwd,
			agentDir: this.agentDir(),
			bundled: this.bundled(),
			isConfirmed: (path, digest) => this.confirmations.has(path, digest),
			includeProject,
			keychainUnavailable: this.keychainKnownUnavailable(),
		});
	}

	/**
	 * 主 bot 定义：用户级同 id 覆盖且本进程内确认过的那份，否则清单核对通过的随包那份（项目级不参与）。
	 * 都没有、或有错时返回 undefined，主会话行为与没有 bot 定义时完全一致。
	 */
	async mainBot(): Promise<BotEntry | undefined> {
		try {
			const main = (await this.catalog(undefined, false)).find((entry) => entry.bot.id === MAIN_BOT_ID);
			if (main?.bot.state === "ready") return main;
			const bundled = this.bundled();
			const shipped = bundled
				? (await loadBundledBots(bundled)).find((entry) => entry.bot.id === MAIN_BOT_ID)
				: undefined;
			return shipped?.bot.state === "ready" ? shipped : undefined;
		} catch (error) {
			log.warn("main bot definition unavailable; using the plain main session", { error: String(error) });
			return undefined;
		}
	}

	/**
	 * 启动时把上次进程留下的 running 记录标成 interrupted（不删），再给已中断 / 失败而交接没有回报的
	 * 补写宿主的「卡住了」。补写要读、签交接记录：密钥还没读过时推迟到第一次真正用到签名之后，
	 * 启动不碰钥匙串。返回标成 interrupted 的条数。
	 */
	async recoverInterruptedRuns(): Promise<number> {
		const marked = await this.index().markInterrupted();
		if (this.signingKey.known() === "unknown") this.repairPending = true;
		else await this.handoffs.repair();
		return marked;
	}

	private repairDeferred(): void {
		if (!this.repairPending) return;
		this.repairPending = false;
		void this.handoffs.repair().catch((error: unknown) => {
			log.warn("deferred handoff repair failed", { error: String(error) });
		});
	}

	/**
	 * 由会话 id 取 bot 身份（单一入口）：运行中的子会话 → 它那次运行的 bot；主会话 → 主 bot；
	 * 已结束的子会话 → 运行索引。都不是时返回 undefined。
	 */
	async identityForSession(sessionId: string): Promise<BotIdentity | undefined> {
		const live = this.runs.liveIdentity(sessionId);
		if (live) return live;
		if (this.options.isPrimarySession?.(sessionId)) {
			const main = await this.mainBot();
			return {
				botId: MAIN_BOT_ID,
				name: main?.name ?? MAIN_BOT_ID,
				source: main?.source ?? "builtin",
				role: "main",
			};
		}
		const run = await this.index().findByChildSession(sessionId);
		return run
			? { botId: run.botId, name: run.botName, source: run.source, role: "child", runId: run.runId }
			: undefined;
	}
}

/** 会话拿到的 bot 能力：subagent 工具（名册、确认、运行索引）与记忆工具（会话身份、主 bot、观察库）。 */
export type SessionBotHost = Pick<
	BotRuntime,
	| "discover"
	| "runs"
	| "confirmations"
	| "confirm"
	| "protectedDirs"
	| "identityForSession"
	| "mainBot"
	| "memoryStore"
	| "memoryPlacement"
	| "handoffs"
>;
