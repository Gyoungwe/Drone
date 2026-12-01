import { randomUUID } from "node:crypto";
import type { BotRunRecord, BotSource, HandoffBrief, HandoffReviewFile, HandoffTrigger } from "@drone/shared";
import type { HandoffRecorder } from "../handoffs/recorder";
import { workExtras } from "../handoffs/work-extras";
import { createLogger } from "../log";
import type { MemoryStore } from "../memory/store";
import type { SubagentDefinition } from "../tools/subagent/agents";
import type { BundledBots } from "./catalog";
import { type BotRunIndexPort, recordQuietly } from "./run-index";

const log = createLogger("bot-runs");

/** 子会话文件里那条身份记录（模型不可见的 custom entry），让历史子会话自身可解释。 */
export const BOT_IDENTITY_CUSTOM_TYPE = "drone-bot-identity";

export interface BotIdentity {
	botId: string;
	/** 运行当时的名字（之后改名不影响 id）。 */
	name: string;
	source: BotSource;
	role: "main" | "child";
	runId?: string;
	definitionPath?: string;
	/** 运行中的子会话的父会话（只在内存里，不写进会话记录）：落点按父会话的权限模式判断。 */
	parentSessionId?: string;
}

/** 运行器额外接受的输入：面板派发只为索引记下父会话（不写父会话 harness 追踪）。 */
export interface BotRunInputContext {
	indexParentSessionId?: string;
	/** 任务书：派给有编号的 bot 时由派发入口校验后带上；有它才开一份交接。 */
	brief?: HandoffBrief;
	/** 派给审核 bot 时宿主核对并算好哈希的「要复核的文件」。 */
	reviewFiles?: HandoffReviewFile[];
	/** 派活方点名的工作方案（派发入口已核对是这个 bot 列出的）。 */
	playbook?: string;
	/** 宿主分派器起的工作：来源与触发编号（记进交接）。 */
	trigger?: HandoffTrigger;
	/** 没有项目（日常空间）：索引与交接里的项目一栏为空。 */
	noProject?: boolean;
}

/** 派发与运行要用到的宿主 bot 能力（BotRuntime 的一部分）。 */
export interface BotDispatchHost {
	readonly runs: BotRunTracker;
	readonly confirmations: {
		has(path: string | undefined, digest: string | undefined): boolean;
		/** 以前启动里签过名的确认（签名有效、摘要一致）记回内存；缺省 = 没有跨启动记录。 */
		recall?(path: string, digest: string): Promise<boolean>;
	};
	confirm(path: string, digest: string): Promise<void>;
	/** 观察记忆库（子 bot 的记忆读写，T661）；缺省时子会话没有记忆，与原来相同。 */
	memoryStore?(): MemoryStore | undefined;
}

/**
 * 运行器额外接受的依赖：缺省时不记索引，也没有地方记录确认（需要确认的定义一律拒绝；
 * 宿主进程内构造、不带 bot 身份的定义不受影响）。
 */
export interface BotRunDeps {
	bots?: BotDispatchHost;
}

type ModelRef = { provider: string; id: string };

interface ChildSessionLike {
	sessionId: string;
	/** 子会话实际用的模型（独立性记录用）。 */
	model?: ModelRef;
	sessionFile?: string;
	sessionManager: { appendCustomEntry(customType: string, data?: unknown): unknown };
}

interface RunOutcome {
	exitCode: number;
	error?: string;
	artifactPaths: { jsonlPath?: string };
}

export interface BotRunHandle {
	finish(result: RunOutcome, aborted: boolean): Promise<void>;
}

/**
 * 运行身份与索引：每次运行（仍然新起会话、跑完销毁）在子会话里落一条身份记录、在跨会话索引里记一条，
 * 并在运行期间把子会话 id 映射到 bot 身份。写入失败只记日志。
 */
export class BotRunTracker {
	private readonly live = new Map<string, BotIdentity>();
	private readonly working = new Map<string, number>();

	constructor(
		readonly index: () => BotRunIndexPort,
		/** 交接记录（任务书与回报）；缺省时不记交接。 */
		readonly handoffs?: HandoffRecorder,
		/** 随包自带定义（工作方案的清单核对用）。 */
		private readonly bundled: () => BundledBots | undefined = () => undefined,
	) {}

	async start(
		input: {
			agent: SubagentDefinition;
			task: string;
			cwd: string;
			parentSessionId?: string;
			/** 父会话（请求方）的模型。 */
			model?: ModelRef;
		} & BotRunInputContext,
		session: ChildSessionLike,
	): Promise<BotRunHandle | undefined> {
		const bot = input.agent.bot;
		if (!bot) return undefined;
		const runId = randomUUID();
		const identity: BotIdentity = {
			botId: bot.id,
			name: input.agent.name,
			source: input.agent.source,
			role: "child",
			runId,
			...(input.agent.path ? { definitionPath: input.agent.path } : {}),
		};
		try {
			session.sessionManager.appendCustomEntry(BOT_IDENTITY_CUSTOM_TYPE, {
				v: 1,
				...identity,
				digest: bot.digest,
			});
		} catch (error) {
			log.warn("bot identity entry not persisted", session.sessionId, { error: String(error) });
		}
		const parentSessionId = input.parentSessionId ?? input.indexParentSessionId;
		this.live.set(session.sessionId, parentSessionId ? { ...identity, parentSessionId } : identity);
		this.working.set(bot.id, (this.working.get(bot.id) ?? 0) + 1);
		const record: BotRunRecord = {
			runId,
			botId: bot.id,
			botName: input.agent.name,
			source: input.agent.source,
			...(parentSessionId ? { parentSessionId } : {}),
			childSessionId: session.sessionId,
			projectDir: input.noProject ? null : input.cwd || null,
			startedAt: Date.now(),
			status: "running",
			...(session.sessionFile ? { sessionFile: session.sessionFile } : {}),
		};
		// 结果目录、要复核的文件、独立性与工作方案都在开交接前由宿主备好（工作方案核对不过就不派）。
		const extras = input.brief ? await workExtras(input, runId, session.model, this.bundled()) : undefined;
		const handoffId = input.brief
			? await this.handoffs?.open(record, { ...input, brief: input.brief, extras })
			: undefined;
		if (handoffId) record.handoffId = handoffId;
		await recordQuietly("begin", () => this.index().begin(record));
		return { finish: (result, aborted) => this.finish(session.sessionId, record, result, aborted) };
	}

	private async finish(sessionId: string, record: BotRunRecord, result: RunOutcome, aborted: boolean) {
		this.live.delete(sessionId);
		const count = (this.working.get(record.botId) ?? 1) - 1;
		if (count > 0) this.working.set(record.botId, count);
		else this.working.delete(record.botId);
		const status = aborted ? "aborted" : result.exitCode === 0 && !result.error ? "done" : "error";
		// 先给交接落下结论，再把运行标成结束：中途进程没了，运行还是 running，启动时会补写。
		if (record.handoffId) await this.handoffs?.close(record.runId, status);
		await recordQuietly("finish", () =>
			this.index().finish(record.runId, {
				status,
				endedAt: Date.now(),
				...(result.error ? { error: result.error.slice(0, 2000) } : {}),
				...(result.artifactPaths.jsonlPath ? { sessionFile: result.artifactPaths.jsonlPath } : {}),
			}),
		);
	}

	/** 运行中的子会话这次工作的结果目录（子会话权限闸门里唯一免询问的写入根）。 */
	resultDirs(sessionId: string | undefined): string[] | undefined {
		const runId = sessionId ? this.live.get(sessionId)?.runId : undefined;
		const dir = runId ? this.handoffs?.liveExtras(runId)?.record.resultDir : undefined;
		return dir ? [dir] : undefined;
	}

	/** 运行中的子会话 → bot 身份。 */
	liveIdentity(sessionId: string): BotIdentity | undefined {
		return this.live.get(sessionId);
	}

	isWorking(botId: string): boolean {
		return (this.working.get(botId) ?? 0) > 0;
	}
}
