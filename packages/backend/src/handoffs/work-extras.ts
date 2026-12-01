import { lstat, mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { HandoffIndependence, HandoffRecord, HandoffReviewFile } from "@drone/shared";
import type { BundledBots } from "../bots/catalog";
import { ANALYSIS_BOT_ID, REVIEW_BOT_ID } from "../bots/identity";
import { createLogger } from "../log";
import type { SubagentDefinition } from "../tools/subagent/agents";
import { bundledPlaybook, type Playbook } from "./playbooks";
import { isHandoffId } from "./store";

const log = createLogger("handoffs");

export { ANALYSIS_BOT_ID, REVIEW_BOT_ID };
/** 分析结果目录：`<工作目录>/analysis-results/<交接编号>/`。 */
export const RESULTS_DIRNAME = "analysis-results";
/** 原因码：分析 bot 这次工作的结果目录没建成，不派活。 */
export const RESULT_DIR_UNAVAILABLE = "analysis-result-dir-unavailable";

type AgentLike = Pick<SubagentDefinition, "source" | "bot">;

/**
 * 随包自带、清单核对通过的分析 / 审核 bot。用户复制的同编号定义（来源是用户或项目）、
 * 同名的别的 bot 都不算。
 */
export function builtinRole(agent: AgentLike): "analysis" | "review" | undefined {
	const bot = agent.bot;
	if (!bot || agent.source !== "builtin" || bot.approval !== "builtin" || bot.idDerived) return undefined;
	if (bot.id === ANALYSIS_BOT_ID) return "analysis";
	return bot.id === REVIEW_BOT_ID ? "review" : undefined;
}

/**
 * 分析 bot 按编号认（T666）：用户把它复制成自己的（同编号覆盖自带）后派活，同样建结果目录、
 * 同样受交付闸门管；编号写在文件里才算，新编号的用户 bot 不是分析 bot。
 */
export function isAnalysisBot(agent: AgentLike): boolean {
	return agent.bot?.id === ANALYSIS_BOT_ID && !agent.bot.idDerived;
}

/** 宿主为一次工作准备的附加项：进交接记录的字段 + 只在运行中用的工作方案。 */
export interface WorkExtras {
	record: Pick<HandoffRecord, "toBotSource" | "resultDir" | "reviewFiles" | "independence">;
	playbook?: Playbook;
	/** 分析 bot 的结果目录没建成的原因（有它就不派这次工作）。 */
	resultDirError?: string;
}

/**
 * 建这次工作的结果目录（宿主建、宿主登记）。目录名就是交接编号（宿主生成的 UUID），
 * 叶子目录必须是新建的普通目录，返回解析符号链接后的绝对路径。
 */
export async function createResultDir(cwd: string, handoffId: string): Promise<string> {
	if (!isHandoffId(handoffId)) throw new Error(`handoff-id-invalid: ${handoffId}`);
	const parent = join(await realpath(cwd), RESULTS_DIRNAME);
	await mkdir(parent, { recursive: true });
	const dir = join(await realpath(parent), handoffId);
	await mkdir(dir);
	const info = await lstat(dir);
	if (!info.isDirectory() || info.isSymbolicLink())
		throw new Error("result directory is not a plain directory");
	return dir;
}

type ModelLike = { provider: string; id: string } | undefined;

const label = (model: ModelLike) => (model ? `${model.provider}/${model.id}` : null);

/** 请求方与审核方不是同一提供方才算独立；任一方取不到也不算。 */
export function independenceOf(requester: ModelLike, reviewer: ModelLike): HandoffIndependence {
	return {
		requesterModel: label(requester),
		reviewerModel: label(reviewer),
		independent: !!requester && !!reviewer && requester.provider !== reviewer.provider,
	};
}

export interface WorkExtrasInput {
	agent: AgentLike;
	cwd: string;
	/** 父会话（请求方）的模型。 */
	model?: ModelLike;
	reviewFiles?: HandoffReviewFile[];
	/** 派活方点名的工作方案（必须是这个自带 bot 列出的一份）；缺省用它列的第一份。 */
	playbook?: string;
}

/**
 * 派活方点名的工作方案在启动任何模型之前核对（T676）：只认随包自带定义列出的那几份；
 * 不点名不核对（沿用第一份）。
 */
export function requirePlaybook(
	agent: Pick<SubagentDefinition, "name" | "source" | "bot">,
	name?: string,
): void {
	if (name === undefined) return;
	const listed =
		agent.source === "builtin" && agent.bot?.approval === "builtin" ? (agent.bot.playbooks ?? []) : [];
	if (!listed.includes(name))
		throw new Error(
			`playbook-unknown: "${agent.name}" has no playbook "${name}"${listed.length ? `; its playbooks: ${listed.join(", ")}` : ""}.`,
		);
}

/**
 * 派活时宿主算好的附加项：分析 bot 建结果目录，审核 bot 带上要复核的文件并记独立性；
 * 自带定义列了工作方案就读出来（用户定义里的 playbooks 一律不读）。
 */
export async function workExtras(
	input: WorkExtrasInput,
	handoffId: string,
	reviewerModel: ModelLike,
	bundled: BundledBots | undefined,
): Promise<WorkExtras> {
	const role = builtinRole(input.agent);
	const record: WorkExtras["record"] = { toBotSource: input.agent.source };
	let resultDirError: string | undefined;
	if (isAnalysisBot(input.agent)) {
		try {
			record.resultDir = await createResultDir(input.cwd, handoffId);
		} catch (error) {
			resultDirError = error instanceof Error ? error.message : String(error);
			log.warn("analysis result directory not created", handoffId, { error: resultDirError });
		}
	}
	// 要复核的文件照实记下（派发入口只让编号是审核 bot 的定义带它）；闸门另按接收方是不是自带审核 bot 判定。
	if (input.reviewFiles?.length) record.reviewFiles = input.reviewFiles;
	if (role === "review") record.independence = independenceOf(input.model, reviewerModel);
	const shipped = input.agent.source === "builtin" && input.agent.bot?.approval === "builtin";
	const name = shipped ? (input.playbook ?? input.agent.bot?.playbooks?.[0]) : undefined;
	// 核对不过（随包文件被改）时不带工作方案，记日志；派发前的清单核对已挡住被改的定义本身。
	const playbook = name
		? await bundledPlaybook(bundled, name).catch((error) => {
				log.warn("playbook not loaded", name, { error: String(error) });
				return undefined;
			})
		: undefined;
	return { record, ...(playbook ? { playbook } : {}), ...(resultDirError ? { resultDirError } : {}) };
}

/**
 * 分析 bot（按编号，含用户的同编号复制件）没有宿主登记好的结果目录就不开工：否则它的产物不在任何登记目录里，交付时静默绕过闸门。
 * 在首条消息之前调用（模型还没跑）；交接没记下来时同样拒绝。
 */
export function assertResultDir(agent: AgentLike, work: WorkExtras | undefined): void {
	if (!isAnalysisBot(agent) || work?.record.resultDir) return;
	const cause = work?.resultDirError ?? "the work record could not be saved";
	throw new Error(
		`${RESULT_DIR_UNAVAILABLE}: Drone could not set up the results folder for this analysis work (${cause}), so the analysis bot was not started; its results would not be covered by the review before delivery. Make sure the working directory is writable, then dispatch again.`,
	);
}
