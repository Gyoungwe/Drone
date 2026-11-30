import { createLogger } from "../log";
import { getAgentDir } from "../session-engine/sdk";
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
}

/**
 * bot 的宿主侧入口：名册发现（含随包自带）、主 bot 定义、运行索引、由会话 id 取身份。
 * B3 / B5 / B6 只依赖 `identityForSession` 与 `runs.index()`，不读标题或目录。
 */
export class BotRuntime {
	readonly runs: BotRunTracker;
	/** 本进程内用户确认过的（路径, 摘要）；只在内存里，重启即清空。 */
	readonly confirmations = new BotConfirmations();
	private readonly indexes = new Map<string, BotRunIndexPort>();

	constructor(private readonly options: BotRuntimeOptions = {}) {
		this.runs = new BotRunTracker(() => this.index());
	}

	agentDir(): string {
		return this.options.agentDir?.() ?? getAgentDir();
	}

	bundled(): BundledBots | undefined {
		return this.options.bundled?.();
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
	}

	/** 运行索引（按当前 agentDir 惰性创建）。 */
	index(): BotRunIndexPort {
		const agentDir = this.agentDir();
		let index = this.indexes.get(agentDir);
		if (!index) {
			index = this.options.runIndex?.(agentDir) ?? new BotRunIndex(agentDir);
			this.indexes.set(agentDir, index);
		}
		return index;
	}

	/** 给 subagent 工具、面板与设置页用的发现（自带 bot 随包目录注入）。 */
	readonly discover = (cwd: string, options: DiscoverAgentsOptions): Promise<SubagentDefinition[]> =>
		discoverAgents(cwd, {
			...options,
			agentDir: options.agentDir ?? this.agentDir(),
			bundled: options.bundled ?? this.bundled(),
			isConfirmed: (path, digest) => this.confirmations.has(path, digest),
		});

	catalog(cwd: string | undefined, includeProject: boolean): Promise<BotEntry[]> {
		return loadBotCatalog({
			cwd,
			agentDir: this.agentDir(),
			bundled: this.bundled(),
			isConfirmed: (path, digest) => this.confirmations.has(path, digest),
			includeProject,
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

	/** 启动时把上次进程留下的 running 记录标成 interrupted（不删）。 */
	recoverInterruptedRuns(): Promise<number> {
		return this.index().markInterrupted();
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
