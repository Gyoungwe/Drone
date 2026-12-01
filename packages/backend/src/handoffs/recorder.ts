import type {
	BotRunRecord,
	HandoffBrief,
	HandoffCandidate,
	HandoffHostReason,
	HandoffPage,
	HandoffQuery,
	HandoffRecord,
	HandoffReport,
	HandoffTrigger,
} from "@drone/shared";
import { HANDOFF_REVIEW_LINKS_MAX } from "@drone/shared";
import type { BotRunIndexPort } from "../bots/run-index";
import { createLogger } from "../log";
import { analysisResultOf } from "./analysis-result";
import {
	type CandidateDecision,
	type CandidateWrite,
	decideCandidate,
	type EvaluatedCandidates,
	evaluateCandidates,
} from "./candidates";
import { type EvaluatedReport, evaluateReport, type ReportInput } from "./evidence";
import { appendReport } from "./history";
import type { HandoffStore } from "./store";
import type { WorkExtras } from "./work-extras";

const log = createLogger("handoffs");

/** 渲染端经 IPC 用的交接查询面（只读）；标记闸门引用只在后端经 HandoffRecorder 做。 */
export interface HandoffServicePort {
	get(runId: string): Promise<HandoffRecord | null>;
	list(query: HandoffQuery): Promise<HandoffPage>;
	/** 用户把当前回报标为已处理（只经主窗口主框架的 IPC 到达）。 */
	markHandled(runId: string): Promise<HandoffRecord>;
	onChanged(listener: (record: HandoffRecord) => void): () => void;
}

/** 交付闸门引用一份交接（后端内部；B4 闸门调用）。 */
export interface HandoffGateMark {
	runId: string;
	ref: string;
}

export interface HandoffOpenInput {
	agent: { name: string };
	task: string;
	/** 子会话的工作目录：文件类依据的相对路径按它解析。 */
	cwd: string;
	brief: HandoffBrief;
	/** 宿主为这次工作准备的附加项（结果目录、要复核的文件、独立性、工作方案）。 */
	extras?: WorkExtras;
	/** 宿主分派器起的工作（派活方是宿主）。 */
	trigger?: HandoffTrigger;
}

export type SubmitOutcome =
	| { stored: true; record: HandoffRecord; evaluated: EvaluatedReport; candidates: EvaluatedCandidates }
	| { stored: false; evaluated: EvaluatedReport; candidates: EvaluatedCandidates };

/** 宿主代记的摘要（不是 bot 的结论；界面按 hostReason 出文案）。 */
const HOST_SUMMARY: Record<HandoffHostReason, string> = {
	"no-report": "The bot finished without submitting a handoff report.",
	"run-interrupted": "The run was interrupted before a handoff report was submitted.",
	"run-failed": "The run failed before a handoff report was submitted.",
	"run-aborted": "The run was stopped before a handoff report was submitted.",
};

const REPAIRABLE: Partial<Record<BotRunRecord["status"], HandoffHostReason>> = {
	interrupted: "run-interrupted",
	error: "run-failed",
	aborted: "run-aborted",
};

function hostReport(reason: HandoffHostReason, now: number): HandoffReport {
	return {
		verdict: "blocked",
		author: "host",
		hostReason: reason,
		summary: HOST_SUMMARY[reason],
		evidence: [],
		findings: [],
		questions: [],
		droppedFindings: 0,
		dropped: [],
		submissions: 0,
		submittedAt: now,
	};
}

interface LiveHandoff {
	cwd: string;
	/** 已授权的根目录（权限层 workspaces.json 里这个项目的额外根）：文件类依据也可以落在这里。 */
	roots: string[];
	reported: boolean;
	extras?: WorkExtras;
}

/**
 * 交接的宿主侧：派发时开一份（任务书）、子 bot 交回报、运行结束时没交就代记「卡住了」、
 * 启动时补写中断 / 失败的、运行索引淘汰时按保留策略删。写入失败只记日志，不让运行失败。
 */
export class HandoffRecorder implements HandoffServicePort {
	private readonly live = new Map<string, LiveHandoff>();
	private readonly listeners = new Set<(record: HandoffRecord) => void>();
	/** 正在由宿主写出的候选（`<runId>#<index>`）。 */
	private readonly writing = new Set<string>();

	constructor(
		private readonly store: () => HandoffStore,
		private readonly index: () => BotRunIndexPort,
		private readonly fromBot: (parentSessionId: string | undefined) => Promise<string | null>,
		private readonly authorizedRoots: (cwd: string) => string[] = () => [],
	) {}

	/** 开一份交接（handoffId = runId）；写不进去返回 undefined，运行照常。 */
	async open(run: BotRunRecord, input: HandoffOpenInput): Promise<string | undefined> {
		try {
			const now = Date.now();
			const record = await this.store().create({
				v: 1,
				handoffId: run.runId,
				runId: run.runId,
				taskId: null,
				fromBotId: await this.fromBot(run.parentSessionId),
				toBotId: run.botId,
				toBotName: input.agent.name,
				...(run.parentSessionId ? { parentSessionId: run.parentSessionId } : {}),
				...(run.childSessionId ? { childSessionId: run.childSessionId } : {}),
				projectDir: run.projectDir,
				task: input.task,
				brief: input.brief,
				createdAt: now,
				updatedAt: now,
				reminded: false,
				history: [],
				verdictChanged: false,
				everFlagged: false,
				gateRefs: [],
				...input.extras?.record,
				...(input.trigger ? { trigger: input.trigger } : {}),
			});
			this.emit(record);
			await this.linkReviews(record);
			this.live.set(run.runId, {
				cwd: input.cwd,
				roots: this.authorizedRoots(input.cwd),
				reported: false,
				...(input.extras ? { extras: input.extras } : {}),
			});
			return run.runId;
		} catch (error) {
			log.warn("handoff not recorded", run.runId, { error: String(error) });
			return undefined;
		}
	}

	isOpen(runId: string): boolean {
		return this.live.has(runId);
	}

	/** 这个工作目录的已授权根目录（与文件类依据同一口径；派给审核 bot 的文件也按它核对）。 */
	rootsFor(cwd: string): string[] {
		return this.authorizedRoots(cwd);
	}

	/** 运行中的这次工作的附加项（首条消息与写入范围用）。 */
	liveExtras(runId: string): WorkExtras | undefined {
		return this.live.get(runId)?.extras;
	}

	hasReport(runId: string): boolean {
		return this.live.get(runId)?.reported === true;
	}

	/**
	 * 子 bot 交回报：逐条校验依据；整份没有合格依据时不入库。重复提交以最后一次合格的为准，
	 * 每次合格的都追加进历史；历史满了拒绝（抛 handoff-report-limit）。
	 */
	async submit(runId: string, input: ReportInput): Promise<SubmitOutcome> {
		const live = this.live.get(runId);
		if (!live) throw new Error("handoff-missing: this run has no task brief to report against");
		const scope = { cwd: live.cwd, roots: live.roots };
		const evaluated = await evaluateReport(input, scope);
		const candidates = await evaluateCandidates(input.candidates, scope);
		if (!evaluated.accepted) return { stored: false, evaluated, candidates };
		const { accepted: _accepted, rejectedEvidence: _rejected, ...report } = evaluated;
		const record = await this.update(runId, (current) =>
			appendReport(current, {
				...report,
				verdict: input.verdict,
				author: "bot",
				submissions: current.report?.author === "bot" ? current.report.submissions + 1 : 1,
				submittedAt: Date.now(),
				...(candidates.candidates.length ? { candidates: candidates.candidates } : {}),
			}),
		);
		if (!record) throw new Error("handoff-missing: the handoff record is gone");
		live.reported = true;
		return { stored: true, record, evaluated, candidates };
	}

	async markReminded(runId: string): Promise<void> {
		await this.quietly("remind", () => this.update(runId, (record) => ({ ...record, reminded: true })));
	}

	/** 运行结束：没有 bot 的回报就由宿主代记「卡住了」（标明作者是宿主）。 */
	async close(runId: string, status: "done" | "error" | "aborted"): Promise<void> {
		const live = this.live.get(runId);
		this.live.delete(runId);
		if (!live || live.reported) return;
		const reason = status === "done" ? "no-report" : status === "error" ? "run-failed" : "run-aborted";
		await this.writeHostReport(runId, reason);
	}

	/** 启动时：运行已中断 / 失败 / 中止而交接没有回报的，宿主补写；已有回报的不动。返回补了几份。 */
	async repair(): Promise<number> {
		let repaired = 0;
		const runs = await this.index().select((run) => !!run.handoffId && !!REPAIRABLE[run.status]);
		for (const run of runs) {
			const reason = REPAIRABLE[run.status];
			const record = run.handoffId ? await this.store().read(run.handoffId) : undefined;
			if (!reason || !record || record.report) continue;
			if (await this.writeHostReport(record.handoffId, reason)) repaired += 1;
		}
		return repaired;
	}

	private async writeHostReport(id: string, reason: HandoffHostReason): Promise<boolean> {
		return this.quietly("host report", () =>
			this.update(id, (record) =>
				record.report ? record : appendReport(record, hostReport(reason, Date.now())),
			),
		);
	}

	/** 签名是否可用（交付闸门用；不可用时分析结果一律不交付）。 */
	signingAvailable(): Promise<boolean> {
		return this.store().signingAvailable();
	}

	/** 运行索引里这些运行（交付闸门按它看复核工作是否已结束、何时结束）。 */
	async runs(runIds: readonly string[]): Promise<BotRunRecord[]> {
		const wanted = new Set(runIds);
		return wanted.size ? this.index().select((run) => wanted.has(run.runId)) : [];
	}

	async get(runId: string): Promise<HandoffRecord | null> {
		return (await this.store().read(runId)) ?? null;
	}

	/** 按 bot 或按父会话列出（新到旧）：从运行索引取有交接编号的记录再读文件。 */
	async list(query: HandoffQuery): Promise<HandoffPage> {
		const offset = query.offset ?? 0;
		const limit = query.limit ?? 50;
		const matches = (run: BotRunRecord) =>
			"botId" in query ? run.botId === query.botId : run.parentSessionId === query.parentSessionId;
		const runs = (await this.index().select((run) => !!run.handoffId && matches(run))).reverse();
		const handoffs: HandoffRecord[] = [];
		for (const run of runs.slice(offset, offset + limit)) {
			const record = run.handoffId ? await this.store().read(run.handoffId) : undefined;
			if (record) handoffs.push(record);
		}
		return { handoffs, total: runs.length, offset };
	}

	/** 派给审核 bot 的文件落在哪次分析的结果目录里，就在那份分析交接上记下这次复核（闸门按它找）。 */
	private async linkReviews(review: HandoffRecord): Promise<void> {
		const analyses = new Set<string>();
		for (const file of review.reviewFiles ?? []) {
			const analysis = await analysisResultOf(file.path, { get: (id) => this.get(id) });
			if (analysis && "record" in analysis) analyses.add(analysis.record.handoffId);
		}
		for (const id of analyses)
			await this.update(id, (record) => ({
				...record,
				reviewRuns: [...(record.reviewRuns ?? []), review.handoffId].slice(-HANDOFF_REVIEW_LINKS_MAX),
			}));
	}

	async markGateReference(mark: HandoffGateMark): Promise<HandoffRecord> {
		const record = await this.update(mark.runId, (current) =>
			current.gateRefs.some((entry) => entry.ref === mark.ref)
				? current
				: { ...current, gateRefs: [...current.gateRefs, { ref: mark.ref, at: Date.now() }] },
		);
		if (!record) throw new Error(`handoff-not-found: ${mark.runId}`);
		return record;
	}

	/** 已处理只对这一份回报有效（记下它的提交时间）；bot 重交后界面重新算等你定。 */
	async markHandled(runId: string): Promise<HandoffRecord> {
		const record = await this.update(runId, (current) => {
			if (!current.report) throw new Error(`handoff-no-report: ${runId} has no report to mark`);
			return { ...current, handled: { at: Date.now(), submittedAt: current.report.submittedAt } };
		});
		if (!record) throw new Error(`handoff-not-found: ${runId}`);
		return record;
	}

	/**
	 * 用户对一条候选的决定（主会话的 handoff_candidates 在问过用户后调用）：签名核对不过、
	 * 已经定过或内容与用户看到的不同都抛错；记下后宿主重签整份记录。
	 */
	async decideCandidate(runId: string, change: CandidateDecision): Promise<HandoffRecord> {
		const record = await this.update(runId, (current) => decideCandidate(current, change));
		if (!record) throw new Error(`handoff-not-found: ${runId}`);
		return record;
	}

	/**
	 * 宿主替用户写一条采纳的候选（T678）：先按当前记录核对（签名、未定、内容与用户看到的一致），再写；
	 * 写成了才记 adopted（带写出的路径与摘要），写失败或没写成什么都不记。同一条候选同时只写一次。
	 */
	async adoptCandidate(
		runId: string,
		change: { index: number; seen: HandoffCandidate },
		write: () => Promise<CandidateWrite>,
	): Promise<CandidateWrite> {
		const key = `${runId}#${change.index}`;
		if (this.writing.has(key))
			throw new Error(`handoff-candidate-busy: candidate #${change.index + 1} is already being written`);
		this.writing.add(key);
		try {
			const current = await this.get(runId);
			if (!current) throw new Error(`handoff-not-found: ${runId}`);
			decideCandidate(current, { ...change, decision: "adopted" });
			const outcome = await write();
			if ("written" in outcome)
				await this.decideCandidate(runId, { ...change, decision: "adopted", written: outcome.written });
			return outcome;
		} finally {
			this.writing.delete(key);
		}
	}

	onChanged(listener: (record: HandoffRecord) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/** 读改写一份并推送变化；不存在返回 undefined。 */
	private async update(id: string, mutate: (record: HandoffRecord) => HandoffRecord) {
		const record = await this.store().update(id, mutate);
		if (record) this.emit(record);
		return record;
	}

	private emit(record: HandoffRecord): void {
		for (const listener of this.listeners) listener(record);
	}

	private async quietly(action: string, write: () => Promise<unknown>): Promise<boolean> {
		try {
			await write();
			return true;
		} catch (error) {
			log.warn(`handoff ${action} failed`, { error: String(error) });
			return false;
		}
	}
}
